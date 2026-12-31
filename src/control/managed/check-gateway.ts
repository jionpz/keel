import { isTransientCiObservation } from '../../contracts/ci-gateway.js'
import { err, type KeelError, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ManagedCheckGatewayResult, ManagedTicketTask } from '../../contracts/managed.js'
import type {
  RequiredCheckFailureSummary,
  RequiredCheckGateway,
  RequiredCheckSnapshot,
} from '../../contracts/required-checks.js'
import { asRole } from '../../fact/db.js'
import { computeIntegrationProof } from '../../fact/git-merge-proof.js'
import { gitAuthSecrets, readTokenFromEnv } from '../../fact/github-auth.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { sanitizeCiDiagnosticText } from '../../shared/ci.js'
import { maxActiveCheckWaitMs } from '../../shared/managed-limits.js'
import {
  getManagedActionTask,
  getRepoBinding,
  rebindCheckTargetPermitIfNeededInTx,
} from './action-store.js'
import {
  checkAuthorizationAvailable,
  claimCheckTarget,
  deferCheck,
  finalizeCheckFailed,
  finalizeCheckReady,
  type ManagedCheckClaim,
  type ManagedCheckFailure,
  type ManagedCheckObservationDraft,
  type ManagedCheckTargetRecord,
} from './check-store.js'
import { convergeClosedUnmergedPrTask } from './pr-closed-convergence.js'
import { diffDigest, inspectTicketWorktree } from './ticket-workspace.js'

export interface ManagedCheckGatewayDeps {
  readonly checks: RequiredCheckGateway
  readonly now?: () => string
  readonly pollIntervalMs?: number
  readonly untriggeredTimeoutMs?: number
  readonly behindUntriggeredTimeoutMs?: number
}

export interface RequiredCheckEvaluation {
  readonly status: 'READY' | 'PENDING' | 'FAILED'
  readonly detail: string | null
  readonly allMissing?: boolean
}

const DEFAULT_UNTRIGGERED_CHECK_TIMEOUT_MS = 5 * 60_000
const DEFAULT_BEHIND_UNTRIGGERED_CHECK_TIMEOUT_MS = 15_000

function clock(deps: ManagedCheckGatewayDeps): string {
  return deps.now?.() ?? new Date().toISOString()
}

function pollInterval(deps: ManagedCheckGatewayDeps): number {
  const value = deps.pollIntervalMs ?? 10_000
  if (!Number.isSafeInteger(value) || value <= 0)
    throw makeError('SCHEMA_VIOLATION', 'pollIntervalMs 必须是正整数')
  return value
}

function untriggeredTimeout(deps: ManagedCheckGatewayDeps): number {
  const value = deps.untriggeredTimeoutMs ?? DEFAULT_UNTRIGGERED_CHECK_TIMEOUT_MS
  if (!Number.isSafeInteger(value) || value <= 0)
    throw makeError('SCHEMA_VIOLATION', 'untriggeredTimeoutMs 必须是正整数')
  return value
}

function behindUntriggeredTimeout(deps: ManagedCheckGatewayDeps): number {
  const value = deps.behindUntriggeredTimeoutMs ?? DEFAULT_BEHIND_UNTRIGGERED_CHECK_TIMEOUT_MS
  if (!Number.isSafeInteger(value) || value <= 0)
    throw makeError('SCHEMA_VIOLATION', 'behindUntriggeredTimeoutMs 必须是正整数')
  return value
}

export function isPullRequestConflicting(snapshot: RequiredCheckSnapshot): boolean {
  return snapshot.prMergeableState?.toLowerCase() === 'dirty' || snapshot.prMergeable === false
}

export function evaluateRequiredChecks(
  requiredChecks: readonly string[],
  observations: readonly Pick<ManagedCheckObservationDraft, 'checkName' | 'conclusion'>[],
): RequiredCheckEvaluation {
  if (requiredChecks.length === 0) return { status: 'READY', detail: null, allMissing: false }
  const failures: string[] = []
  const interrupted: string[] = []
  const pending: string[] = []
  const missing: string[] = []
  for (const name of requiredChecks) {
    const matching = observations.filter((observation) => observation.checkName === name)
    if (matching.length === 0) {
      missing.push(name)
      continue
    }
    const nonSuccess = matching.filter((observation) => observation.conclusion !== 'success')
    if (
      nonSuccess.some(
        (observation) =>
          !['pending', 'missing', 'cancelled', 'timed_out'].includes(observation.conclusion),
      )
    ) {
      failures.push(`${name}=${nonSuccess.map((observation) => observation.conclusion).join(',')}`)
    } else if (nonSuccess.some((o) => ['cancelled', 'timed_out'].includes(o.conclusion))) {
      interrupted.push(name)
    } else if (nonSuccess.some((observation) => observation.conclusion === 'pending')) {
      pending.push(name)
    } else if (nonSuccess.some((observation) => observation.conclusion === 'missing')) {
      missing.push(name)
    }
  }
  if (failures.length > 0)
    return {
      status: 'FAILED',
      detail: `required check 未成功：${failures.join('; ')}`,
      allMissing: false,
    }
  if (interrupted.length > 0)
    return {
      status: 'PENDING',
      detail: `必需检查被取消或超时：${interrupted.join(', ')}。在原提交上限时重新观察，不计通过，不要求空提交。`,
      allMissing: false,
    }
  if (missing.length > 0)
    return {
      status: 'PENDING',
      detail: `required check 尚未上报：${missing.join(',')}`,
      allMissing: missing.length === requiredChecks.length && pending.length === 0,
    }
  if (pending.length > 0)
    return {
      status: 'PENDING',
      detail: `required check 仍在运行：${pending.join(',')}`,
      allMissing: false,
    }
  return { status: 'READY', detail: null, allMissing: false }
}

async function revalidateBinding(
  target: ManagedCheckTargetRecord,
  now: string,
): Promise<Result<ManagedCheckTargetRecord>> {
  const task = await getManagedActionTask(target.task_id)
  if (task === null) return err(makeError('NOT_FOUND', '找不到 ticket task'))
  if (task.status !== 'CHECKING' && task.status !== 'PR_OPENED')
    return err(makeError('CONFLICT', `ticket task 当前是 ${task.status}，不在 check 阶段`))
  const repo = await getRepoBinding(target.repo_id)
  if (repo === null) return err(makeError('NOT_FOUND', '找不到 repo 绑定'))
  if (repo.remote_url !== target.remote_url)
    return err(makeError('CONFLICT', 'repo remote 已变化，check 证据失效'))
  if (repo.default_branch !== target.base_branch)
    return err(makeError('CONFLICT', 'repo base branch 已变化，check 证据失效'))
  const authResult = await asRole('keel_control', async (c) => {
    if (await checkAuthorizationAvailable(c, target, task.control_generation, now)) {
      return target
    }
    // 委托策略在同代次轮换（v1 -> v2）时自动尝试重绑现行有效策略（#686-14）
    const rebound = await rebindCheckTargetPermitIfNeededInTx(c, task, target, now)
    if (
      rebound.rebound &&
      (await checkAuthorizationAvailable(c, rebound.target, task.control_generation, now))
    ) {
      return rebound.target
    }
    return null
  })
  if (authResult === null) return err(makeError('PERMISSION_DENIED', '授权策略已撤销、替代或过期'))
  const worktreeCheck = await validateCheckWorktree(task, authResult)
  if (!worktreeCheck.ok) return worktreeCheck
  return ok(authResult)
}

export async function validateCheckWorktree(
  task: ManagedTicketTask,
  target: ManagedCheckTargetRecord,
): Promise<Result<null>> {
  const worktree = await inspectTicketWorktree(task.worktree_path)
  if (!worktree.ok) return worktree
  if (!worktree.value.clean)
    return err(makeError('WORKSPACE_ERROR', 'ticket worktree 不干净，不能确认 check 对应提交'))
  if (worktree.value.head !== target.head_sha)
    return err(
      makeError(
        'CONFLICT',
        `worktree HEAD ${worktree.value.head} 与目标 ${target.head_sha} 不一致`,
      ),
    )
  if (worktree.value.branch !== target.head_branch)
    return err(
      makeError(
        'CONFLICT',
        `worktree 分支 ${worktree.value.branch} 与目标 ${target.head_branch} 不一致`,
      ),
    )
  const diff = await diffDigest(task.worktree_path, task.baseline_commit, worktree.value.head)
  if (!diff.ok) return diff
  if (diff.value !== target.diff_digest)
    return err(makeError('CONFLICT', 'baseline..HEAD diff 摘要已变化'))
  return ok(null)
}

function result(
  claim: ManagedCheckClaim,
  status: ManagedCheckGatewayResult['status'],
  extra: Partial<ManagedCheckGatewayResult> = {},
): ManagedCheckGatewayResult {
  return {
    targetId: claim.target.id,
    taskId: claim.target.task_id,
    status,
    prNumber: claim.target.pr_number,
    headSha: claim.target.head_sha,
    ...extra,
  }
}

export function observationDrafts(
  snapshot: RequiredCheckSnapshot,
  requiredChecks: readonly string[],
  resolvedIntegrationTreeSha?: string | null,
): ManagedCheckObservationDraft[] {
  const drafts: ManagedCheckObservationDraft[] = []
  const baseSha = snapshot.baseSha ?? null
  const integrationTreeSha = resolvedIntegrationTreeSha ?? snapshot.integrationTreeSha ?? null
  for (const name of requiredChecks) {
    const facts = snapshot.checks.filter((fact) => fact.name === name)
    if (facts.length === 0) {
      drafts.push({
        repo: snapshot.repo,
        repoUrl: snapshot.remoteUrl,
        prNumber: snapshot.prNumber,
        prUrl: snapshot.prUrl,
        prState: snapshot.prState,
        headBranch: snapshot.headBranch,
        baseBranch: snapshot.baseBranch,
        headSha: snapshot.headSha,
        ...(baseSha === null ? {} : { baseSha }),
        ...(integrationTreeSha === null ? {} : { integrationTreeSha }),
        checkName: name,
        source: 'none',
        conclusion: 'missing',
        externalId: null,
        detailsUrl: null,
        observedAt: snapshot.observedAt,
      })
      continue
    }
    for (const fact of facts) {
      drafts.push({
        repo: snapshot.repo,
        repoUrl: snapshot.remoteUrl,
        prNumber: snapshot.prNumber,
        prUrl: snapshot.prUrl,
        prState: snapshot.prState,
        headBranch: snapshot.headBranch,
        baseBranch: snapshot.baseBranch,
        headSha: snapshot.headSha,
        ...(baseSha === null ? {} : { baseSha }),
        ...(integrationTreeSha === null ? {} : { integrationTreeSha }),
        checkName: fact.name,
        source: fact.source,
        conclusion: fact.conclusion,
        externalId: fact.externalId,
        detailsUrl: fact.detailsUrl,
        observedAt: snapshot.observedAt,
      })
    }
  }
  return drafts
}

function snapshotMismatch(
  target: ManagedCheckTargetRecord,
  snapshot: RequiredCheckSnapshot,
): KeelError | null {
  if (snapshot.prNumber !== target.pr_number)
    return makeError(
      'PROTOCOL_ERROR',
      `PR 编号 ${snapshot.prNumber} 与目标 ${target.pr_number} 不一致`,
    )
  if (snapshot.repoId !== target.repo_id || snapshot.remoteUrl !== target.remote_url)
    return makeError('PROTOCOL_ERROR', 'PR 证据的 repo 与 action intent 不一致')
  if (snapshot.prUrl !== target.pr_url) return makeError('PROTOCOL_ERROR', 'PR URL 与绑定不一致')
  if (snapshot.headSha !== target.head_sha)
    return makeError('CONFLICT', `PR head ${snapshot.headSha} 与目标 SHA ${target.head_sha} 不一致`)
  if (snapshot.headBranch !== target.head_branch)
    return makeError(
      'CONFLICT',
      `PR head branch ${snapshot.headBranch} 与 ${target.head_branch} 不一致`,
    )
  if (snapshot.baseBranch !== target.base_branch)
    return makeError(
      'CONFLICT',
      `PR base branch ${snapshot.baseBranch} 与 ${target.base_branch} 不一致`,
    )
  if (snapshot.prState === 'closed') {
    if (snapshot.prMerged === true)
      return makeError(
        'STALE_EVIDENCE',
        `PR_MERGED_EVIDENCE_MISSING: PR #${target.pr_number} 已合并，缺少已接纳的检查证据`,
      )
    if (snapshot.prMerged === false)
      return makeError(
        'STALE_EVIDENCE',
        `PR_CLOSED_UNMERGED: PR #${target.pr_number} 已关闭且未合并`,
      )
    return makeError('CONFLICT', `PR #${target.pr_number} 已关闭，合并事实未确认`)
  }
  if (snapshot.prMerged === true)
    return makeError('PROTOCOL_ERROR', 'PR 观测的开放状态与合并事实冲突')
  return null
}

export function failedCheckSummaries(
  snapshot: RequiredCheckSnapshot,
  requiredChecks: readonly string[],
): readonly RequiredCheckFailureSummary[] {
  const required = new Set(requiredChecks)
  const secrets = gitAuthSecrets(readTokenFromEnv())
  const summaries: RequiredCheckFailureSummary[] = []
  for (const fact of snapshot.checks) {
    if (!required.has(fact.name)) continue
    if (['success', 'pending', 'missing'].includes(fact.conclusion)) continue
    const title =
      fact.failureTitle === undefined
        ? ''
        : sanitizeCiDiagnosticText(fact.failureTitle, secrets, 300)
    const summary =
      fact.failureSummary === undefined
        ? ''
        : sanitizeCiDiagnosticText(fact.failureSummary, secrets, 600)
    const excerpt =
      fact.failureExcerpt === undefined
        ? ''
        : sanitizeCiDiagnosticText(fact.failureExcerpt, secrets, 2000)
    const failedSteps =
      fact.failedSteps === undefined
        ? []
        : fact.failedSteps
            .map((step) => sanitizeCiDiagnosticText(step, secrets, 160))
            .filter((step) => step !== '')
    summaries.push({
      name: fact.name,
      source: fact.source,
      conclusion: fact.conclusion,
      detailsUrl: fact.detailsUrl,
      ...(title === '' ? {} : { title }),
      ...(summary === '' ? {} : { summary }),
      ...(excerpt === '' ? {} : { excerpt }),
      ...(failedSteps.length === 0 ? {} : { failedSteps: failedSteps.slice(0, 10) }),
      ...(typeof fact.workflowRunId === 'number' ? { workflowRunId: fact.workflowRunId } : {}),
      ...(typeof fact.workflowRunAttempt === 'number'
        ? { workflowRunAttempt: fact.workflowRunAttempt }
        : {}),
    })
  }
  return summaries.slice(0, 16)
}

export function buildCheckGateHandoff(
  context: {
    readonly completionTarget: ManagedTicketTask['completion_target']
    readonly target: Pick<
      ManagedCheckTargetRecord,
      'id' | 'action_intent_id' | 'permit_id' | 'required_checks'
    >
  },
  snapshot: RequiredCheckSnapshot,
  drafts: readonly ManagedCheckObservationDraft[],
  outcome: 'READY' | 'FAILED' | 'PENDING',
  evidenceDigest: string,
  error: string | null,
  failedChecks: readonly RequiredCheckFailureSummary[] = [],
  resolvedIntegrationTreeSha?: string | null,
): Record<string, unknown> {
  const integrationTreeSha = resolvedIntegrationTreeSha ?? snapshot.integrationTreeSha ?? null
  return {
    completion_target: context.completionTarget,
    check_gate: {
      target_id: context.target.id,
      action_intent_id: context.target.action_intent_id,
      permit_id: context.target.permit_id,
      status: outcome,
      repo: snapshot.repo,
      remote_url: snapshot.remoteUrl,
      pr_number: snapshot.prNumber,
      pr_url: snapshot.prUrl,
      pr_state: snapshot.prState,
      ...(snapshot.prMergeable === undefined ? {} : { pr_mergeable: snapshot.prMergeable }),
      ...(snapshot.prMergeableState === undefined
        ? {}
        : { pr_mergeable_state: snapshot.prMergeableState }),
      head_branch: snapshot.headBranch,
      base_branch: snapshot.baseBranch,
      head_sha: snapshot.headSha,
      ...(snapshot.baseSha === undefined || snapshot.baseSha === null
        ? {}
        : { base_sha: snapshot.baseSha }),
      ...(integrationTreeSha === null ? {} : { integration_tree_sha: integrationTreeSha }),
      required_checks: [...context.target.required_checks],
      required_checks_contract_status:
        context.target.required_checks.length === 0 ? 'explicitly_empty_contract' : 'configured',
      required_checks_risk_level:
        context.target.required_checks.length === 0 ? 'unverified_remote_ci' : 'enforced',
      observed_at: snapshot.observedAt,
      evidence_digest: evidenceDigest,
      checks: drafts.map((draft) => ({
        name: draft.checkName,
        source: draft.source,
        conclusion: draft.conclusion,
        external_id: draft.externalId,
        observed_at: draft.observedAt,
      })),
      ...(failedChecks.length === 0 ? {} : { failed_checks: failedChecks }),
      error,
    },
  }
}

function checkHandoff(
  claim: ManagedCheckClaim,
  snapshot: RequiredCheckSnapshot,
  drafts: readonly ManagedCheckObservationDraft[],
  outcome: 'READY' | 'FAILED' | 'PENDING',
  evidenceDigest: string,
  error: string | null,
  failedChecks: readonly RequiredCheckFailureSummary[] = [],
  resolvedIntegrationTreeSha?: string | null,
): unknown {
  return buildCheckGateHandoff(
    { completionTarget: claim.task.completion_target, target: claim.target },
    snapshot,
    drafts,
    outcome,
    evidenceDigest,
    error,
    failedChecks,
    resolvedIntegrationTreeSha,
  )
}

export function evidenceDigest(
  target: ManagedCheckTargetRecord,
  snapshot: RequiredCheckSnapshot,
  drafts: readonly ManagedCheckObservationDraft[],
): string {
  return sha256CanonicalJson({
    target_id: target.id,
    action_intent_id: target.action_intent_id,
    permit_id: target.permit_id,
    project_id: target.project_id,
    repo_id: target.repo_id,
    repo: snapshot.repo,
    remote_url: snapshot.remoteUrl,
    pr_number: snapshot.prNumber,
    pr_url: snapshot.prUrl,
    pr_state: snapshot.prState,
    head_branch: snapshot.headBranch,
    base_branch: snapshot.baseBranch,
    head_sha: snapshot.headSha,
    required_checks: [...target.required_checks].sort(),
    observed_at: snapshot.observedAt,
    checks: drafts
      .map((draft) => ({
        name: draft.checkName,
        source: draft.source,
        conclusion: draft.conclusion,
        external_id: draft.externalId,
        observed_at: draft.observedAt,
      }))
      .sort((left, right) =>
        `${left.name}:${left.source}`.localeCompare(`${right.name}:${right.source}`),
      ),
  })
}

function extractDriftedHeadSha(
  targetHeadSha: string,
  snapshot: Result<RequiredCheckSnapshot>,
  observationError: KeelError,
): string | null {
  if (snapshot.ok) {
    return snapshot.value.headSha !== targetHeadSha ? snapshot.value.headSha : null
  }
  if (observationError.kind !== 'CONFLICT') return null
  const match = /head SHA ([a-f0-9]{40}) 与目标 SHA ([a-f0-9]{40}) 不一致/.exec(
    observationError.detail,
  )
  if (match === null) return null
  return match[1] ?? null
}

async function failClaim(
  claim: ManagedCheckClaim,
  error: string,
  observations: readonly ManagedCheckObservationDraft[],
  now: string,
  options: {
    readonly failureKind?: ManagedCheckFailure
    readonly observedHeadSha?: string | null
  } = {},
): Promise<Result<ManagedCheckGatewayResult>> {
  const failureKind =
    options.failureKind ?? (error.startsWith('CHECK_TIMEOUT:') ? 'CHECK_TIMEOUT' : 'BLOCKED')
  const handoff = {
    completion_target: claim.task.completion_target,
    check_gate: {
      target_id: claim.target.id,
      action_intent_id: claim.target.action_intent_id,
      permit_id: claim.target.permit_id,
      status: 'FAILED',
      repo: claim.target.remote_url,
      remote_url: claim.target.remote_url,
      pr_number: claim.target.pr_number,
      pr_url: claim.target.pr_url,
      head_sha: claim.target.head_sha,
      ...(options.observedHeadSha ? { observed_head_sha: options.observedHeadSha } : {}),
      required_checks: [...claim.target.required_checks],
      required_checks_contract_status:
        claim.target.required_checks.length === 0 ? 'explicitly_empty_contract' : 'configured',
      required_checks_risk_level:
        claim.target.required_checks.length === 0 ? 'unverified_remote_ci' : 'enforced',
      observed_at: observations[0]?.observedAt ?? null,
      checks: observations.map((observation) => ({
        name: observation.checkName,
        source: observation.source,
        conclusion: observation.conclusion,
        external_id: observation.externalId,
        observed_at: observation.observedAt,
      })),
      error,
    },
  }
  const failed = await finalizeCheckFailed(claim, observations, error, handoff, now, failureKind)
  if (!failed.ok) return failed
  return ok(result(claim, 'FAILED', { error }))
}

export async function runCheckGatewayOnce(
  deps: ManagedCheckGatewayDeps,
): Promise<Result<ManagedCheckGatewayResult | null>> {
  const now = clock(deps)
  const initialClaim = await claimCheckTarget(now)
  if (initialClaim === null) return ok(null)
  let claim: ManagedCheckClaim = initialClaim

  const deadline = Date.parse(
    claim.target.reobserve_deadline_at ??
      claim.target.active_deadline_at ??
      claim.target.deadline_at,
  )
  const createdAtMs = Date.parse(claim.target.created_at)
  const baseWindowMs = Math.max(Date.parse(claim.target.deadline_at) - createdAtMs, 60_000)
  const maxActiveMs = maxActiveCheckWaitMs(baseWindowMs)
  const canExtendActive =
    claim.target.reobserve_deadline_at === null &&
    Number.isFinite(createdAtMs) &&
    Date.parse(now) - createdAtMs < maxActiveMs
  const passedDeadlineOnEntry = Date.parse(now) >= deadline
  if (passedDeadlineOnEntry && !canExtendActive)
    return failClaim(
      claim,
      `CHECK_TIMEOUT: 在截止时间前未取得全部 required check 成功证据${claim.target.last_error === null ? '' : `（${claim.target.last_error}）`}`,
      [],
      now,
    )

  const before = await revalidateBinding(claim.target, now)
  if (!before.ok) return failClaim(claim, before.error.detail, [], now)
  if (before.value !== claim.target) {
    claim = { ...claim, target: before.value }
  }

  const totalWindowMs = Date.parse(claim.target.deadline_at) - Date.parse(claim.target.created_at)
  const windowStartMs =
    claim.target.reobserve_deadline_at === null
      ? Date.parse(claim.target.created_at)
      : Date.parse(claim.target.reobserve_deadline_at) - totalWindowMs
  const standardUntriggeredLimit = untriggeredTimeout(deps)
  const elapsedBeforeObservation = Date.parse(now) - windowStartMs
  const recheckingMissingChecks =
    (claim.target.attempts >= 2 &&
      standardUntriggeredLimit < totalWindowMs &&
      elapsedBeforeObservation >= standardUntriggeredLimit) ||
    passedDeadlineOnEntry
  const snapshot = await deps.checks.observeRequiredChecks({
    repoId: claim.target.repo_id,
    ...(recheckingMissingChecks ? { observeUnstartedWorkflow: true } : {}),
    remoteUrl: claim.target.remote_url,
    prNumber: claim.target.pr_number,
    expectedHeadSha: claim.target.head_sha,
    requiredChecks: claim.target.required_checks,
    observedAt: now,
  })
  const checkedAt = clock(deps)
  const observedClaim = claim
  const deferObservation = async (
    detail: string,
    notBeforeMs: number | undefined,
  ): Promise<Result<ManagedCheckGatewayResult>> => {
    const nowMs = Date.parse(checkedAt)
    const maxAbsoluteMs = createdAtMs + maxActiveMs
    const canExtendOnTransient =
      canExtendActive && Number.isFinite(maxAbsoluteMs) && nowMs < maxAbsoluteMs
    if (nowMs >= deadline && !canExtendOnTransient)
      return failClaim(observedClaim, `CHECK_TIMEOUT: ${detail}`, [], checkedAt)
    const delay =
      pollInterval(deps) * 2 ** Math.min(3, Math.max(observedClaim.target.attempts - 1, 0))
    const hint = notBeforeMs ?? nowMs
    const usableHint = Number.isSafeInteger(hint) && Number.isFinite(new Date(hint).getTime())
    const extendedDeadlineMs = canExtendOnTransient
      ? Math.min(Math.max(deadline, nowMs + Math.max(delay, 60_000)), maxAbsoluteMs)
      : deadline
    const next = new Date(
      Math.min(Math.max(nowMs + delay, usableHint ? hint : nowMs), extendedDeadlineMs),
    ).toISOString()
    const nextActiveDeadlineAt =
      nowMs >= deadline && canExtendOnTransient
        ? new Date(extendedDeadlineMs).toISOString()
        : undefined
    const deferred = await deferCheck(
      observedClaim,
      [],
      next,
      detail,
      checkedAt,
      ...(nextActiveDeadlineAt === undefined ? [] : [nextActiveDeadlineAt]),
    )
    return deferred.ok ? ok(result(observedClaim, 'CHECKING', { error: detail })) : deferred
  }
  const observationError = snapshot.ok
    ? snapshotMismatch(claim.target, snapshot.value)
    : snapshot.error
  if (observationError !== null) {
    const detail = `${observationError.kind}: ${observationError.detail}`
    const closedIdentityMatched =
      snapshot.ok &&
      snapshot.value.prState === 'closed' &&
      snapshot.value.prMerged === false &&
      snapshot.value.prNumber === claim.target.pr_number &&
      snapshot.value.repoId === claim.target.repo_id &&
      snapshot.value.remoteUrl === claim.target.remote_url &&
      snapshot.value.prUrl === claim.target.pr_url &&
      snapshot.value.headBranch === claim.target.head_branch &&
      snapshot.value.baseBranch === claim.target.base_branch
    if (closedIdentityMatched) {
      const closedDetail = `PR_CLOSED_UNMERGED: PR #${claim.target.pr_number} 已关闭且未合并`
      const failed = await failClaim(claim, closedDetail, [], checkedAt)
      if (!failed.ok) return failed
      await convergeClosedUnmergedPrTask({
        taskId: claim.task.id,
        prNumber: claim.target.pr_number,
        prUrl: claim.target.pr_url,
        detail: closedDetail,
        source: 'check_gateway',
        now: checkedAt,
      })
      return failed
    }
    const driftedHeadSha = extractDriftedHeadSha(claim.target.head_sha, snapshot, observationError)
    if (driftedHeadSha !== null && claim.target.attempts >= 2) {
      return failClaim(claim, detail, [], checkedAt, {
        failureKind: 'PR_HEAD_DRIFT',
        observedHeadSha: driftedHeadSha,
      })
    }
    return isTransientCiObservation(observationError)
      ? deferObservation(detail, observationError.rateLimit?.notBeforeMs)
      : failClaim(claim, detail, [], checkedAt)
  }
  if (!snapshot.ok) return snapshot

  if (Date.parse(checkedAt) >= deadline && !canExtendActive)
    return failClaim(claim, 'CHECK_TIMEOUT: 取得检查证据时已超过观测截止时间', [], checkedAt)
  let drafts = observationDrafts(snapshot.value, claim.target.required_checks)
  const afterBinding = await revalidateBinding(claim.target, checkedAt)
  if (!afterBinding.ok) return failClaim(claim, afterBinding.error.detail, drafts, checkedAt)
  if (afterBinding.value !== claim.target) {
    const requiredChanged =
      JSON.stringify(afterBinding.value.required_checks) !==
      JSON.stringify(claim.target.required_checks)
    claim = { ...claim, target: afterBinding.value }
    if (requiredChanged) {
      drafts = observationDrafts(snapshot.value, claim.target.required_checks)
    }
  }

  const evaluation = evaluateRequiredChecks(claim.target.required_checks, drafts)
  const digest = evidenceDigest(claim.target, snapshot.value, drafts)
  if (isPullRequestConflicting(snapshot.value)) {
    const detail = `PR_CONFLICT: PR #${claim.target.pr_number}（${claim.target.pr_url}，head=${claim.target.head_sha.slice(0, 7)}）与基线 ${claim.target.base_branch} 存在合并冲突（mergeable_state=${snapshot.value.prMergeableState ?? 'dirty'}），当前无法合并`
    const handoff = checkHandoff(claim, snapshot.value, drafts, 'FAILED', digest, detail)
    const failed = await finalizeCheckFailed(
      claim,
      drafts,
      detail,
      handoff,
      checkedAt,
      'PR_CONFLICT',
    )
    if (!failed.ok) return failed
    return ok(result(claim, 'FAILED', { error: detail }))
  }
  if (evaluation.status === 'FAILED') {
    const detail = evaluation.detail ?? 'required check 失败'
    const failedChecks = failedCheckSummaries(snapshot.value, claim.target.required_checks)
    const handoff = checkHandoff(
      claim,
      snapshot.value,
      drafts,
      'FAILED',
      digest,
      detail,
      failedChecks,
    )
    const failed = await finalizeCheckFailed(claim, drafts, detail, handoff, checkedAt, 'CHECK_RED')
    if (!failed.ok) return failed
    return ok(result(claim, 'FAILED', { error: detail }))
  }
  if (evaluation.status === 'PENDING') {
    const isBehindBase = snapshot.value.prMergeableState?.toLowerCase() === 'behind'
    const waitingForWorkflow = !isBehindBase && snapshot.value.activePullRequestWorkflow === true
    const untriggeredLimit = isBehindBase
      ? Math.min(standardUntriggeredLimit, behindUntriggeredTimeout(deps))
      : standardUntriggeredLimit
    if (
      evaluation.allMissing === true &&
      !waitingForWorkflow &&
      snapshot.value.prMergeableState?.toLowerCase() !== 'unknown' &&
      claim.target.attempts >= 2 &&
      untriggeredLimit < totalWindowMs &&
      elapsedBeforeObservation >= untriggeredLimit
    ) {
      const waitWindowLabel =
        untriggeredLimit < 60_000
          ? `${Math.max(1, Math.round(untriggeredLimit / 1000))} 秒`
          : `${Math.round(untriggeredLimit / 60_000) || 1} 分钟`
      const detail = `CHECK_NOT_TRIGGERED: PR #${claim.target.pr_number}（${claim.target.pr_url}，head=${claim.target.head_sha.slice(0, 7)}，mergeable_state=${snapshot.value.prMergeableState ?? 'unknown'}）在 ${waitWindowLabel}内未观察到任何必需检查运行记录（${claim.target.required_checks.join(',')}）；未确认原因`
      const handoff = checkHandoff(claim, snapshot.value, drafts, 'FAILED', digest, detail)
      const failed = await finalizeCheckFailed(
        claim,
        drafts,
        detail,
        handoff,
        checkedAt,
        'CHECK_NOT_TRIGGERED',
      )
      if (!failed.ok) return failed
      return ok(result(claim, 'FAILED', { error: detail }))
    }
    // 若已到达当前 deadline 但尚有活跃检查在 queued/in_progress（或在途 workflow 活动）且未达总活跃上限，
    // 自动延长 active_deadline_at 而不误判 CHECK_TIMEOUT 或消耗一次性 reobserve 额度
    const hasActiveCheckRun = drafts.some(
      (d) =>
        d.conclusion === 'pending' ||
        d.conclusion === 'queued' ||
        d.conclusion === 'in_progress' ||
        d.conclusion === 'waiting',
    )
    const isActivelyQueuedOrRunning = hasActiveCheckRun || waitingForWorkflow
    if (Date.parse(checkedAt) >= deadline) {
      if (
        canExtendActive &&
        isActivelyQueuedOrRunning &&
        Date.parse(checkedAt) - createdAtMs < maxActiveMs
      ) {
        const extendedDeadlineMs = Math.min(
          Math.max(deadline, Date.parse(checkedAt)) + baseWindowMs,
          createdAtMs + maxActiveMs,
        )
        const extendedDeadlineIso = new Date(extendedDeadlineMs).toISOString()
        const next = new Date(
          Math.min(Date.parse(checkedAt) + pollInterval(deps), extendedDeadlineMs),
        ).toISOString()
        const detail =
          evaluation.detail ??
          `必需检查仍在排队或运行中，已自动延长活跃观测上限至 ${extendedDeadlineIso}`
        const deferred = await deferCheck(
          claim,
          drafts,
          next,
          detail,
          checkedAt,
          extendedDeadlineIso,
        )
        if (!deferred.ok) return deferred
        return ok(result(claim, 'CHECKING', { error: detail }))
      }
      return failClaim(
        claim,
        `CHECK_TIMEOUT: 在截止时间前未取得全部 required check 成功证据${evaluation.detail === null ? '' : `（${evaluation.detail}）`}`,
        drafts,
        checkedAt,
      )
    }
    const next = new Date(
      Math.min(Date.parse(checkedAt) + pollInterval(deps), deadline),
    ).toISOString()
    const detail =
      waitingForWorkflow && evaluation.allMissing === true
        ? `当前提交的 GitHub Actions 在运行或排队，仍等待必需检查：${claim.target.required_checks.join(', ')}`
        : evaluation.detail
    const deferred = await deferCheck(claim, drafts, next, detail, checkedAt)
    if (!deferred.ok) return deferred
    return ok(result(claim, 'CHECKING', detail === null ? {} : { error: detail }))
  }

  let resolvedIntegrationTreeSha: string | null = snapshot.value.integrationTreeSha ?? null
  if (
    evaluation.status === 'READY' &&
    !isPullRequestConflicting(snapshot.value) &&
    resolvedIntegrationTreeSha === null &&
    typeof snapshot.value.baseSha === 'string' &&
    /^[a-f0-9]{40}$/.test(snapshot.value.baseSha)
  ) {
    const proof = await computeIntegrationProof({
      worktreePath: claim.task.worktree_path,
      baseSha: snapshot.value.baseSha,
      headSha: snapshot.value.headSha,
    })
    if (proof.status === 'CLEAN') {
      resolvedIntegrationTreeSha = proof.integrationTreeSha
    } else if (proof.status === 'CONFLICT') {
      const conflictDetail = `PR_CONFLICT: PR #${claim.target.pr_number}（${claim.target.pr_url}，head=${claim.target.head_sha.slice(0, 7)}）与基线 ${snapshot.value.baseSha.slice(0, 7)} 存在纯机械合并冲突（${proof.conflictFiles.join(', ') || proof.detail}）`
      const conflictHandoff = checkHandoff(
        claim,
        snapshot.value,
        drafts,
        'FAILED',
        digest,
        conflictDetail,
      )
      const failed = await finalizeCheckFailed(
        claim,
        drafts,
        conflictDetail,
        conflictHandoff,
        checkedAt,
        'PR_CONFLICT',
      )
      if (!failed.ok) return failed
      return ok(result(claim, 'FAILED', { error: conflictDetail }))
    }
  }

  const readyDrafts =
    resolvedIntegrationTreeSha !== null && snapshot.value.integrationTreeSha === undefined
      ? observationDrafts(snapshot.value, claim.target.required_checks, resolvedIntegrationTreeSha)
      : drafts
  const handoff = checkHandoff(
    claim,
    snapshot.value,
    readyDrafts,
    'READY',
    digest,
    null,
    [],
    resolvedIntegrationTreeSha,
  )
  let resolvedDigest = digest
  const ready = await finalizeCheckReady(claim, readyDrafts, digest, handoff, {
    checkedAt,
    now: () => clock(deps),
    baseSha: snapshot.value.baseSha ?? null,
    integrationTreeSha: resolvedIntegrationTreeSha,
    rebindIfNeeded: async (c, target, now) => {
      const rebound = await rebindCheckTargetPermitIfNeededInTx(c, claim.task, target, now)
      return rebound.rebound ? rebound.target : null
    },
    resolveReadyPayload: (effectiveTarget) => {
      const effectiveClaim: ManagedCheckClaim = { ...claim, target: effectiveTarget }
      const effectiveDigest = evidenceDigest(effectiveTarget, snapshot.value, readyDrafts)
      resolvedDigest = effectiveDigest
      return {
        evidenceDigest: effectiveDigest,
        handoff: checkHandoff(
          effectiveClaim,
          snapshot.value,
          readyDrafts,
          'READY',
          effectiveDigest,
          null,
          [],
          resolvedIntegrationTreeSha,
        ),
      }
    },
  })
  if (!ready.ok) return ready
  return ok(result(claim, 'READY', { evidenceDigest: resolvedDigest }))
}
