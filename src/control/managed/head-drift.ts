import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type {
  ManagedTicketStageRecord,
  ManagedTicketStatus,
  ManagedTicketTask,
} from '../../contracts/managed.js'
import type {
  PullRequestCommitProvenance,
  PullRequestStateGateway,
} from '../../contracts/pull-request-state.js'
import { asRole } from '../../fact/db.js'
import {
  applyVerifiedHeadDriftToWorktree,
  type BranchDriftCommitInfo,
  inspectLocalBranchDrift,
  inspectRemoteBranchDrift,
  rollbackWorktreeHeadToSha,
} from '../../fact/git-push.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { parseAuthorIdentity } from '../../shared/commit-policy.js'
import {
  MANAGED_HEAD_DRIFT_BACKOFF_SECONDS,
  MANAGED_TICKET_HEAD_DRIFT_LIMIT,
  resolveGitRemoteTimeoutMs,
} from '../../shared/managed-limits.js'
import { effectiveProtectedPaths, matchesProtectedPath } from '../../shared/redline-policy.js'
import { authorizeAction } from './action-authorization.js'
import {
  getRepoBinding,
  listKnownBranchPushHeadShas,
  type RepoActionBinding,
} from './action-store.js'
import { resolveAutonomyRuntimeCapabilities } from './autonomy-runtime.js'
import { readRootWorkflowBudgetUsageInTx } from './budget-evidence.js'
import { checkAuthorizationAvailable, lockCheckTargetForRecovery } from './check-store.js'
import {
  defaultTechnicalDecisionExpiresAt,
  listDelegationPoliciesInTx,
  openDecisionRequestForTicket,
  recheckTicketDecisionAuthority,
} from './decision-store.js'
import { type NonBusinessExitMetadata, readNonBusinessExitState } from './escalation-policy.js'
import {
  computeNonBusinessCooldownRetryAt,
  pauseTaskNonBusinessInTx,
} from './recovery-primitives.js'
import { checkHighAutonomyRootBudgetInTx } from './rework-progress.js'
import { isAllowedManagedTicketTransition } from './state-machine.js'
import { loadTicketPackage, recordWorkflowStageEvidence } from './ticket-gates.js'
import { stageGateDigest } from './ticket-protocol.js'
import {
  evaluateAutoScopeExpansionAuthorizationInTx,
  scopeAllows,
  type WorkflowNodeReference,
  workflowNodeForTicketInTx,
} from './ticket-scope.js'
import {
  assertManagedTicketStatusTransition,
  expectedInputCommit,
  listManagedTicketStagesInTx,
  objectRecord,
  ticketEvent,
} from './ticket-store.js'
import {
  diffDigest,
  inspectChangedPathsSecurity,
  inspectTicketWorktree,
  listCommitsInRange,
} from './ticket-workspace.js'
import {
  invalidateNodeEvidence,
  isolateWorkflowNodeOnNonBusinessExitInTx,
  lockWorkflowForTaskResumeInTx,
  type ManagedWorkflowClaim,
  syncManagedWorkflowStatusInTx,
  withManagedWorkflowClaim,
} from './workflow-store.js'

const VALID_SHA = /^[a-f0-9]{40}$/
const TRUSTED_COLLABORATOR_PERMISSIONS = new Set(['admin', 'maintain', 'write'])
const TRUSTED_COLLABORATOR_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])

export type HeadDriftTrigger =
  | 'check_gateway'
  | 'merge_controller'
  | 'merge_pr'
  | 'push_and_pr'
  | 'archive_pr_ready'
  | 'supervisor_cooldown'
  | 'waiting_human_pr_sync'
  | 'local_stage'

export type HeadDriftRejectionReason =
  | 'WORKTREE_DIRTY'
  | 'AUTHORIZATION_CHANGED'
  | 'OWNER_BUDGET_EXHAUSTED'
  | 'NON_FAST_FORWARD'
  | 'UNSUPPORTED_MERGE'
  | 'UNTRUSTED_COMMIT_SOURCE'
  | 'SCOPE_VIOLATION'
  | 'PROTECTED_PATH_TOUCHED'
  | 'HEAD_DRIFT_LIMIT'

export interface ReconcileRemoteHeadDriftInput {
  readonly taskId: string
  readonly remoteUrl: string
  readonly baseBranch: string
  readonly headBranch: string
  readonly prNumber?: number
  readonly targetId?: string
  readonly archiveObservation?: {
    readonly claim: ManagedWorkflowClaim
    readonly nodeId: string
    readonly headSha: string
  }
  readonly trigger: HeadDriftTrigger
  readonly pullRequestStates?: PullRequestStateGateway
  readonly headDriftLimit?: number
  readonly now?: string
  readonly skipWorkflowLock?: boolean
}

export interface ReconcileLocalHeadDriftInput {
  readonly task: ManagedTicketTask
  readonly repoBinding: RepoActionBinding | null
  readonly workflowNode: WorkflowNodeReference | null
  readonly stages: readonly ManagedTicketStageRecord[]
  readonly expectedHeadSha: string
  readonly actualHeadSha: string
  readonly pullRequestStates?: PullRequestStateGateway
  readonly headDriftLimit?: number
  readonly now?: string
}

export type ReconcileHeadDriftResult =
  | { readonly outcome: 'unchanged'; readonly status: ManagedTicketStatus }
  | {
      readonly outcome: 'adopted_reverify'
      readonly status: 'READY'
      readonly nextStage: 'verify' | 'execute'
      readonly headSha: string
      readonly pureBaseOnly: boolean
      readonly round: number
      readonly backoffSeconds: number
    }
  | {
      readonly outcome: 'rejected_waiting_human'
      readonly status: 'WAITING_HUMAN'
      readonly reason: HeadDriftRejectionReason
      readonly detail: string
      readonly decisionRequestId: string
    }
  | {
      readonly outcome: 'paused_cooldown'
      readonly status: 'PAUSED'
      readonly reason: 'HEAD_DRIFT_LIMIT' | 'OWNER_BUDGET_EXHAUSTED'
      readonly detail: string
    }

function resolveReadyTransitionTrigger(
  from: ManagedTicketStatus,
): Parameters<typeof assertManagedTicketStatusTransition>[2] | null {
  switch (from) {
    case 'WAITING_HUMAN':
      return 'HeadDriftReverify'
    case 'WAITING_GATEWAY':
      return 'HeadDriftReverify'
    case 'PR_READY':
      return 'HeadDriftReverify'
    case 'MERGING':
      return 'BranchSyncOrDriftReverify'
    case 'PR_CHECKS_FAILED':
      return 'AutoRework'
    case 'PAUSED':
      return 'ResumeTicket'
    case 'PR_OPENED':
    case 'CHECKING':
      return 'PrReviewRework'
    case 'RUNNING':
      return 'AdvanceStage'
    case 'READY':
      return null
    default:
      return null
  }
}

function resolveWaitingHumanTransitionTrigger(
  from: ManagedTicketStatus,
): Parameters<typeof assertManagedTicketStatusTransition>[2] | null {
  switch (from) {
    case 'WAITING_GATEWAY':
      return 'HeadDriftNeedsHuman'
    case 'PAUSED':
      return 'HeadDriftNeedsHuman'
    case 'PR_READY':
      return 'DowngradeToHuman'
    case 'MERGING':
      return 'MergeNeedsHuman'
    case 'PR_CHECKS_FAILED':
    case 'PR_OPENED':
    case 'CHECKING':
      return 'NeedHuman'
    case 'RUNNING':
      return 'NeedDecision'
    case 'READY':
      return 'NeedDecision'
    default:
      return null
  }
}

function buildHandoffAfterHeadDrift(
  existingHandoff: unknown,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const base = { ...(objectRecord(existingHandoff) ?? {}) }
  delete base.check_gate
  delete base.merge_intent
  delete base.merge_gate
  delete base.redline_downgrade
  delete base.elevated_review_downgrade
  delete base.commit_policy_downgrade
  delete base.pr_review_limit_downgrade
  delete base.rework_envelope
  delete base.ci_rework
  delete base.pr_rework
  delete base.merge_sync_conflict
  delete base.infra_backoff
  delete base.head_drift_rejection
  delete base.owner_budget_head_drift
  delete base.live_pr_observation
  if (!('supervision' in patch)) {
    const sup = objectRecord(base.supervision)
    const exit = objectRecord(sup?.non_business_exit)
    if (sup !== null && exit?.code === 'HEAD_DRIFT_LIMIT') {
      const nextSup = { ...sup }
      delete nextSup.non_business_exit
      base.supervision = nextSup
    }
  }
  return { ...base, ...patch }
}

async function resolveOriginalExecuteCommitSha(
  task: ManagedTicketTask,
  stages: readonly ManagedTicketStageRecord[],
  fallbackHeadSha: string,
): Promise<string> {
  const handoff = objectRecord(task.handoff)
  const mergeSync = objectRecord(handoff?.merge_sync)
  if (
    typeof mergeSync?.execute_commit_sha === 'string' &&
    VALID_SHA.test(mergeSync.execute_commit_sha)
  ) {
    return mergeSync.execute_commit_sha
  }
  if (
    typeof mergeSync?.previous_head_sha === 'string' &&
    VALID_SHA.test(mergeSync.previous_head_sha)
  ) {
    return mergeSync.previous_head_sha
  }
  const latestExecute = [...stages]
    .reverse()
    .find((entry) => entry.stage === 'execute' && ['SUCCEEDED', 'REUSED'].includes(entry.status))
  if (latestExecute?.output_commit && VALID_SHA.test(latestExecute.output_commit)) {
    return latestExecute.output_commit
  }
  return fallbackHeadSha
}

async function resolveLastDecisionReference(
  c: PoolClient,
  task: ManagedTicketTask,
): Promise<{
  readonly request_id: string
  readonly request_revision: number
  readonly resolution_id: string
  readonly digest: string
} | null> {
  const handoff = objectRecord(task.handoff)
  const lastDecision = objectRecord(handoff?.last_decision)
  if (
    lastDecision !== null &&
    typeof lastDecision.request_id === 'string' &&
    typeof lastDecision.request_revision === 'number' &&
    typeof lastDecision.resolution_id === 'string' &&
    typeof lastDecision.digest === 'string'
  ) {
    return {
      request_id: lastDecision.request_id,
      request_revision: lastDecision.request_revision,
      resolution_id: lastDecision.resolution_id,
      digest: lastDecision.digest,
    }
  }
  const latestIntent = (
    await c.query<{
      decision_request_id: string | null
      decision_request_revision: number | null
      decision_resolution_id: string | null
      decision_digest: string | null
    }>(
      `SELECT decision_request_id, decision_request_revision, decision_resolution_id, decision_digest
       FROM managed_action_intent
       WHERE task_id=$1 AND decision_request_id IS NOT NULL
       ORDER BY created_at DESC LIMIT 1`,
      [task.id],
    )
  ).rows[0]
  if (
    latestIntent?.decision_request_id &&
    latestIntent.decision_request_revision !== null &&
    latestIntent.decision_resolution_id &&
    latestIntent.decision_digest
  ) {
    return {
      request_id: latestIntent.decision_request_id,
      request_revision: latestIntent.decision_request_revision,
      resolution_id: latestIntent.decision_resolution_id,
      digest: latestIntent.decision_digest,
    }
  }
  return null
}

async function checkDeliveryAuthorizationForDrift(
  c: PoolClient,
  task: ManagedTicketTask,
  repoBinding: RepoActionBinding,
  headBranch: string,
  targetId: string | undefined,
  now: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly detail: string }> {
  if (targetId !== undefined) {
    const target = await lockCheckTargetForRecovery(c, targetId)
    if (target === null) {
      return { ok: false, detail: '原 check target 不存在' }
    }
    const checkAuthOk = await checkAuthorizationAvailable(c, target, task.control_generation, now)
    if (!checkAuthOk) {
      return { ok: false, detail: '原 PR 绑定、委托策略或任务控制代次已失效' }
    }
  }

  const policies = await listDelegationPoliciesInTx(c, task.repo_id)
  const rootUsage = await readRootWorkflowBudgetUsageInTx(c, { taskId: task.id, now })
  const pushAuth = authorizeAction(
    {
      project_id: task.repo_id,
      action: 'push_and_pr',
      environment: 'production',
      reversibility: 'reversible',
      affected_resources: [
        repoBinding.remote_url,
        `branch:${headBranch}`,
        `base:${repoBinding.default_branch}`,
      ],
      attempts: Math.max(1, task.attempts),
      usage: { tokens: rootUsage.tokens, cost_usd: rootUsage.costUsd },
      available_evidence: ['diff', 'verify', 'review', 'checks'],
      now,
    },
    policies,
  )
  const mergeAuth =
    task.completion_target === 'merged'
      ? authorizeAction(
          {
            project_id: task.repo_id,
            action: 'merge_pr',
            environment: 'production',
            reversibility: 'partially_reversible',
            affected_resources: [repoBinding.remote_url, `base:${repoBinding.default_branch}`],
            attempts: Math.max(1, task.attempts),
            usage: { tokens: rootUsage.tokens, cost_usd: rootUsage.costUsd },
            available_evidence: ['diff', 'verify', 'review', 'checks'],
            now,
          },
          policies,
        )
      : null

  if (!pushAuth.ok) {
    return { ok: false, detail: `push_and_pr 授权已失效：${pushAuth.reason}` }
  }
  if (mergeAuth !== null && !mergeAuth.ok) {
    return { ok: false, detail: `merge_pr 授权已失效：${mergeAuth.reason}` }
  }
  const decisionRef = await resolveLastDecisionReference(c, task)
  if (decisionRef !== null) {
    const decisionValid = await recheckTicketDecisionAuthority(task.id, decisionRef, now, c)
    if (!decisionValid) {
      return { ok: false, detail: '此前绑定的工作流决策授权已失效' }
    }
  }
  return { ok: true }
}

function isTrustedGitHubProvenance(
  provenance: PullRequestCommitProvenance,
  trustedAuthors: readonly string[],
): { readonly trusted: true } | { readonly trusted: false; readonly detail: string } {
  const login = provenance.authorLogin?.trim().toLowerCase() ?? null
  if (trustedAuthors.length > 0) {
    if (login !== null && trustedAuthors.includes(login)) {
      return { trusted: true }
    }
    return {
      trusted: false,
      detail: `提交 ${provenance.sha.slice(0, 7)} 作者 ${provenance.authorLogin ?? '未知'} 不在 repo.trusted_spec_authors 白名单中`,
    }
  }
  if (
    (provenance.permission != null &&
      TRUSTED_COLLABORATOR_PERMISSIONS.has(provenance.permission)) ||
    (provenance.authorAssociation != null &&
      TRUSTED_COLLABORATOR_ASSOCIATIONS.has(provenance.authorAssociation))
  ) {
    return { trusted: true }
  }
  return {
    trusted: false,
    detail: `提交 ${provenance.sha.slice(0, 7)} 作者 ${provenance.authorLogin ?? '未知'}（association=${provenance.authorAssociation ?? 'NONE'}, permission=${provenance.permission ?? 'none'}）不具备受信任仓库协作者权限`,
  }
}

async function verifyExternalCommits(input: {
  readonly task: ManagedTicketTask
  readonly repoBinding: RepoActionBinding
  readonly workflowNode: WorkflowNodeReference | null
  readonly remoteUrl: string
  readonly scopePaths: readonly string[]
  readonly commits: readonly BranchDriftCommitInfo[]
  readonly pullRequestStates: PullRequestStateGateway | undefined
  readonly now: string
}): Promise<
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly transient: boolean
      readonly reason: HeadDriftRejectionReason
      readonly detail: string
    }
> {
  const externalCommits = input.commits.filter((commit) => commit.kind !== 'pure_base_merge')
  if (externalCommits.length === 0) return { ok: true }

  const protectedPatterns = effectiveProtectedPaths(input.repoBinding.protected_paths)
  const trustedAuthors = input.repoBinding.trusted_spec_authors.map((a) => a.toLowerCase())
  const configuredAuthor = input.repoBinding.commit_policy.commit_author
    ? parseAuthorIdentity(input.repoBinding.commit_policy.commit_author)
    : null
  let fallbackLocalAuthor: { readonly name: string; readonly email: string } | null = null
  if (configuredAuthor === null) {
    const baselineCommits = await listCommitsInRange(
      input.task.worktree_path,
      input.task.baseline_commit,
      input.commits[0]?.parentShas[0] ?? input.task.baseline_commit,
    )
    const sample = baselineCommits.ok ? baselineCommits.value.at(-1) : undefined
    if (sample !== undefined) {
      fallbackLocalAuthor = {
        name: sample.authorName.trim().toLowerCase(),
        email: sample.authorEmail.trim().toLowerCase(),
      }
    }
  }

  for (const commit of externalCommits) {
    if (commit.kind === 'non_pure_base_merge') {
      return {
        ok: false,
        transient: false,
        reason: 'UNTRUSTED_COMMIT_SOURCE',
        detail: `未证明为纯机械合并 ${commit.sha.slice(0, 7)}：合并提交相对机械合并额外改动文件 [${commit.changedFiles.slice(0, 5).join(', ')}]`,
      }
    }
    if (input.pullRequestStates?.inspectCommit !== undefined) {
      const inspected = await input.pullRequestStates.inspectCommit({
        repoId: input.task.repo_id,
        remoteUrl: input.remoteUrl,
        sha: commit.sha,
      })
      if (!inspected.ok) {
        const isTransient = ['HARNESS_UNAVAILABLE', 'RUN_TIMEOUT', 'RUN_STALLED'].includes(
          inspected.error.kind,
        )
        return {
          ok: false,
          transient: isTransient,
          reason: 'UNTRUSTED_COMMIT_SOURCE',
          detail: `无法核验提交 ${commit.sha.slice(0, 7)} 的远端作者权限：${inspected.error.detail}`,
        }
      }
      const trusted = isTrustedGitHubProvenance(inspected.value, trustedAuthors)
      if (!trusted.trusted) {
        return {
          ok: false,
          transient: false,
          reason: 'UNTRUSTED_COMMIT_SOURCE',
          detail: trusted.detail,
        }
      }
    } else {
      const expectedName = configuredAuthor?.name.toLowerCase() ?? fallbackLocalAuthor?.name
      const expectedEmail = configuredAuthor?.email.toLowerCase() ?? fallbackLocalAuthor?.email
      if (
        expectedName === undefined ||
        expectedEmail === undefined ||
        commit.authorName.trim().toLowerCase() !== expectedName ||
        commit.authorEmail.trim().toLowerCase() !== expectedEmail
      ) {
        return {
          ok: false,
          transient: false,
          reason: 'UNTRUSTED_COMMIT_SOURCE',
          detail: `外部提交 ${commit.sha.slice(0, 7)} 作者 ${commit.authorName} <${commit.authorEmail}> 不属于受信任工作区/提交规范作者`,
        }
      }
    }

    const security = await inspectChangedPathsSecurity(
      input.task.worktree_path,
      commit.changedFiles,
      commit.sha,
    )
    if (!security.ok) {
      return {
        ok: false,
        transient: false,
        reason: 'SCOPE_VIOLATION',
        detail: `外部提交 ${commit.sha.slice(0, 7)} 未通过路径与符号链接安全校验：${security.error.detail}`,
      }
    }

    const touchedProtected = security.value.effectivePaths.filter((file) =>
      protectedPatterns.some((pattern) => matchesProtectedPath(file, pattern)),
    )
    if (touchedProtected.length > 0) {
      return {
        ok: false,
        transient: false,
        reason: 'PROTECTED_PATH_TOUCHED',
        detail: `外部提交 ${commit.sha.slice(0, 7)} 触及受保护路径：[${touchedProtected.slice(0, 8).join(', ')}]`,
      }
    }

    const outOfScope = security.value.effectivePaths.filter(
      (file) => !input.scopePaths.some((scope) => scopeAllows(scope, file)),
    )
    if (outOfScope.length > 0) {
      const wfNode = input.workflowNode
      const verdict =
        wfNode === null
          ? null
          : await asRole('keel_control', (c) =>
              evaluateAutoScopeExpansionAuthorizationInTx(c, {
                task: input.task,
                workflowNode: wfNode,
                repoBinding: input.repoBinding,
                candidatePaths: security.value.effectivePaths,
                now: input.now,
              }),
            )
      if (verdict?.allowed !== true) {
        return {
          ok: false,
          transient: false,
          reason: 'SCOPE_VIOLATION',
          detail: `外部提交 ${commit.sha.slice(0, 7)} 修改了越界路径：[${outOfScope.slice(0, 8).join(', ')}]`,
        }
      }
    }
  }

  return { ok: true }
}

async function revokeTaskActionsAndTargetsInTx(
  c: PoolClient,
  taskId: string,
  failureKind: 'PR_HEAD_DRIFT',
  detail: string,
  now: string,
): Promise<void> {
  await c.query(
    `UPDATE managed_execution_permit p
     SET status='REVOKED'
     FROM managed_action_intent i
     WHERE p.action_intent_id=i.id
       AND i.task_id=$1
       AND p.status='VALID'`,
    [taskId],
  )
  await c.query(
    `UPDATE managed_action_outbox o
     SET status='BLOCKED', last_error=$2, lease_token=NULL, lease_until=NULL, updated_at=$1
     FROM managed_action_intent i
     WHERE o.action_intent_id=i.id
       AND i.task_id=$3
       AND o.status IN ('PENDING','LEASED')`,
    [now, detail, taskId],
  )
  await c.query(
    `UPDATE managed_check_target
     SET status='FAILED', failure_kind=$2, last_error=$3,
         lease_token=NULL, lease_until=NULL, next_attempt_at=NULL, updated_at=$1
     WHERE task_id=$4 AND status IN ('PENDING','CHECKING')`,
    [now, failureKind, detail, taskId],
  )
}

function resolvePauseTransitionTrigger(
  from: ManagedTicketStatus,
): Parameters<typeof assertManagedTicketStatusTransition>[2] | null {
  switch (from) {
    case 'WAITING_GATEWAY':
      return 'GatewayBlockedOrFailed'
    case 'MERGING':
      return 'MergePrBlockedOrUncertain'
    case 'PAUSED':
      return null
    case 'READY':
    case 'RUNNING':
    case 'WAITING_HUMAN':
    case 'PR_OPENED':
    case 'CHECKING':
    case 'PR_READY':
    case 'PR_CHECKS_FAILED':
      return 'PauseTicket'
    default:
      return null
  }
}

async function pauseHeadDriftOwnerBudgetInTx(input: {
  readonly c: PoolClient
  readonly task: ManagedTicketTask
  readonly detail: string
  readonly remoteUrl: string
  readonly baseBranch: string
  readonly headBranch: string
  readonly localHeadSha: string | null
  readonly observedHeadSha: string | null
  readonly prNumber?: number
  readonly targetId?: string
  readonly trigger: HeadDriftTrigger
  readonly now: string
}): Promise<Result<Extract<ReconcileHeadDriftResult, { readonly outcome: 'paused_cooldown' }>>> {
  const { c } = input
  const lockedTask = (
    await c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE', [
      input.task.id,
    ])
  ).rows[0]
  if (lockedTask === undefined) return err(makeError('NOT_FOUND', '找不到 managed ticket task'))
  if (lockedTask.status !== 'PAUSED') {
    const pauseTrigger = resolvePauseTransitionTrigger(lockedTask.status)
    if (pauseTrigger === null) {
      return err(
        makeError('CONFLICT', `ticket task 当前状态 ${lockedTask.status} 不允许转为 PAUSED`),
      )
    }
    await revokeTaskActionsAndTargetsInTx(
      c,
      lockedTask.id,
      'PR_HEAD_DRIFT',
      input.detail,
      input.now,
    )
    assertManagedTicketStatusTransition(lockedTask.status, 'PAUSED', pauseTrigger)
  }
  const existingSup = objectRecord(objectRecord(lockedTask.handoff)?.supervision) ?? {}
  const { non_business_exit: _clearedNonBusiness, ...restSup } = existingSup
  const handoff = buildHandoffAfterHeadDrift(lockedTask.handoff, {
    head_drift_rejection: {
      reason: 'OWNER_BUDGET_EXHAUSTED',
      detail: input.detail,
      trigger: input.trigger,
      remote_url: input.remoteUrl,
      base_branch: input.baseBranch,
      head_branch: input.headBranch,
      local_head_sha: input.localHeadSha,
      observed_head_sha: input.observedHeadSha,
      pr_number: input.prNumber ?? null,
      target_id: input.targetId ?? null,
      rejected_at: input.now,
    },
    ...(Object.keys(restSup).length === 0 ? {} : { supervision: restSup }),
  })
  if (Object.keys(restSup).length === 0) {
    delete (handoff as Record<string, unknown>).supervision
  }
  const lastError = input.detail.slice(0, 2000)
  await c.query(
    `UPDATE managed_ticket_task
     SET status='PAUSED',
         pending_decision_id=NULL,
         pending_decision_revision=NULL,
         control_generation=control_generation+1,
         handoff=$2::jsonb,
         lease_token=NULL,
         lease_until=NULL,
         last_error=$3,
         updated_at=$4
     WHERE id=$1`,
    [lockedTask.id, JSON.stringify(handoff), lastError, input.now],
  )
  await isolateWorkflowNodeOnNonBusinessExitInTx(c, lockedTask.id, lastError, input.now)
  await ticketEvent(c, lockedTask.id, 'ManagedTicketPaused', {
    code: 'OWNER_BUDGET_EXHAUSTED',
    detail: input.detail,
    ownerOnly: true,
    ownerBudgetExhausted: true,
  })
  await ticketEvent(c, lockedTask.id, 'ManagedHeadDriftRejected', {
    reason: 'OWNER_BUDGET_EXHAUSTED',
    detail: input.detail,
    trigger: input.trigger,
    localHeadSha: input.localHeadSha,
    observedHeadSha: input.observedHeadSha,
    prNumber: input.prNumber ?? null,
    targetId: input.targetId ?? null,
    ownerOnly: true,
    ownerBudgetExhausted: true,
  })
  return ok({
    outcome: 'paused_cooldown',
    status: 'PAUSED',
    reason: 'OWNER_BUDGET_EXHAUSTED',
    detail: input.detail,
  })
}

async function rejectHeadDriftInTx(input: {
  readonly c: PoolClient
  readonly task: ManagedTicketTask
  readonly reason: HeadDriftRejectionReason
  readonly detail: string
  readonly localHeadSha: string | null
  readonly observedHeadSha: string | null
  readonly prNumber?: number
  readonly targetId?: string
  readonly trigger: HeadDriftTrigger
  readonly now: string
}): Promise<
  Result<
    Extract<
      ReconcileHeadDriftResult,
      { readonly outcome: 'rejected_waiting_human' | 'paused_cooldown' }
    >
  >
> {
  const { c } = input
  const lockedTask = (
    await c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE', [
      input.task.id,
    ])
  ).rows[0]
  if (lockedTask === undefined) return err(makeError('NOT_FOUND', '找不到 managed ticket task'))
  if (lockedTask.status === 'WAITING_HUMAN') {
    if (lockedTask.pending_decision_id !== null || input.trigger === 'waiting_human_pr_sync') {
      return ok({
        outcome: 'rejected_waiting_human',
        status: 'WAITING_HUMAN',
        reason: input.reason,
        detail: input.detail,
        decisionRequestId: lockedTask.pending_decision_id ?? '',
      })
    }
  }

  // HEAD_DRIFT_LIMIT（非安全类越权）：开启非业务冷却能力时先冷却 PAUSED，避免无意义阻塞人工
  if (input.reason === 'HEAD_DRIFT_LIMIT') {
    const repoBinding = await getRepoBinding(lockedTask.repo_id, c)
    if (resolveAutonomyRuntimeCapabilities(repoBinding?.autonomy_preset).autoCooldownNonBusiness) {
      const pauseTrigger = resolvePauseTransitionTrigger(lockedTask.status)
      if (lockedTask.status !== 'PAUSED' && pauseTrigger !== null) {
        await revokeTaskActionsAndTargetsInTx(
          c,
          lockedTask.id,
          'PR_HEAD_DRIFT',
          input.detail,
          input.now,
        )
        const prevExit = readNonBusinessExitState(lockedTask.handoff)
        const cooldownAttempts =
          prevExit?.code === 'HEAD_DRIFT_LIMIT' ? prevExit.cooldown_attempts + 1 : 1
        const nextRetryAt = computeNonBusinessCooldownRetryAt(input.now)
        const exitMeta: NonBusinessExitMetadata = {
          attribution: 'transient_resource_unavailable',
          code: 'HEAD_DRIFT_LIMIT',
          reason: input.detail,
          retry_condition: 'remote_branch_stabilized_after_cooldown',
          next_retry_at: nextRetryAt,
          cooldown_attempts: cooldownAttempts,
          exited_at: input.now,
        }
        const handoff = buildHandoffAfterHeadDrift(lockedTask.handoff, {
          head_drift_rejection: {
            reason: input.reason,
            detail: input.detail,
            trigger: input.trigger,
            local_head_sha: input.localHeadSha,
            observed_head_sha: input.observedHeadSha,
            pr_number: input.prNumber ?? null,
            target_id: input.targetId ?? null,
            head_branch:
              lockedTask.handoff &&
              typeof lockedTask.handoff === 'object' &&
              'head_branch' in lockedTask.handoff
                ? lockedTask.handoff.head_branch
                : null,
            rejected_at: input.now,
          },
          supervision: {
            ...(objectRecord(objectRecord(lockedTask.handoff)?.supervision) ?? {}),
            non_business_exit: exitMeta,
          },
        })
        const lastError = `HEAD_DRIFT_LIMIT: ${input.detail}`.slice(0, 2000)
        await pauseTaskNonBusinessInTx(c, lockedTask, {
          lastError,
          handoff,
          now: input.now,
          transitionTrigger: pauseTrigger,
          bumpControlGeneration: true,
          isolateReason: lastError,
          pausedEventPayload: {
            code: 'HEAD_DRIFT_LIMIT',
            detail: input.detail,
            nonBusinessExit: exitMeta,
          },
        })
        await ticketEvent(c, lockedTask.id, 'ManagedHeadDriftRejected', {
          reason: input.reason,
          detail: input.detail,
          trigger: input.trigger,
          localHeadSha: input.localHeadSha,
          observedHeadSha: input.observedHeadSha,
          prNumber: input.prNumber ?? null,
          targetId: input.targetId ?? null,
          nonBusinessExit: true,
          attribution: exitMeta.attribution,
          ownerOnly: false,
          nextRetryAt,
        })
        return ok({
          outcome: 'paused_cooldown',
          status: 'PAUSED',
          reason: 'HEAD_DRIFT_LIMIT',
          detail: input.detail,
        })
      }
      if (lockedTask.status === 'PAUSED' && input.trigger === 'supervisor_cooldown') {
        return ok({
          outcome: 'paused_cooldown',
          status: 'PAUSED',
          reason: 'HEAD_DRIFT_LIMIT',
          detail: input.detail,
        })
      }
    }
  }

  const humanTrigger = resolveWaitingHumanTransitionTrigger(lockedTask.status)
  if (
    humanTrigger === null ||
    !isAllowedManagedTicketTransition(lockedTask.status, 'WAITING_HUMAN')
  ) {
    return err(
      makeError(
        'CONFLICT',
        `ticket task 当前状态 ${lockedTask.status} 不允许转为 WAITING_HUMAN（${input.reason}）`,
      ),
    )
  }

  await revokeTaskActionsAndTargetsInTx(c, lockedTask.id, 'PR_HEAD_DRIFT', input.detail, input.now)

  const actionCategory =
    input.reason === 'HEAD_DRIFT_LIMIT'
      ? 'ticket.delivery.head-drift-limit'
      : 'ticket.delivery.head-drift-rejected'
  const decisionKey = `head-drift.${sha256CanonicalJson({
    taskId: lockedTask.id,
    generation: lockedTask.control_generation,
    reason: input.reason,
    observedHeadSha: input.observedHeadSha,
    targetId: input.targetId ?? null,
  })}`
  const technicalDriftExpiresAt =
    input.reason === 'HEAD_DRIFT_LIMIT' || input.reason === 'WORKTREE_DIRTY'
      ? defaultTechnicalDecisionExpiresAt({
          kind: 'recovery',
          actionCategory: 'ticket.delivery.head-drift-limit',
          decisionKey,
          nowIso: input.now,
        })
      : undefined
  const opened = await openDecisionRequestForTicket(
    {
      task_id: lockedTask.id,
      repo_id: lockedTask.repo_id,
      stage: lockedTask.current_stage,
      attempt: Math.max(1, lockedTask.attempts),
      decision_key: decisionKey,
      kind: 'recovery',
      question:
        `分支头变更自动重验被安全门禁拒绝（${input.reason}）：${input.detail}。` +
        '本地 worktree 现场未改动。请核实远端变更来源、范围与授权后决定是否人工处理并恢复，或取消本任务。',
      options: ['停止并等待人工处理（推荐）', '确认人工已核实并同步本地工作树后恢复重验'],
      action_category: actionCategory,
      impact: {
        environment: 'production',
        reversibility: 'partially_reversible',
        affected_resources: [
          lockedTask.worktree_path,
          ...(input.prNumber === undefined ? [] : [`pr:${input.prNumber}`]),
          ...(input.observedHeadSha === null ? [] : [`commit:${input.observedHeadSha}`]),
        ],
      },
      workflow_digest: lockedTask.package_digest,
      constraints: [
        'fail_closed_head_drift',
        ...(input.reason === 'AUTHORIZATION_CHANGED' ? ['authorization_recheck_failed'] : []),
      ],
      initial_status: 'WAITING_HUMAN',
      ...(technicalDriftExpiresAt === undefined ? {} : { expires_at: technicalDriftExpiresAt }),
    },
    input.now,
    c,
  )
  if (!opened.ok) return opened

  assertManagedTicketStatusTransition(lockedTask.status, 'WAITING_HUMAN', humanTrigger)
  const handoff = buildHandoffAfterHeadDrift(lockedTask.handoff, {
    head_drift_rejection: {
      reason: input.reason,
      detail: input.detail,
      trigger: input.trigger,
      local_head_sha: input.localHeadSha,
      observed_head_sha: input.observedHeadSha,
      pr_number: input.prNumber ?? null,
      rejected_at: input.now,
    },
  })
  await c.query(
    `UPDATE managed_ticket_task
     SET status='WAITING_HUMAN',
         pending_decision_id=$2,
         pending_decision_revision=$3,
         handoff=$4::jsonb,
         lease_token=NULL,
         lease_until=NULL,
         last_error=$5,
         updated_at=$6
     WHERE id=$1`,
    [
      lockedTask.id,
      opened.value.id,
      opened.value.revision,
      JSON.stringify(handoff),
      `HEAD_DRIFT_REJECTED: ${input.detail}`,
      input.now,
    ],
  )
  await ticketEvent(c, lockedTask.id, 'ManagedHeadDriftRejected', {
    reason: input.reason,
    detail: input.detail,
    trigger: input.trigger,
    localHeadSha: input.localHeadSha,
    observedHeadSha: input.observedHeadSha,
    prNumber: input.prNumber ?? null,
    targetId: input.targetId ?? null,
    decisionRequestId: opened.value.id,
  })
  await syncWorkflowAfterHeadDriftInTx(c, lockedTask.id, input.now)
  return ok({
    outcome: 'rejected_waiting_human',
    status: 'WAITING_HUMAN',
    reason: input.reason,
    detail: input.detail,
    decisionRequestId: opened.value.id,
  })
}

async function adoptHeadDriftCommitsInTx(input: {
  readonly c: PoolClient
  readonly task: ManagedTicketTask
  readonly workflowNode: WorkflowNodeReference | null
  readonly stages: readonly ManagedTicketStageRecord[]
  readonly previousHeadSha: string
  readonly newHeadSha: string
  readonly newDiffDigest: string
  readonly pureBaseOnly: boolean
  readonly baseBranch: string
  readonly syncedBaseSha: string | null
  readonly prNumber?: number
  readonly targetId?: string
  readonly trigger: HeadDriftTrigger
  readonly round: number
  readonly limit: number
  readonly backoffSeconds: number
  readonly commits: readonly BranchDriftCommitInfo[]
  readonly conflictFiles?: readonly string[]
  readonly now: string
}): Promise<Result<Extract<ReconcileHeadDriftResult, { readonly outcome: 'adopted_reverify' }>>> {
  const { c } = input
  const lockedTask = (
    await c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE', [
      input.task.id,
    ])
  ).rows[0]
  if (lockedTask === undefined) return err(makeError('NOT_FOUND', '找不到 managed ticket task'))
  if (input.trigger === 'waiting_human_pr_sync') {
    if (lockedTask.control_generation !== input.task.control_generation) {
      return err(makeError('CONFLICT', 'ticket 控制代次已变化，放弃过期的自动分支头采纳'))
    }
    const nowMs = Date.parse(input.now)
    const leaseUntilMs =
      lockedTask.lease_until === null ? Number.NaN : Date.parse(String(lockedTask.lease_until))
    if (
      lockedTask.lease_token !== null &&
      (!Number.isFinite(leaseUntilMs) || !Number.isFinite(nowMs) || leaseUntilMs > nowMs)
    ) {
      return err(makeError('CONFLICT', 'ticket 当前持有活跃执行租约，暂不自动采纳分支头'))
    }
    const inflightOutbox = await c.query(
      `SELECT 1 FROM managed_action_outbox o
       JOIN managed_action_intent i ON i.id = o.action_intent_id
       WHERE i.task_id=$1 AND o.status IN ('EXECUTING','UNCERTAIN')
       LIMIT 1`,
      [lockedTask.id],
    )
    if (inflightOutbox.rowCount === 1) {
      return err(makeError('CONFLICT', '存在执行中或待对账外部动作，暂不自动采纳分支头'))
    }
    const runningStage = await c.query(
      `SELECT 1 FROM managed_ticket_stage WHERE task_id=$1 AND status='RUNNING' LIMIT 1`,
      [lockedTask.id],
    )
    if (runningStage.rowCount === 1) {
      return err(makeError('CONFLICT', '存在运行中执行阶段，暂不自动采纳分支头'))
    }
  }
  if (
    lockedTask.status === 'READY' &&
    objectRecord(lockedTask.handoff)?.head_sha === input.newHeadSha
  ) {
    const nextStage = lockedTask.current_stage === 'execute' ? 'execute' : 'verify'
    return ok({
      outcome: 'adopted_reverify',
      status: 'READY',
      nextStage,
      headSha: input.newHeadSha,
      pureBaseOnly: input.pureBaseOnly,
      round: input.round,
      backoffSeconds: input.backoffSeconds,
    })
  }
  const readyTrigger = resolveReadyTransitionTrigger(lockedTask.status)
  if (lockedTask.status !== 'READY' && readyTrigger === null) {
    return err(
      makeError('CONFLICT', `ticket task 当前状态 ${lockedTask.status} 不允许退回 READY 重验`),
    )
  }

  await revokeTaskActionsAndTargetsInTx(
    c,
    lockedTask.id,
    'PR_HEAD_DRIFT',
    `PR_HEAD_DRIFT: 分支头已更新至 ${input.newHeadSha}，旧交付动作与许可已失效`,
    input.now,
  )
  const wasWaitingHuman = lockedTask.status === 'WAITING_HUMAN'
  if (wasWaitingHuman) {
    await c.query(
      `UPDATE managed_decision_request
       SET status='CANCELLED', updated_at=$2
       WHERE managed_ticket_task_id=$1
         AND status IN ('OPEN','PROCESSING','WAITING_HUMAN')`,
      [lockedTask.id, input.now],
    )
  }

  const backoffPatch =
    input.backoffSeconds > 0
      ? {
          infra_backoff: {
            seconds: input.backoffSeconds,
            retry_after: new Date(
              Date.parse(input.now) + input.backoffSeconds * 1000,
            ).toISOString(),
            reason: 'PR_HEAD_DRIFT',
            round: input.round,
          },
        }
      : {}

  const originalExecuteSha = await resolveOriginalExecuteCommitSha(
    lockedTask,
    input.stages,
    input.previousHeadSha,
  )

  if (input.conflictFiles !== undefined) {
    if (input.workflowNode !== null) {
      await invalidateNodeEvidence(
        c,
        input.workflowNode.workflow_id,
        input.workflowNode.id,
        'PR_HEAD_DRIFT_CONFLICT',
        ['verify', 'review', 'land'],
      )
    }
    const handoff = buildHandoffAfterHeadDrift(lockedTask.handoff, {
      ...backoffPatch,
      merge_sync_conflict: {
        count: input.round,
        base_branch: input.baseBranch,
        base_sha: input.syncedBaseSha ?? input.newHeadSha,
        head_sha: input.previousHeadSha,
        ...(input.prNumber === undefined ? {} : { pr_number: input.prNumber }),
        conflict_files: [...input.conflictFiles],
      },
    })
    if (lockedTask.status !== 'READY' && readyTrigger !== null) {
      assertManagedTicketStatusTransition(lockedTask.status, 'READY', readyTrigger)
    }
    await c.query(
      `UPDATE managed_ticket_task
       SET status='READY',
           current_stage='execute',
           control_generation=control_generation + $4,
           max_attempts=GREATEST(max_attempts, attempts + 4),
           handoff=$2::jsonb,
           pending_decision_id=NULL,
           pending_decision_revision=NULL,
           lease_token=NULL,
           lease_until=NULL,
           last_error=NULL,
           updated_at=$3
       WHERE id=$1`,
      [lockedTask.id, JSON.stringify(handoff), input.now, wasWaitingHuman ? 1 : 0],
    )
    await ticketEvent(c, lockedTask.id, 'ManagedHeadDriftAdopted', {
      trigger: input.trigger,
      round: input.round,
      limit: input.limit,
      backoffSeconds: input.backoffSeconds,
      previousHeadSha: input.previousHeadSha,
      adoptedHeadSha: input.newHeadSha,
      diffDigest: input.newDiffDigest,
      syncedBaseSha: input.syncedBaseSha ?? null,
      pureBaseOnly: false,
      conflictFiles: input.conflictFiles,
      nextStage: 'execute',
      targetId: input.targetId ?? null,
    })
    await syncWorkflowAfterHeadDriftInTx(c, lockedTask.id, input.now)
    return ok({
      outcome: 'adopted_reverify',
      status: 'READY',
      nextStage: 'execute',
      headSha: input.newHeadSha,
      pureBaseOnly: false,
      round: input.round,
      backoffSeconds: input.backoffSeconds,
    })
  }

  if (input.pureBaseOnly) {
    if (input.workflowNode !== null) {
      await invalidateNodeEvidence(
        c,
        input.workflowNode.workflow_id,
        input.workflowNode.id,
        'PR_HEAD_DRIFT_BASE_SYNC',
        ['verify', 'review', 'land'],
      )
    }
    const handoff = buildHandoffAfterHeadDrift(lockedTask.handoff, {
      ...backoffPatch,
      head_sha: input.newHeadSha,
      diff_digest: input.newDiffDigest,
      merge_sync: {
        conflict: false,
        base_branch: input.baseBranch,
        base_sha: input.syncedBaseSha,
        previous_head_sha: input.previousHeadSha,
        execute_commit_sha: originalExecuteSha,
        synced_head_sha: input.newHeadSha,
        synced_at: input.now,
        pr_number: input.prNumber ?? null,
        reason: 'PR_HEAD_DRIFT',
      },
    })
    if (lockedTask.status !== 'READY' && readyTrigger !== null) {
      assertManagedTicketStatusTransition(lockedTask.status, 'READY', readyTrigger)
    }
    await c.query(
      `UPDATE managed_ticket_task
       SET status='READY',
           current_stage='verify',
           control_generation=control_generation + $4,
           max_attempts=GREATEST(max_attempts, attempts + 4),
           handoff=$2::jsonb,
           pending_decision_id=NULL,
           pending_decision_revision=NULL,
           lease_token=NULL,
           lease_until=NULL,
           last_error=NULL,
           updated_at=$3
       WHERE id=$1`,
      [lockedTask.id, JSON.stringify(handoff), input.now, wasWaitingHuman ? 1 : 0],
    )
  } else {
    if (input.workflowNode !== null) {
      await invalidateNodeEvidence(
        c,
        input.workflowNode.workflow_id,
        input.workflowNode.id,
        'PR_HEAD_DRIFT_EXTERNAL_COMMIT',
        ['execute', 'verify', 'review', 'land'],
      )
    }
    const loadedPkg = await loadTicketPackage(c, lockedTask.package_digest)
    if (!loadedPkg.ok) return loadedPkg
    const executeDef = loadedPkg.value.package.stages.find((entry) => entry.stage === 'execute')
    if (executeDef === undefined) {
      return err(makeError('PROTOCOL_ERROR', '固定包缺少 execute 阶段定义'))
    }
    const maxAttemptRow = (
      await c.query<{ max_attempt: number }>(
        'SELECT COALESCE(MAX(attempt), 0)::int AS max_attempt FROM managed_ticket_stage WHERE task_id=$1',
        [lockedTask.id],
      )
    ).rows[0]
    const nextAttempt = Number(maxAttemptRow?.max_attempt ?? 0) + 1
    const stageId = randomUUID()
    const syntheticInputDigest = sha256CanonicalJson({
      adopted_head_drift: true,
      previous_head_sha: input.previousHeadSha,
      adopted_head_sha: input.newHeadSha,
      trigger: input.trigger,
      round: input.round,
    })
    const syntheticResult = {
      schema_version: '1.0',
      stage: 'execute',
      status: 'completed',
      summary: `已核验并接纳远端/外部同范围提交至 ${input.newHeadSha}，进入全量 verify → review → land 重验。`,
      commit: input.newHeadSha,
      worktree_head: input.newHeadSha,
    }
    const syntheticEvidence = {
      adopted_head_drift: {
        previous_head_sha: input.previousHeadSha,
        adopted_head_sha: input.newHeadSha,
        trigger: input.trigger,
        round: input.round,
        commits: input.commits.map((entry) => ({
          sha: entry.sha,
          kind: entry.kind,
          author: `${entry.authorName} <${entry.authorEmail}>`,
          changed_files: entry.changedFiles,
        })),
      },
      git: {
        diff_digest: input.newDiffDigest,
      },
    }
    await c.query(
      `INSERT INTO managed_ticket_stage(
        id, task_id, stage, attempt, status, package_digest, baseline_commit,
        input_commit, input_digest, gate_digest
      ) VALUES($1,$2,'execute',$3,'RUNNING',$4,$5,$6,$7,$8)`,
      [
        stageId,
        lockedTask.id,
        nextAttempt,
        lockedTask.package_digest,
        lockedTask.baseline_commit,
        input.previousHeadSha,
        syntheticInputDigest,
        stageGateDigest(executeDef),
      ],
    )
    const outputDigest = sha256CanonicalJson(syntheticResult)
    const evidenceDigest = sha256CanonicalJson(syntheticEvidence)
    // 远端 head_drift 采纳未调用任何 Keel 模型，确切消耗为 0（而非缺失不可观测）
    await c.query(
      `UPDATE managed_ticket_stage
       SET status='SUCCEEDED',
           output_commit=$2,
           output_digest=$3,
           evidence_digest=$4,
           result=$5::jsonb,
           evidence=$6::jsonb,
           usage='{"tokens_in":0,"tokens_out":0,"cost_usd":0,"cost_basis":"billed"}'::jsonb,
           ended_at=$7
       WHERE id=$1`,
      [
        stageId,
        input.newHeadSha,
        outputDigest,
        evidenceDigest,
        JSON.stringify(syntheticResult),
        JSON.stringify(syntheticEvidence),
        input.now,
      ],
    )
    const worktreeInfo = await inspectTicketWorktree(lockedTask.worktree_path)
    const branchName = worktreeInfo.ok
      ? worktreeInfo.value.branch
      : `ai/adopted-${lockedTask.id.slice(0, 8)}`
    await recordWorkflowStageEvidence(
      c,
      input.workflowNode,
      'execute',
      executeDef,
      input.newHeadSha,
      input.newDiffDigest,
      branchName,
      syntheticResult,
      syntheticEvidence,
      lockedTask.package_digest,
    )

    const handoff = buildHandoffAfterHeadDrift(lockedTask.handoff, {
      ...backoffPatch,
      head_sha: input.newHeadSha,
      diff_digest: input.newDiffDigest,
    })
    // 保留仍为新 HEAD 祖先的 merge_sync 基线（由 EffectiveBranchDelta 自动经 merge-base 复核）
    if (lockedTask.status !== 'READY' && readyTrigger !== null) {
      assertManagedTicketStatusTransition(lockedTask.status, 'READY', readyTrigger)
    }
    await c.query(
      `UPDATE managed_ticket_task
       SET status='READY',
           current_stage='verify',
           attempts=GREATEST(attempts, $5),
           control_generation=control_generation + $4,
           max_attempts=GREATEST(max_attempts, GREATEST(attempts, $5) + 4),
           handoff=$2::jsonb,
           pending_decision_id=NULL,
           pending_decision_revision=NULL,
           lease_token=NULL,
           lease_until=NULL,
           last_error=NULL,
           updated_at=$3
       WHERE id=$1`,
      [lockedTask.id, JSON.stringify(handoff), input.now, wasWaitingHuman ? 1 : 0, nextAttempt],
    )
  }

  await ticketEvent(c, lockedTask.id, 'ManagedHeadDriftAdopted', {
    trigger: input.trigger,
    round: input.round,
    limit: input.limit,
    backoffSeconds: input.backoffSeconds,
    previousHeadSha: input.previousHeadSha,
    adoptedHeadSha: input.newHeadSha,
    diffDigest: input.newDiffDigest,
    syncedBaseSha: input.syncedBaseSha ?? null,
    pureBaseOnly: input.pureBaseOnly,
    nextStage: 'verify',
    targetId: input.targetId ?? null,
    commits: input.commits.map((entry) => ({ sha: entry.sha, kind: entry.kind })),
  })
  await syncWorkflowAfterHeadDriftInTx(c, lockedTask.id, input.now)
  return ok({
    outcome: 'adopted_reverify',
    status: 'READY',
    nextStage: 'verify',
    headSha: input.newHeadSha,
    pureBaseOnly: input.pureBaseOnly,
    round: input.round,
    backoffSeconds: input.backoffSeconds,
  })
}

async function syncWorkflowAfterHeadDriftInTx(
  c: PoolClient,
  taskId: string,
  now: string,
): Promise<void> {
  const bound = (
    await c.query<{
      node_id: string
      node_status: string
      workflow_id: string
      graph_version: number
      workflow_status: string
      workflow_last_error: string | null
      workflow_attempts: number
      workflow_max_attempts: number
    }>(
      `SELECT n.id AS node_id, n.status AS node_status,
              w.id AS workflow_id, w.current_graph_version AS graph_version,
              w.status AS workflow_status, w.last_error AS workflow_last_error,
              w.attempts AS workflow_attempts, w.max_attempts AS workflow_max_attempts
       FROM managed_workflow_node n
       JOIN managed_workflow w
         ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
       WHERE n.ticket_task_id = $1
       LIMIT 1`,
      [taskId],
    )
  ).rows[0]
  if (bound === undefined) return

  if (
    bound.node_status === 'FAILED' ||
    bound.node_status === 'PR_READY' ||
    bound.node_status === 'WAITING_HUMAN' ||
    bound.node_status === 'WAITING_GATEWAY'
  ) {
    await c.query(
      `UPDATE managed_workflow_node
       SET status='READY', last_error=NULL, updated_at=$2
       WHERE id=$1`,
      [bound.node_id, now],
    )
  }

  const wfErr = bound.workflow_last_error ?? ''
  if (
    (bound.workflow_status !== 'PAUSED' &&
      bound.workflow_status !== 'WAITING_HUMAN' &&
      bound.workflow_status !== 'WAITING_GATEWAY') ||
    wfErr.startsWith('PAUSED_BY_USER') ||
    wfErr.startsWith('MANUALLY_PAUSED') ||
    wfErr.startsWith('OWNER_BUDGET_EXHAUSTED:')
  ) {
    return
  }

  const siblings = (
    await c.query<{
      status: string
      ticket_task_id: string | null
      last_error: string | null
    }>(
      `SELECT status, ticket_task_id, last_error
       FROM managed_workflow_node
       WHERE workflow_id=$1 AND graph_version=$2`,
      [bound.workflow_id, bound.graph_version],
    )
  ).rows
  if (bound.workflow_status === 'PAUSED') {
    const stillBlocked = siblings.some(
      (entry) =>
        entry.status === 'FAILED' ||
        (entry.status === 'PENDING' && entry.ticket_task_id === null && entry.last_error !== null),
    )
    if (stillBlocked) return
  }

  const wfTrigger =
    bound.workflow_status === 'WAITING_HUMAN'
      ? 'ResumeReady'
      : bound.workflow_status === 'WAITING_GATEWAY'
        ? 'GatewaySettled'
        : 'WorkflowRetry'
  const expectedFrom: 'WAITING_HUMAN' | 'WAITING_GATEWAY' | 'PAUSED' =
    bound.workflow_status === 'WAITING_HUMAN'
      ? 'WAITING_HUMAN'
      : bound.workflow_status === 'WAITING_GATEWAY'
        ? 'WAITING_GATEWAY'
        : 'PAUSED'
  await syncManagedWorkflowStatusInTx(c, bound.workflow_id, 'READY', wfTrigger, {
    expectedFromStatuses: [expectedFrom],
    lastError: null,
    clearLease: true,
    ...(bound.workflow_attempts >= bound.workflow_max_attempts
      ? { maxAttempts: bound.workflow_attempts + 5 }
      : {}),
    updatedAt: now,
  })
}

async function lockTaskControlChainInCanonicalOrderInTx(
  c: PoolClient,
  taskId: string,
  options: { readonly skipWorkflowLock: boolean; readonly enforceIdleWorkflow: boolean },
): Promise<Result<void>> {
  // 严格遵守全局锁序：managed_workflow -> managed_action_outbox (ASC) -> managed_check_target (ASC) -> managed_ticket_task
  if (!options.skipWorkflowLock) {
    if (options.enforceIdleWorkflow) {
      const wfLock = await lockWorkflowForTaskResumeInTx(c, taskId)
      if (!wfLock.ok) return wfLock
    } else {
      await c.query(
        `SELECT w.id
         FROM managed_workflow w
         WHERE w.id = (
           SELECT n.workflow_id
           FROM managed_workflow_node n
           JOIN managed_workflow wf
             ON wf.id = n.workflow_id AND wf.current_graph_version = n.graph_version
           WHERE n.ticket_task_id = $1
           LIMIT 1
         )
         FOR UPDATE`,
        [taskId],
      )
    }
  }
  await c.query(
    `SELECT o.id
     FROM managed_action_outbox o
     JOIN managed_action_intent i ON i.id = o.action_intent_id
     WHERE i.task_id = $1
     ORDER BY o.id ASC
     FOR UPDATE OF o`,
    [taskId],
  )
  await c.query(
    `SELECT id
     FROM managed_check_target
     WHERE task_id = $1
     ORDER BY id ASC
     FOR UPDATE`,
    [taskId],
  )
  return ok(undefined)
}

async function runLockedWorkflowAction<T>(
  taskId: string,
  skipWorkflowLock: boolean,
  fn: (c: PoolClient) => Promise<Result<T>>,
  options: { readonly enforceIdleWorkflow?: boolean } = {},
): Promise<Result<T>> {
  return asRole('keel_control', async (c) => {
    const locked = await lockTaskControlChainInCanonicalOrderInTx(c, taskId, {
      skipWorkflowLock,
      enforceIdleWorkflow: options.enforceIdleWorkflow === true,
    })
    if (!locked.ok) return locked
    return fn(c)
  })
}

function runRemoteHeadRejection<T>(
  input: ReconcileRemoteHeadDriftInput,
  task: ManagedTicketTask,
  fn: (c: PoolClient) => Promise<Result<T>>,
): Promise<Result<T>> {
  if (input.archiveObservation !== undefined)
    return Promise.resolve(err(makeError('STALE_EVIDENCE', '归档换头无法通过受控重验，保留原门禁')))
  return runLockedWorkflowAction(task.id, input.skipWorkflowLock === true, fn)
}

async function runRemoteHeadMutation<T>(
  input: ReconcileRemoteHeadDriftInput,
  task: ManagedTicketTask,
  fn: (c: PoolClient) => Promise<Result<T>>,
): Promise<Result<T>> {
  const observation = input.archiveObservation
  if (observation === undefined)
    return runLockedWorkflowAction(task.id, input.skipWorkflowLock === true, fn)

  const fenced = await withManagedWorkflowClaim(
    observation.claim,
    async (c): Promise<Result<T>> => {
      const moved = () => err<T>(makeError('CONFLICT', '归档换头前当前图、工单或 PR 绑定已变化'))
      if (input.trigger !== 'archive_pr_ready' || input.targetId === undefined) return moved()
      const current = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
          [task.id],
        )
      ).rows[0]
      if (
        current === undefined ||
        current.repo_id !== task.repo_id ||
        current.status !== 'PR_READY' ||
        current.control_generation !== task.control_generation ||
        current.baseline_commit !== task.baseline_commit ||
        current.worktree_path !== task.worktree_path
      )
        return moved()
      const node = await c.query(
        `SELECT n.id FROM managed_workflow_node n
       JOIN managed_workflow w ON w.id=n.workflow_id AND w.current_graph_version=n.graph_version
       WHERE n.id=$1 AND w.id=$2 AND w.repo_id=$3 AND w.completion_target='pr_ready'
         AND n.ticket_task_id=$4 AND n.status='PR_READY'
       FOR UPDATE OF n`,
        [observation.nodeId, observation.claim.workflow.id, task.repo_id, task.id],
      )
      if (node.rowCount !== 1) return moved()
      const target = await lockCheckTargetForRecovery(c, input.targetId)
      const handoff = objectRecord(current.handoff)
      if (
        target === null ||
        target.status !== 'READY' ||
        target.repo_id !== current.repo_id ||
        target.task_id !== current.id ||
        target.remote_url !== input.remoteUrl ||
        target.pr_number !== input.prNumber ||
        target.base_branch !== input.baseBranch ||
        target.head_branch !== input.headBranch ||
        handoff?.head_sha !== target.head_sha ||
        objectRecord(handoff.check_gate)?.target_id !== target.id
      )
        return moved()
      return fn(c)
    },
  )
  return fenced.ok ? fenced.value : fenced
}

async function countHeadDriftAdopted(
  c: PoolClient,
  taskId: string,
): Promise<{
  readonly count: number
  readonly lastAdoptedHeadSha: string | null
  readonly seenHeadShas: ReadonlySet<string>
  readonly seenDiffDigests: ReadonlySet<string>
  readonly seenPureBaseShas: ReadonlySet<string>
}> {
  const res = await c.query<{ payload: unknown }>(
    `SELECT payload
     FROM managed_ticket_event
     WHERE task_id=$1 AND type='ManagedHeadDriftAdopted'
     ORDER BY seq ASC`,
    [taskId],
  )
  const seenHeadShas = new Set<string>()
  const seenDiffDigests = new Set<string>()
  const seenPureBaseShas = new Set<string>()
  let lastAdoptedHeadSha: string | null = null
  for (const row of res.rows) {
    const payload = objectRecord(row.payload)
    if (payload === null) continue
    if (typeof payload.adoptedHeadSha === 'string' && VALID_SHA.test(payload.adoptedHeadSha)) {
      lastAdoptedHeadSha = payload.adoptedHeadSha
      seenHeadShas.add(payload.adoptedHeadSha)
    }
    if (typeof payload.previousHeadSha === 'string' && VALID_SHA.test(payload.previousHeadSha)) {
      seenHeadShas.add(payload.previousHeadSha)
    }
    if (typeof payload.diffDigest === 'string' && payload.diffDigest.length > 0) {
      seenDiffDigests.add(payload.diffDigest)
    }
    if (
      payload.pureBaseOnly === true &&
      typeof payload.syncedBaseSha === 'string' &&
      VALID_SHA.test(payload.syncedBaseSha)
    ) {
      seenPureBaseShas.add(payload.syncedBaseSha)
    }
  }
  return {
    count: res.rows.length,
    lastAdoptedHeadSha,
    seenHeadShas,
    seenDiffDigests,
    seenPureBaseShas,
  }
}

export async function reconcileTicketHeadDrift(
  input: ReconcileRemoteHeadDriftInput,
): Promise<Result<ReconcileHeadDriftResult>> {
  const now = input.now ?? new Date().toISOString()
  const explicitLimit = input.headDriftLimit
  const limit = explicitLimit ?? MANAGED_TICKET_HEAD_DRIFT_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 0) {
    return err(makeError('SCHEMA_VIOLATION', 'headDriftLimit 必须是非负整数'))
  }

  const snapshot = await asRole('keel_control', async (c) => {
    const task = (
      await c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1', [
        input.taskId,
      ])
    ).rows[0]
    if (task === undefined) return null
    const stages = await listManagedTicketStagesInTx(c, task.id)
    const workflowNode = await workflowNodeForTicketInTx(c, task.id)
    const knownPushHeads = await listKnownBranchPushHeadShas(task.id, input.headBranch, null, c)
    const driftStats = await countHeadDriftAdopted(c, task.id)
    return {
      task,
      stages,
      workflowNode,
      previousPushedHeadSha: knownPushHeads[0] ?? null,
      driftStats,
    }
  })
  if (snapshot === null) return err(makeError('NOT_FOUND', '找不到 managed ticket task'))
  const { task, stages, workflowNode, previousPushedHeadSha, driftStats } = snapshot

  const repoBinding = await getRepoBinding(task.repo_id)
  if (repoBinding === null) return err(makeError('NOT_FOUND', '找不到 repo 绑定'))

  if (
    repoBinding.remote_url !== input.remoteUrl ||
    repoBinding.default_branch !== input.baseBranch
  ) {
    return runRemoteHeadRejection(input, task, (c) =>
      rejectHeadDriftInTx({
        c,
        task,
        reason: 'AUTHORIZATION_CHANGED',
        detail: '仓库 remote_url 或 default_branch 已变化，拒绝自动追随分支头',
        localHeadSha: null,
        observedHeadSha: null,
        ...(input.prNumber === undefined ? {} : { prNumber: input.prNumber }),
        ...(input.targetId === undefined ? {} : { targetId: input.targetId }),
        trigger: input.trigger,
        now,
      }),
    )
  }

  const authCheck = await asRole('keel_control', (c) =>
    checkDeliveryAuthorizationForDrift(c, task, repoBinding, input.headBranch, input.targetId, now),
  )
  if (!authCheck.ok) {
    return runRemoteHeadRejection(input, task, (c) =>
      rejectHeadDriftInTx({
        c,
        task,
        reason: 'AUTHORIZATION_CHANGED',
        detail: authCheck.detail,
        localHeadSha: null,
        observedHeadSha: null,
        ...(input.prNumber === undefined ? {} : { prNumber: input.prNumber }),
        ...(input.targetId === undefined ? {} : { targetId: input.targetId }),
        trigger: input.trigger,
        now,
      }),
    )
  }

  const worktree = await inspectTicketWorktree(task.worktree_path)
  if (!worktree.ok) return worktree
  if (!worktree.value.clean) {
    return runRemoteHeadRejection(input, task, (c) =>
      rejectHeadDriftInTx({
        c,
        task,
        reason: 'WORKTREE_DIRTY',
        detail: '本地 worktree 存在未提交改动，拒绝覆盖以采纳远端分支头变更',
        localHeadSha: worktree.value.head,
        observedHeadSha: null,
        ...(input.prNumber === undefined ? {} : { prNumber: input.prNumber }),
        ...(input.targetId === undefined ? {} : { targetId: input.targetId }),
        trigger: input.trigger,
        now,
      }),
    )
  }

  const handoffHead = objectRecord(task.handoff)?.head_sha
  const localHeadSha = worktree.value.head
  const expectedLocal =
    typeof handoffHead === 'string' && VALID_SHA.test(handoffHead)
      ? handoffHead
      : expectedInputCommit(task, stages)
  if (worktree.value.branch !== input.headBranch || localHeadSha !== expectedLocal) {
    return runRemoteHeadRejection(input, task, (c) =>
      rejectHeadDriftInTx({
        c,
        task,
        reason: 'NON_FAST_FORWARD',
        detail: `本地 worktree (${worktree.value.branch}@${localHeadSha}) 与已记录提交 (${input.headBranch}@${expectedLocal}) 不一致`,
        localHeadSha,
        observedHeadSha: null,
        ...(input.prNumber === undefined ? {} : { prNumber: input.prNumber }),
        ...(input.targetId === undefined ? {} : { targetId: input.targetId }),
        trigger: input.trigger,
        now,
      }),
    )
  }

  const inspected = await inspectRemoteBranchDrift({
    worktreePath: task.worktree_path,
    remoteUrl: input.remoteUrl,
    baseBranch: input.baseBranch,
    headBranch: input.headBranch,
    localHeadSha,
    previousPushedHeadSha,
    ...(repoBinding.git_remote_timeout_ms === null ||
    repoBinding.git_remote_timeout_ms === undefined
      ? {}
      : { timeoutMs: resolveGitRemoteTimeoutMs(repoBinding.git_remote_timeout_ms) }),
  })
  if (!inspected.ok) return inspected
  if (
    input.archiveObservation !== undefined &&
    (!('remoteHeadSha' in inspected.value) ||
      inspected.value.remoteHeadSha !== input.archiveObservation.headSha)
  ) {
    return err(
      makeError('STALE_EVIDENCE', '归档 PR head 已变化或无法核实，当前 Git 引用与观察不一致'),
    )
  }

  if (inspected.value.status === 'up_to_date' || inspected.value.status === 'local_ahead') {
    return ok({ outcome: 'unchanged', status: task.status })
  }
  if (inspected.value.status === 'remote_absent') {
    return runRemoteHeadRejection(input, task, (c) =>
      rejectHeadDriftInTx({
        c,
        task,
        reason: 'NON_FAST_FORWARD',
        detail: `远端分支 ${input.headBranch} 已不存在`,
        localHeadSha,
        observedHeadSha: null,
        ...(input.prNumber === undefined ? {} : { prNumber: input.prNumber }),
        ...(input.targetId === undefined ? {} : { targetId: input.targetId }),
        trigger: input.trigger,
        now,
      }),
    )
  }
  if (inspected.value.status === 'non_fast_forward') {
    const remoteHead = inspected.value.remoteHeadSha
    return runRemoteHeadRejection(input, task, (c) =>
      rejectHeadDriftInTx({
        c,
        task,
        reason: 'NON_FAST_FORWARD',
        detail: `检测到非 fast-forward 历史改写（远端 ${remoteHead.slice(0, 7)} 未包含本地提交 ${localHeadSha.slice(0, 7)}），拒绝覆写`,
        localHeadSha,
        observedHeadSha: remoteHead,
        ...(input.prNumber === undefined ? {} : { prNumber: input.prNumber }),
        ...(input.targetId === undefined ? {} : { targetId: input.targetId }),
        trigger: input.trigger,
        now,
      }),
    )
  }
  if (inspected.value.status === 'merge_proof_unknown') {
    return err(
      makeError(
        inspected.value.retryable ? 'HARNESS_UNAVAILABLE' : 'CAPABILITY_UNSUPPORTED',
        inspected.value.detail,
      ),
    )
  }
  if (inspected.value.status === 'unsupported_merge') {
    const remoteHead = inspected.value.remoteHeadSha
    const detail = inspected.value.detail
    return runRemoteHeadRejection(input, task, (c) =>
      rejectHeadDriftInTx({
        c,
        task,
        reason: 'UNSUPPORTED_MERGE',
        detail,
        localHeadSha,
        observedHeadSha: remoteHead,
        ...(input.prNumber === undefined ? {} : { prNumber: input.prNumber }),
        ...(input.targetId === undefined ? {} : { targetId: input.targetId }),
        trigger: input.trigger,
        now,
      }),
    )
  }

  const drift = inspected.value
  if (drift.remoteHeadSha === driftStats.lastAdoptedHeadSha && task.status === 'READY') {
    return ok({
      outcome: 'adopted_reverify',
      status: 'READY',
      nextStage: task.current_stage === 'execute' ? 'execute' : 'verify',
      headSha: drift.remoteHeadSha,
      pureBaseOnly: drift.pureBaseOnly,
      round: driftStats.count,
      backoffSeconds: 0,
    })
  }

  const scopePaths = workflowNode?.scope_paths ?? repoBinding.default_scope_paths ?? ['.']
  const verifiedCommits = await verifyExternalCommits({
    task,
    repoBinding,
    workflowNode,
    remoteUrl: input.remoteUrl,
    scopePaths,
    commits: drift.commits,
    pullRequestStates: input.pullRequestStates,
    now,
  })
  if (!verifiedCommits.ok) {
    if (verifiedCommits.transient) {
      return err(makeError('HARNESS_UNAVAILABLE', verifiedCommits.detail))
    }
    return runRemoteHeadRejection(input, task, (c) =>
      rejectHeadDriftInTx({
        c,
        task,
        reason: verifiedCommits.reason,
        detail: verifiedCommits.detail,
        localHeadSha,
        observedHeadSha: drift.remoteHeadSha,
        ...(input.prNumber === undefined ? {} : { prNumber: input.prNumber }),
        ...(input.targetId === undefined ? {} : { targetId: input.targetId }),
        trigger: input.trigger,
        now,
      }),
    )
  }

  const highAutonomyUnlimited =
    resolveAutonomyRuntimeCapabilities(repoBinding.autonomy_preset).autoReworkAndRootRecovery &&
    explicitLimit === undefined
  const effectiveLimit = highAutonomyUnlimited ? Math.max(limit, driftStats.count + 1) : limit

  if (highAutonomyUnlimited) {
    const budgetCheck = await asRole('keel_control', (c) =>
      checkHighAutonomyRootBudgetInTx(c, {
        taskId: task.id,
        repoId: task.repo_id,
        now,
        requireActiveDelegation: true,
      }),
    )
    if (!budgetCheck.allowed) {
      if (budgetCheck.code !== 'PERMISSION_DENIED') {
        return runRemoteHeadRejection(input, task, (c) =>
          pauseHeadDriftOwnerBudgetInTx({
            c,
            task,
            detail: budgetCheck.detail,
            remoteUrl: input.remoteUrl,
            baseBranch: input.baseBranch,
            headBranch: input.headBranch,
            localHeadSha,
            observedHeadSha: drift.remoteHeadSha,
            ...(input.prNumber === undefined ? {} : { prNumber: input.prNumber }),
            ...(input.targetId === undefined ? {} : { targetId: input.targetId }),
            trigger: input.trigger,
            now,
          }),
        )
      }
      return runRemoteHeadRejection(input, task, (c) =>
        rejectHeadDriftInTx({
          c,
          task,
          reason: 'AUTHORIZATION_CHANGED',
          detail: budgetCheck.detail,
          localHeadSha,
          observedHeadSha: drift.remoteHeadSha,
          ...(input.prNumber === undefined ? {} : { prNumber: input.prNumber }),
          ...(input.targetId === undefined ? {} : { targetId: input.targetId }),
          trigger: input.trigger,
          now,
        }),
      )
    }

    const baseOscillating =
      drift.pureBaseOnly &&
      drift.latestSyncedBaseSha !== null &&
      driftStats.seenPureBaseShas.has(drift.latestSyncedBaseSha)
    const headAlreadySeen = driftStats.seenHeadShas.has(drift.remoteHeadSha)
    let diffOscillating = false
    if (!drift.pureBaseOnly) {
      const [localDiff, remoteDiff] = await Promise.all([
        diffDigest(task.worktree_path, task.baseline_commit, localHeadSha),
        diffDigest(task.worktree_path, task.baseline_commit, drift.remoteHeadSha),
      ])
      if (
        remoteDiff.ok &&
        (driftStats.seenDiffDigests.has(remoteDiff.value) ||
          (localDiff.ok && remoteDiff.value === localDiff.value))
      ) {
        diffOscillating = true
      }
    }
    if (baseOscillating || headAlreadySeen || diffOscillating) {
      return runRemoteHeadRejection(input, task, (c) =>
        rejectHeadDriftInTx({
          c,
          task,
          reason: 'HEAD_DRIFT_LIMIT',
          detail: baseOscillating
            ? `PR 基线已回绕或重复同步在同一基线 SHA（${drift.latestSyncedBaseSha}），停止无进展头漂移追随`
            : `远端分支头 ${drift.remoteHeadSha.slice(0, 8)} 未带来新的净改动（已见提交或 diff 回滚震荡），停止无进展追随`,
          localHeadSha,
          observedHeadSha: drift.remoteHeadSha,
          ...(input.prNumber === undefined ? {} : { prNumber: input.prNumber }),
          ...(input.targetId === undefined ? {} : { targetId: input.targetId }),
          trigger: input.trigger,
          now,
        }),
      )
    }
  } else if (driftStats.count >= limit) {
    return runRemoteHeadRejection(input, task, (c) =>
      rejectHeadDriftInTx({
        c,
        task,
        reason: 'HEAD_DRIFT_LIMIT',
        detail: `branches/head 连续变更已达到独立重验上限（${driftStats.count}/${limit}），停止自动追随并转人工处理`,
        localHeadSha,
        observedHeadSha: drift.remoteHeadSha,
        ...(input.prNumber === undefined ? {} : { prNumber: input.prNumber }),
        ...(input.targetId === undefined ? {} : { targetId: input.targetId }),
        trigger: input.trigger,
        now,
      }),
    )
  }

  const applyAndPersist = async (
    client?: PoolClient,
  ): Promise<Result<ReconcileHeadDriftResult>> => {
    const persist = <T>(fn: (c: PoolClient) => Promise<Result<T>>) =>
      client === undefined
        ? runLockedWorkflowAction(task.id, input.skipWorkflowLock === true, fn, {
            enforceIdleWorkflow: input.trigger === 'waiting_human_pr_sync',
          })
        : fn(client)
    const applied = await applyVerifiedHeadDriftToWorktree({
      worktreePath: task.worktree_path,
      headBranch: input.headBranch,
      localHeadSha,
      remoteHeadSha: drift.remoteHeadSha,
      remoteBaseSha: drift.remoteBaseSha,
      topology: drift.topology,
      latestSyncedBaseSha: drift.latestSyncedBaseSha,
    })
    if (!applied.ok) return applied

    const nextRound = driftStats.count + 1
    const backoffSeconds =
      MANAGED_HEAD_DRIFT_BACKOFF_SECONDS[
        Math.min(driftStats.count, MANAGED_HEAD_DRIFT_BACKOFF_SECONDS.length - 1)
      ] ?? 0

    const persistWithRollback = async <T>(
      fn: (c: PoolClient) => Promise<Result<T>>,
      headMoved: boolean,
    ): Promise<Result<T>> => {
      try {
        const res = await persist(fn)
        if (!res.ok && headMoved) {
          await rollbackWorktreeHeadToSha({
            worktreePath: task.worktree_path,
            headBranch: input.headBranch,
            rollbackSha: localHeadSha,
          })
        }
        return res
      } catch (error) {
        if (headMoved) {
          await rollbackWorktreeHeadToSha({
            worktreePath: task.worktree_path,
            headBranch: input.headBranch,
            rollbackSha: localHeadSha,
          })
        }
        throw error
      }
    }

    if (applied.value.status === 'conflict') {
      const conflictOutcome = applied.value
      const digest = await diffDigest(task.worktree_path, task.baseline_commit, localHeadSha)
      if (!digest.ok) return digest
      return persistWithRollback(
        (c) =>
          adoptHeadDriftCommitsInTx({
            c,
            task,
            workflowNode,
            stages,
            previousHeadSha: localHeadSha,
            newHeadSha: localHeadSha,
            newDiffDigest: digest.value,
            pureBaseOnly: false,
            baseBranch: input.baseBranch,
            syncedBaseSha: conflictOutcome.syncedBaseSha,
            ...(input.prNumber === undefined ? {} : { prNumber: input.prNumber }),
            ...(input.targetId === undefined ? {} : { targetId: input.targetId }),
            trigger: input.trigger,
            round: nextRound,
            limit: effectiveLimit,
            backoffSeconds,
            commits: drift.commits,
            conflictFiles: conflictOutcome.conflictFiles,
            now,
          }),
        false,
      )
    }

    const newHeadSha = applied.value.headSha
    const newDigest = await diffDigest(task.worktree_path, task.baseline_commit, newHeadSha)
    if (!newDigest.ok) {
      await rollbackWorktreeHeadToSha({
        worktreePath: task.worktree_path,
        headBranch: input.headBranch,
        rollbackSha: localHeadSha,
      })
      return newDigest
    }

    return persistWithRollback(
      (c) =>
        adoptHeadDriftCommitsInTx({
          c,
          task,
          workflowNode,
          stages,
          previousHeadSha: localHeadSha,
          newHeadSha,
          newDiffDigest: newDigest.value,
          pureBaseOnly: drift.pureBaseOnly,
          baseBranch: input.baseBranch,
          syncedBaseSha:
            applied.value.status === 'applied'
              ? (applied.value.syncedBaseSha ?? drift.remoteBaseSha)
              : applied.value.syncedBaseSha,
          ...(input.prNumber === undefined ? {} : { prNumber: input.prNumber }),
          ...(input.targetId === undefined ? {} : { targetId: input.targetId }),
          trigger: input.trigger,
          round: nextRound,
          limit: effectiveLimit,
          backoffSeconds,
          commits: drift.commits,
          now,
        }),
      newHeadSha !== localHeadSha,
    )
  }
  if (input.archiveObservation === undefined) return applyAndPersist()

  return runRemoteHeadMutation(input, task, async (c) => {
    const currentRepo = await getRepoBinding(task.repo_id, c)
    if (
      currentRepo === null ||
      sha256CanonicalJson(currentRepo) !== sha256CanonicalJson(repoBinding)
    )
      return err(makeError('CONFLICT', '归档换头前当前登记仓库或策略已变化'))
    const currentAuthority = await checkDeliveryAuthorizationForDrift(
      c,
      task,
      currentRepo,
      input.headBranch,
      input.targetId,
      input.now ?? new Date().toISOString(),
    )
    if (!currentAuthority.ok) return err(makeError('PERMISSION_DENIED', currentAuthority.detail))
    if (drift.topology !== 'fast_forward')
      return err(makeError('STALE_EVIDENCE', '归档自动重验只接纳已绑定 PR 的合法快进'))
    return applyAndPersist(c)
  })
}

export async function reconcileLocalStageHeadDrift(
  input: ReconcileLocalHeadDriftInput,
): Promise<Result<ReconcileHeadDriftResult>> {
  const now = input.now ?? new Date().toISOString()
  const explicitLimit = input.headDriftLimit
  const limit = explicitLimit ?? MANAGED_TICKET_HEAD_DRIFT_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 0) {
    return err(makeError('SCHEMA_VIOLATION', 'headDriftLimit 必须是非负整数'))
  }
  const { task, repoBinding, workflowNode, stages, expectedHeadSha, actualHeadSha } = input
  if (repoBinding === null) return err(makeError('NOT_FOUND', '找不到 repo 绑定'))

  const inspected = await inspectLocalBranchDrift({
    worktreePath: task.worktree_path,
    expectedInputSha: expectedHeadSha,
    localHeadSha: actualHeadSha,
    baseBranch: repoBinding.default_branch,
    remoteUrl: repoBinding.remote_url,
    ...(repoBinding.git_remote_timeout_ms === null ||
    repoBinding.git_remote_timeout_ms === undefined
      ? {}
      : { timeoutMs: resolveGitRemoteTimeoutMs(repoBinding.git_remote_timeout_ms) }),
  })
  if (!inspected.ok) return inspected
  if (inspected.value.status === 'up_to_date') {
    return ok({ outcome: 'unchanged', status: task.status })
  }
  if (inspected.value.status === 'non_fast_forward') {
    return runLockedWorkflowAction(task.id, false, (c) =>
      rejectHeadDriftInTx({
        c,
        task,
        reason: 'NON_FAST_FORWARD',
        detail: `工作树 HEAD ${actualHeadSha.slice(0, 7)} 不是阶段绑定提交 ${expectedHeadSha.slice(0, 7)} 的 fast-forward 后代`,
        localHeadSha: actualHeadSha,
        observedHeadSha: actualHeadSha,
        trigger: 'local_stage',
        now,
      }),
    )
  }
  if (inspected.value.status === 'merge_proof_unknown') {
    return err(
      makeError(
        inspected.value.retryable ? 'HARNESS_UNAVAILABLE' : 'CAPABILITY_UNSUPPORTED',
        inspected.value.detail,
      ),
    )
  }
  if (inspected.value.status === 'unsupported_merge') {
    const detail = inspected.value.detail
    return runLockedWorkflowAction(task.id, false, (c) =>
      rejectHeadDriftInTx({
        c,
        task,
        reason: 'UNSUPPORTED_MERGE',
        detail,
        localHeadSha: actualHeadSha,
        observedHeadSha: actualHeadSha,
        trigger: 'local_stage',
        now,
      }),
    )
  }

  const drift = inspected.value
  const scopePaths = workflowNode?.scope_paths ?? repoBinding.default_scope_paths ?? ['.']
  const verifiedCommits = await verifyExternalCommits({
    task,
    repoBinding,
    workflowNode,
    remoteUrl: repoBinding.remote_url,
    scopePaths,
    commits: drift.commits,
    pullRequestStates: input.pullRequestStates,
    now,
  })
  if (!verifiedCommits.ok) {
    if (verifiedCommits.transient) {
      return err(makeError('HARNESS_UNAVAILABLE', verifiedCommits.detail))
    }
    return runLockedWorkflowAction(task.id, false, (c) =>
      rejectHeadDriftInTx({
        c,
        task,
        reason: verifiedCommits.reason,
        detail: verifiedCommits.detail,
        localHeadSha: actualHeadSha,
        observedHeadSha: actualHeadSha,
        trigger: 'local_stage',
        now,
      }),
    )
  }

  const driftStats = await asRole('keel_control', (c) => countHeadDriftAdopted(c, task.id))
  const highAutonomyUnlimited =
    resolveAutonomyRuntimeCapabilities(repoBinding.autonomy_preset).autoReworkAndRootRecovery &&
    explicitLimit === undefined
  const effectiveLimit = highAutonomyUnlimited ? Math.max(limit, driftStats.count + 1) : limit

  const newDigest = await diffDigest(task.worktree_path, task.baseline_commit, actualHeadSha)
  if (!newDigest.ok) return newDigest

  if (highAutonomyUnlimited) {
    const budgetCheck = await asRole('keel_control', (c) =>
      checkHighAutonomyRootBudgetInTx(c, {
        taskId: task.id,
        repoId: task.repo_id,
        now,
        requireActiveDelegation: true,
      }),
    )
    if (!budgetCheck.allowed) {
      return runLockedWorkflowAction(task.id, false, (c) =>
        rejectHeadDriftInTx({
          c,
          task,
          reason:
            budgetCheck.code === 'PERMISSION_DENIED' ? 'AUTHORIZATION_CHANGED' : 'HEAD_DRIFT_LIMIT',
          detail: budgetCheck.detail,
          localHeadSha: actualHeadSha,
          observedHeadSha: actualHeadSha,
          trigger: 'local_stage',
          now,
        }),
      )
    }
    const localDiff = await diffDigest(task.worktree_path, task.baseline_commit, expectedHeadSha)
    const baseOscillating =
      drift.pureBaseOnly &&
      drift.latestSyncedBaseSha !== null &&
      driftStats.seenPureBaseShas.has(drift.latestSyncedBaseSha)
    const headAlreadySeen = driftStats.seenHeadShas.has(actualHeadSha)
    const diffOscillating =
      !drift.pureBaseOnly &&
      (driftStats.seenDiffDigests.has(newDigest.value) ||
        (localDiff.ok && newDigest.value === localDiff.value))
    if (baseOscillating || headAlreadySeen || diffOscillating) {
      return runLockedWorkflowAction(task.id, false, (c) =>
        rejectHeadDriftInTx({
          c,
          task,
          reason: 'HEAD_DRIFT_LIMIT',
          detail: '本地分支头变更未带来新的净改动（已见提交或 diff 回滚震荡），停止无进展追随',
          localHeadSha: actualHeadSha,
          observedHeadSha: actualHeadSha,
          trigger: 'local_stage',
          now,
        }),
      )
    }
  } else if (driftStats.count >= limit) {
    return runLockedWorkflowAction(task.id, false, (c) =>
      rejectHeadDriftInTx({
        c,
        task,
        reason: 'HEAD_DRIFT_LIMIT',
        detail: `branches/head 连续变更已达到独立重验上限（${driftStats.count}/${limit}），停止自动追随并转人工处理`,
        localHeadSha: actualHeadSha,
        observedHeadSha: actualHeadSha,
        trigger: 'local_stage',
        now,
      }),
    )
  }

  const nextRound = driftStats.count + 1
  const backoffSeconds =
    MANAGED_HEAD_DRIFT_BACKOFF_SECONDS[
      Math.min(driftStats.count, MANAGED_HEAD_DRIFT_BACKOFF_SECONDS.length - 1)
    ] ?? 0

  return runLockedWorkflowAction(task.id, false, (c) =>
    adoptHeadDriftCommitsInTx({
      c,
      task,
      workflowNode,
      stages,
      previousHeadSha: expectedHeadSha,
      newHeadSha: actualHeadSha,
      newDiffDigest: newDigest.value,
      pureBaseOnly: drift.pureBaseOnly,
      baseBranch: repoBinding.default_branch,
      syncedBaseSha: drift.latestSyncedBaseSha,
      trigger: 'local_stage',
      round: nextRound,
      limit: effectiveLimit,
      backoffSeconds,
      commits: drift.commits,
      now,
    }),
  )
}
