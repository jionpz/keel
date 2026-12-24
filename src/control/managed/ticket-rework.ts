import type { PoolClient } from 'pg'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type {
  ManagedTicketStageName,
  ManagedTicketStageRecord,
  ManagedTicketTask,
} from '../../contracts/managed.js'
import type { RequiredCheckFailureSummary } from '../../contracts/required-checks.js'
import { asRole } from '../../fact/db.js'
import { computeEffectiveBranchDelta } from '../../fact/git-branch-delta.js'
import { canonicalJson, sha256CanonicalJson } from '../../shared/canonical-json.js'
import { parseAuthorIdentity, validateManagedCommitList } from '../../shared/commit-policy.js'
import { effectiveProtectedPaths, matchesProtectedPath } from '../../shared/redline-policy.js'
import type { RecoveryAttempt, RecoveryBinding, RecoveryFailure } from '../recovery-policy.js'
import { selectRecovery } from '../recovery-policy.js'
import { getRepoBinding, type RepoActionBinding } from './action-store.js'
import { tryAutoNormalizeBranchCommitsMetadata } from './commit-metadata-repair.js'
import { optionContinues, recheckTicketDecisionAuthority } from './decision-core.js'
import { computeTaskEffectiveBranchDelta } from './effective-branch-diff.js'
import { findGitIgnoredPaths } from './requirement-obligations.js'
import {
  failedChecks,
  formatScopeViolationDetail,
  isolationViolations,
  isVerifyEnvMissingToolsFailure,
  lastDecisionFromHandoff,
  VERIFY_REWORK_ACTION,
  VERIFY_REWORK_DECISION,
} from './ticket-gates.js'
import {
  evaluateAutoScopeExpansionAuthorizationInTx,
  scopeAllows,
  type WorkflowNodeReference,
} from './ticket-scope.js'
import {
  assertManagedTicketStatusTransition,
  eventPayload,
  type ManagedTicketClaim,
  objectRecord,
  ticketEvent,
  withManagedTicketClaim,
} from './ticket-store.js'
import {
  type ActiveWriterProcessInfo,
  addedFilesBetween,
  type CommitProvenanceRecord,
  confirmWriterProcessExited,
  diffDigest,
  getCommitTreeSha,
  inspectChangedPathsSecurity,
  isAncestor,
  listCommitsWithProvenance,
  pinExecuteCheckpointRef,
  readWorktreeConfiguredAuthor,
  type TicketWorktreeState,
  workingTreeChangedFiles,
} from './ticket-workspace.js'
import { invalidateNodeEvidence } from './workflow-store.js'

export const MANAGED_TICKET_REWORK_LIMIT = 3
export const MAX_PROTOCOL_CHECKPOINT_RECOVERIES = 3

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

export interface ExecuteWorktreeCheckpointCommitProvenance {
  readonly sha: string
  readonly author_name: string
  readonly author_email: string
  readonly committer_name: string
  readonly committer_email: string
  readonly authored_at: string
  readonly committed_at: string
}

export interface ExecuteWorktreeCheckpoint {
  readonly task_id: string
  readonly stage_id: string
  readonly attempt: number
  readonly lease_token: string | null
  readonly control_generation: number
  readonly package_digest: string
  readonly baseline_commit: string
  readonly expected_input: string
  readonly branch: string
  readonly head_commit: string
  readonly tree_sha: string | null
  readonly diff_digest: string | null
  readonly changed_files: readonly string[]
  readonly scope_ok: boolean
  readonly clean: boolean
  readonly commit_count: number
  readonly commit_provenance: readonly ExecuteWorktreeCheckpointCommitProvenance[]
  readonly writer: ActiveWriterProcessInfo | null
  readonly writer_exited_confirmed: boolean
  readonly provenance: 'runtime_observed_checkpoint' | 'crash_reconciled_checkpoint'
  readonly pin_ref: string | null
  readonly error_kind: string
  readonly receipt_issue: string
  readonly observed_at: string
  readonly checkpoint_digest: string
}

export interface ProtocolRecoveryBudgetState {
  readonly count: number
  readonly limit: number
  readonly last_checkpoint_digest: string | null
  readonly last_head_commit: string | null
  readonly last_recovered_at: string | null
}

export function readProtocolRecoveryBudget(handoff: unknown): ProtocolRecoveryBudgetState {
  const rec = objectRecord(objectRecord(handoff)?.protocol_recovery)
  const rawCount =
    typeof rec?.count === 'number' && Number.isFinite(rec.count)
      ? Math.max(0, Math.trunc(rec.count))
      : 0
  const rawLimit =
    typeof rec?.limit === 'number' && Number.isFinite(rec.limit) && rec.limit > 0
      ? Math.trunc(rec.limit)
      : MAX_PROTOCOL_CHECKPOINT_RECOVERIES
  return {
    count: rawCount,
    limit: rawLimit,
    last_checkpoint_digest:
      typeof rec?.last_checkpoint_digest === 'string' ? rec.last_checkpoint_digest : null,
    last_head_commit: typeof rec?.last_head_commit === 'string' ? rec.last_head_commit : null,
    last_recovered_at: typeof rec?.last_recovered_at === 'string' ? rec.last_recovered_at : null,
  }
}

export function computeExecuteCheckpointDigest(
  cp: Omit<ExecuteWorktreeCheckpoint, 'checkpoint_digest'>,
): string {
  return sha256CanonicalJson(cp)
}

export function parseExecuteWorktreeCheckpoint(value: unknown): ExecuteWorktreeCheckpoint | null {
  const rec = objectRecord(value)
  if (
    rec === null ||
    typeof rec.task_id !== 'string' ||
    typeof rec.stage_id !== 'string' ||
    typeof rec.attempt !== 'number' ||
    typeof rec.expected_input !== 'string' ||
    typeof rec.head_commit !== 'string' ||
    typeof rec.checkpoint_digest !== 'string'
  ) {
    return null
  }
  return rec as unknown as ExecuteWorktreeCheckpoint
}

export function extractExecuteCheckpoint(
  task: ManagedTicketTask,
  previous: readonly ManagedTicketStageRecord[],
): ExecuteWorktreeCheckpoint | null {
  const fromHandoff = parseExecuteWorktreeCheckpoint(objectRecord(task.handoff)?.execute_checkpoint)
  if (fromHandoff !== null) return fromHandoff
  for (let i = previous.length - 1; i >= 0; i -= 1) {
    const stage = previous[i]
    if (stage?.stage !== 'execute') continue
    const fromStage = parseExecuteWorktreeCheckpoint(
      objectRecord(stage.evidence)?.execute_checkpoint,
    )
    if (fromStage !== null) return fromStage
  }
  return null
}

export async function buildExecuteWorktreeCheckpoint(input: {
  readonly task: ManagedTicketTask
  readonly stageId: string
  readonly attempt: number
  readonly leaseToken: string | null
  readonly expectedInput: string
  readonly worktree: TicketWorktreeState
  readonly workflowNode: WorkflowNodeReference | null
  readonly errorKind: string
  readonly receiptIssue: string
  readonly provenance: 'runtime_observed_checkpoint' | 'crash_reconciled_checkpoint'
  readonly writer: ActiveWriterProcessInfo | null
  readonly writerExitedConfirmed: boolean
  readonly observedAt?: string
}): Promise<ExecuteWorktreeCheckpoint> {
  const observedAt = input.observedAt ?? new Date().toISOString()
  const hasDescendant =
    input.worktree.head !== input.expectedInput &&
    (await isAncestor(input.worktree.path, input.expectedInput, input.worktree.head))
  const hasCommitAheadOfBaseline =
    input.worktree.head !== input.task.baseline_commit &&
    (await isAncestor(input.worktree.path, input.task.baseline_commit, input.worktree.head))
  const hasCommitWork = hasDescendant || hasCommitAheadOfBaseline
  const changed =
    input.worktree.head !== input.expectedInput &&
    (await isAncestor(input.worktree.path, input.expectedInput, input.worktree.head))
      ? await (async () => {
          const committed = await computeEffectiveBranchDelta(
            input.worktree.path,
            input.expectedInput,
            input.worktree.head,
          )
          if (!committed.ok) return committed
          const wip = await workingTreeChangedFiles(input.worktree.path, input.worktree.head)
          if (!wip.ok) return wip
          return ok([...new Set([...committed.value.changedFiles, ...wip.value])].sort())
        })()
      : await workingTreeChangedFiles(input.worktree.path, input.expectedInput)
  const changedFilesList = changed.ok ? changed.value : []
  const treeSha = hasCommitWork
    ? await getCommitTreeSha(input.worktree.path, input.worktree.head)
    : null
  const diffRes = hasCommitWork
    ? await diffDigest(input.worktree.path, input.task.baseline_commit, input.worktree.head)
    : null
  const commitProvRes = hasDescendant
    ? await listCommitsWithProvenance(input.worktree.path, input.expectedInput, input.worktree.head)
    : null
  const commitProvenance: ExecuteWorktreeCheckpointCommitProvenance[] = commitProvRes?.ok
    ? commitProvRes.value.map((c) => ({
        sha: c.sha,
        author_name: c.authorName,
        author_email: c.authorEmail,
        committer_name: c.committerName,
        committer_email: c.committerEmail,
        authored_at: c.authoredAt,
        committed_at: c.committedAt,
      }))
    : []

  const allBaselineChanged = hasDescendant
    ? await computeTaskEffectiveBranchDelta(input.worktree.path, input.task, input.worktree.head)
    : changed
  const scopePaths = input.workflowNode?.scope_paths ?? null
  const scopeOk =
    scopePaths === null ||
    (allBaselineChanged.ok &&
      ('changedFiles' in allBaselineChanged.value
        ? allBaselineChanged.value.changedFiles
        : allBaselineChanged.value
      ).every((file: string) => scopePaths.some((scope) => scopeAllows(scope, file))))

  let pinRef: string | null = null
  if (hasDescendant && changedFilesList.length > 0 && input.writerExitedConfirmed) {
    const pinned = await pinExecuteCheckpointRef(
      input.worktree.path,
      input.task.id,
      input.attempt,
      input.worktree.head,
    )
    if (pinned.ok) pinRef = pinned.value
  }

  const core: Omit<ExecuteWorktreeCheckpoint, 'checkpoint_digest'> = {
    task_id: input.task.id,
    stage_id: input.stageId,
    attempt: input.attempt,
    lease_token: input.leaseToken,
    control_generation: Number(input.task.control_generation),
    package_digest: input.task.package_digest,
    baseline_commit: input.task.baseline_commit,
    expected_input: input.expectedInput,
    branch: input.worktree.branch,
    head_commit: input.worktree.head,
    tree_sha: treeSha,
    diff_digest: diffRes?.ok ? diffRes.value : null,
    changed_files: changedFilesList,
    scope_ok: scopeOk,
    clean: input.worktree.clean,
    commit_count: commitProvenance.length,
    commit_provenance: commitProvenance,
    writer: input.writer,
    writer_exited_confirmed: input.writerExitedConfirmed,
    provenance: input.provenance,
    pin_ref: pinRef,
    error_kind: input.errorKind,
    receipt_issue: input.receiptIssue.slice(0, 600),
    observed_at: observedAt,
  }
  return {
    ...core,
    checkpoint_digest: computeExecuteCheckpointDigest(core),
  }
}

export interface VerifiedWorktreeCommitProvenance {
  readonly provenance: 'runtime_checkpoint' | 'legacy_event_provenance' | 'operator_verified'
  readonly headCommit: string
  readonly checkpoint: ExecuteWorktreeCheckpoint | null
  readonly changedFiles: readonly string[]
  readonly diffDigestValue: string
  readonly commits: readonly CommitProvenanceRecord[]
  readonly normalizedCommitMetadata?: {
    readonly previousHeadSha: string
    readonly newHeadSha: string
    readonly treeSha: string
    readonly repairs: readonly string[]
  }
  readonly autoExpandPaths?: readonly string[]
  readonly autoExpandReason?: string
}

function sameIdentity(
  actualName: string,
  actualEmail: string,
  expected: { readonly name: string; readonly email: string },
): boolean {
  return (
    actualName.trim().toLowerCase() === expected.name.trim().toLowerCase() &&
    actualEmail.trim().toLowerCase() === expected.email.trim().toLowerCase()
  )
}

/**
 * 验证工作树提交的真实身份、来源、时间窗、边界与隔离性：
 * - `clean + isAncestor` 永远不足以单独作为采纳依据；
 * - 存在运行时 checkpoint 时严格校验 digest / SHA / tree / diff / branch / writer 退出；
 * - 无 checkpoint 时（存量故障或显式采纳）核查提交作者、时间窗、执行尝试记录与隔离环境。
 */
export async function verifyWorktreeCommitProvenance(input: {
  readonly task: ManagedTicketTask
  readonly previous: readonly ManagedTicketStageRecord[]
  readonly workflowNode: WorkflowNodeReference | null
  readonly repoBinding: RepoActionBinding | null
  readonly expectedInput: string
  readonly worktree: TicketWorktreeState
  readonly mode: 'autonomous' | 'operator_explicit'
  readonly dbClient?: PoolClient
  readonly now?: string
}): Promise<
  | { readonly ok: true; readonly value: VerifiedWorktreeCommitProvenance }
  | { readonly ok: false; readonly reasonCode: string; readonly detail: string }
> {
  const { task, previous, workflowNode, repoBinding, expectedInput, worktree } = input
  const nowIso = input.now ?? new Date().toISOString()

  const isolated = await isolationViolations(worktree.path)
  if (!isolated.ok) {
    return { ok: false, reasonCode: 'ISOLATION_VIOLATION', detail: isolated.error.detail }
  }

  const activeWriter = objectRecord(
    objectRecord(task.handoff)?.active_writer,
  ) as ActiveWriterProcessInfo | null
  const exitStatus = await confirmWriterProcessExited(activeWriter)
  if (exitStatus !== 'confirmed_exited') {
    return {
      ok: false,
      reasonCode: 'ACTIVE_WRITER_UNCERTAIN',
      detail:
        exitStatus === 'still_running'
          ? '原执行写入进程仍在运行，拒绝冻结或采纳工作区提交'
          : '无法确认原执行写入进程已退出，保留现场并拒绝并发恢复',
    }
  }

  if (!worktree.clean) {
    return {
      ok: false,
      reasonCode: 'WORKTREE_DIRTY',
      detail: 'WORKTREE_DIRTY: worktree 仍有未提交改动，无法按成品 commit 采纳',
    }
  }
  if (worktree.head === expectedInput) {
    return {
      ok: false,
      reasonCode: 'NO_NEW_COMMIT',
      detail: `worktree HEAD ${worktree.head} 与绑定输入一致，没有可采纳的新 commit`,
    }
  }
  if (!(await isAncestor(worktree.path, expectedInput, worktree.head))) {
    return {
      ok: false,
      reasonCode: 'WORKTREE_DRIFT',
      detail: `WORKTREE_DRIFT: worktree HEAD ${worktree.head} 不是绑定输入 ${expectedInput} 的后代，拒绝采纳`,
    }
  }

  // 区分两个集合：增量改动（expectedInput..HEAD）用于非空与 protected_paths，
  // 全分支改动（有效基线/merge-base..HEAD）用于 workflowNode.scope_paths
  const deltaRes = await computeEffectiveBranchDelta(worktree.path, expectedInput, worktree.head)
  if (!deltaRes.ok) {
    return { ok: false, reasonCode: 'WORKSPACE_ERROR', detail: deltaRes.error.detail }
  }
  const effectiveDeltaFiles = deltaRes.value.changedFiles
  const addedRes = await addedFilesBetween(
    worktree.path,
    deltaRes.value.effectiveBaseSha,
    worktree.head,
  )
  if (!addedRes.ok) {
    return {
      ok: false,
      reasonCode: 'GITIGNORED_CHECK_FAILED',
      detail: `无法检查成品 commit 的新增文件：${addedRes.error.detail}`,
    }
  }
  const deltaChangedSet = new Set(effectiveDeltaFiles)
  const addedOwnFiles = addedRes.value.filter((f) => deltaChangedSet.has(f))
  if (addedOwnFiles.length > 0) {
    const ignoredRes = await findGitIgnoredPaths(worktree.path, addedOwnFiles)
    if (!ignoredRes.ok) {
      return {
        ok: false,
        reasonCode: 'GITIGNORED_CHECK_FAILED',
        detail: `无法校验成品 commit 的 .gitignore 状态：${ignoredRes.error.detail}`,
      }
    }
    if (ignoredRes.value.size > 0) {
      const forbidden = [...ignoredRes.value].sort()
      return {
        ok: false,
        reasonCode: 'GITIGNORED_FILE_FORBIDDEN',
        detail: `GITIGNORED_FILE_FORBIDDEN: 成品 commit 包含被 .gitignore 忽略的新增文件（禁止 git add -f）：${forbidden.join(', ')}`,
      }
    }
  }
  const hasPureMergeOnly = deltaRes.value.hasMergeCommits && effectiveDeltaFiles.length === 0
  if (effectiveDeltaFiles.length === 0 && !hasPureMergeOnly) {
    return {
      ok: false,
      reasonCode: 'EMPTY_DELTA',
      detail: '成品 commit 相对绑定输入没有文件改动，拒绝采纳',
    }
  }

  const deltaSecurity = await inspectChangedPathsSecurity(
    worktree.path,
    effectiveDeltaFiles,
    worktree.head,
  )
  if (!deltaSecurity.ok) {
    return {
      ok: false,
      reasonCode: 'SYMLINK_ESCAPE',
      detail: deltaSecurity.error.detail,
    }
  }

  const allChangedRes = await computeTaskEffectiveBranchDelta(worktree.path, task, worktree.head, {
    baseBranch: repoBinding?.default_branch ?? null,
  })
  if (!allChangedRes.ok) {
    return { ok: false, reasonCode: 'WORKSPACE_ERROR', detail: allChangedRes.error.detail }
  }
  const allSecurity = await inspectChangedPathsSecurity(
    worktree.path,
    allChangedRes.value.changedFiles,
    worktree.head,
  )
  if (!allSecurity.ok) {
    return {
      ok: false,
      reasonCode: 'SYMLINK_ESCAPE',
      detail: allSecurity.error.detail,
    }
  }
  const delta = { ok: true as const, value: effectiveDeltaFiles }

  const runInTx = <T>(fn: (c: PoolClient) => Promise<T>) =>
    input.dbClient === undefined ? asRole('keel_control', fn) : fn(input.dbClient)

  let autoExpandPaths: readonly string[] | undefined
  let autoExpandReason: string | undefined
  if (workflowNode !== null) {
    const outside = allSecurity.value.effectivePaths.filter(
      (path) => !workflowNode.scope_paths.some((scope) => scopeAllows(scope, path)),
    )
    if (outside.length > 0) {
      const verdict = await runInTx((c) =>
        evaluateAutoScopeExpansionAuthorizationInTx(c, {
          task,
          workflowNode,
          repoBinding,
          candidatePaths: allSecurity.value.effectivePaths,
          now: nowIso,
        }),
      )
      if (!verdict.allowed) {
        return {
          ok: false,
          reasonCode: 'SCOPE_VIOLATION',
          detail: formatScopeViolationDetail({
            context: '成品 commit',
            taskId: task.id,
            allowedScopes: workflowNode.scope_paths,
            workflowScopes: verdict.authority.ownerCeilingPaths,
            outside,
            suggestAdoptCommit: true,
          }),
        }
      }
      autoExpandPaths = verdict.outsideNodePaths
      autoExpandReason = verdict.reason
    }
  }

  const configuredProtected = effectiveProtectedPaths(repoBinding?.protected_paths)
  if (configuredProtected.length > 0) {
    const scopePaths = workflowNode?.scope_paths ?? []
    const blockedProtected = deltaSecurity.value.effectivePaths.filter((filePath) => {
      const hitsProtected = configuredProtected.some((pattern) =>
        matchesProtectedPath(filePath, pattern),
      )
      if (!hitsProtected) return false
      // 若任务自身 scope 明确包含受保护目录（排除 '.' 宽泛授权），说明属授权内改动
      return !scopePaths.some(
        (scope) => scope !== '.' && scope !== '*' && scopeAllows(scope, filePath),
      )
    })
    if (blockedProtected.length > 0) {
      return {
        ok: false,
        reasonCode: 'PROTECTED_PATH_TOUCHED',
        detail: `成品 commit 触及未授权受保护路径：[${blockedProtected.slice(0, 5).join(', ')}]`,
      }
    }
  }

  let effectiveHead = worktree.head
  const commitsRes = await listCommitsWithProvenance(worktree.path, expectedInput, effectiveHead)
  if (!commitsRes.ok || commitsRes.value.length === 0) {
    return {
      ok: false,
      reasonCode: 'MISSING_COMMIT_PROVENANCE',
      detail: commitsRes.ok ? '无法读取成品提交历史，拒绝采纳' : commitsRes.error.detail,
    }
  }
  let commits = commitsRes.value
  let normalizedCommitMetadata: VerifiedWorktreeCommitProvenance['normalizedCommitMetadata']

  const repoCommitPolicy = repoBinding?.commit_policy ?? {}
  if (Object.keys(repoCommitPolicy).length > 0) {
    const policyCommits = commits.filter((c) => c.parentShas.length < 2)
    let policyCheck = validateManagedCommitList(repoCommitPolicy, policyCommits)
    if (!policyCheck.ok && input.mode === 'autonomous') {
      const repaired = await tryAutoNormalizeBranchCommitsMetadata({
        worktreePath: worktree.path,
        baseCommit: expectedInput,
        headCommit: effectiveHead,
        policy: repoCommitPolicy,
        commits: policyCommits,
        defaultScope: repoBinding?.default_scope_paths?.[0] ?? null,
      })
      if (repaired.ok && repaired.value.repaired) {
        normalizedCommitMetadata = {
          previousHeadSha: repaired.value.previousHeadSha,
          newHeadSha: repaired.value.newHeadSha,
          treeSha: repaired.value.treeSha,
          repairs: repaired.value.repairs,
        }
        effectiveHead = repaired.value.newHeadSha
        const reloaded = await listCommitsWithProvenance(
          worktree.path,
          expectedInput,
          effectiveHead,
        )
        if (reloaded.ok && reloaded.value.length > 0) {
          commits = reloaded.value
          policyCheck = validateManagedCommitList(
            repoCommitPolicy,
            commits.filter((c) => c.parentShas.length < 2),
          )
        }
      }
    }
    if (!policyCheck.ok) {
      return {
        ok: false,
        reasonCode: 'COMMIT_POLICY_VIOLATION',
        detail: `COMMIT_POLICY_VIOLATION: ${policyCheck.error.detail}`,
      }
    }
  }

  const diffRes = await diffDigest(worktree.path, task.baseline_commit, effectiveHead)
  if (!diffRes.ok) {
    return { ok: false, reasonCode: 'WORKSPACE_ERROR', detail: diffRes.error.detail }
  }
  const liveTreeSha = await getCommitTreeSha(worktree.path, effectiveHead)
  if (liveTreeSha === null) {
    return { ok: false, reasonCode: 'WORKSPACE_ERROR', detail: '无法读取工作区 HEAD 树摘要' }
  }

  // 检查提交时间戳不早于任务创建时间（防历史篡改/带入外部旧提交）
  const taskCreatedMs = Date.parse(String(task.created_at))
  const parsedNowMs = Date.parse(nowIso)
  const effectiveNowMs = Number.isFinite(parsedNowMs)
    ? Math.max(parsedNowMs, Date.now())
    : Date.now()
  for (const commit of commits) {
    const committedMs = Date.parse(commit.committedAt)
    if (!Number.isFinite(committedMs)) {
      return {
        ok: false,
        reasonCode: 'UNTRUSTED_WORKTREE_COMMIT',
        detail: `提交 ${commit.sha.slice(0, 7)} 缺少合法提交时间，拒绝接纳`,
      }
    }
    if (Number.isFinite(taskCreatedMs) && committedMs < taskCreatedMs - 120_000) {
      return {
        ok: false,
        reasonCode: 'UNTRUSTED_WORKTREE_COMMIT',
        detail: `提交 ${commit.sha.slice(0, 7)} 时间早于任务创建时间，非本任务产出`,
      }
    }
    if (committedMs > effectiveNowMs + 300_000) {
      return {
        ok: false,
        reasonCode: 'UNTRUSTED_WORKTREE_COMMIT',
        detail: `提交 ${commit.sha.slice(0, 7)} 提交时间异常超前`,
      }
    }
  }

  const checkpoint = extractExecuteCheckpoint(task, previous)
  if (checkpoint !== null) {
    const { checkpoint_digest: actualDigest, ...core } = checkpoint
    const expectedDigest = computeExecuteCheckpointDigest(core)
    if (actualDigest !== expectedDigest) {
      return {
        ok: false,
        reasonCode: 'CHECKPOINT_TAMPERED',
        detail: '运行时 checkpoint 摘要校验失败，拒绝恢复',
      }
    }
    const expectedInputMatches =
      checkpoint.expected_input === expectedInput ||
      (await isAncestor(worktree.path, expectedInput, checkpoint.expected_input))
    if (
      checkpoint.task_id !== task.id ||
      checkpoint.package_digest !== task.package_digest ||
      checkpoint.baseline_commit !== task.baseline_commit ||
      !Number.isInteger(checkpoint.control_generation) ||
      checkpoint.control_generation < 0 ||
      checkpoint.control_generation > Number(task.control_generation) ||
      (previous.length > 0 &&
        !previous.some(
          (record) =>
            record.id === checkpoint.stage_id &&
            record.stage === 'execute' &&
            record.attempt === checkpoint.attempt &&
            record.package_digest === task.package_digest,
        )) ||
      !expectedInputMatches ||
      checkpoint.branch !== worktree.branch ||
      (checkpoint.head_commit !== effectiveHead &&
        checkpoint.head_commit !== normalizedCommitMetadata?.previousHeadSha) ||
      checkpoint.tree_sha !== liveTreeSha ||
      checkpoint.diff_digest !== diffRes.value ||
      !checkpoint.writer_exited_confirmed ||
      !checkpoint.scope_ok
    ) {
      return {
        ok: false,
        reasonCode: 'CHECKPOINT_MISMATCH',
        detail: `工作区现场（${effectiveHead.slice(0, 7)}）与受信任运行时 checkpoint（${checkpoint.head_commit.slice(0, 7)}）不一致，可能存在后续未授权修改`,
      }
    }
    return {
      ok: true,
      value: {
        provenance: 'runtime_checkpoint',
        headCommit: effectiveHead,
        checkpoint,
        changedFiles: delta.value,
        diffDigestValue: diffRes.value,
        commits,
        ...(normalizedCommitMetadata === undefined ? {} : { normalizedCommitMetadata }),
        ...(autoExpandPaths === undefined ? {} : { autoExpandPaths }),
        ...(autoExpandReason === undefined ? {} : { autoExpandReason }),
      },
    }
  }

  // 无运行时 checkpoint 时（存量故障或显式采纳）：必须验证提交作者与执行器身份
  const configuredAuthor = repoCommitPolicy.commit_author
    ? parseAuthorIdentity(repoCommitPolicy.commit_author)
    : null
  const worktreeAuthor = await readWorktreeConfiguredAuthor(worktree.path)
  const keelDefaultAuthor = { name: 'Keel Managed Executor', email: 'keel-managed@invalid' }
  const allowedIdentities: { readonly name: string; readonly email: string }[] = []
  if (configuredAuthor !== null) {
    allowedIdentities.push(configuredAuthor)
  } else {
    allowedIdentities.push(keelDefaultAuthor)
    if (worktreeAuthor !== null) allowedIdentities.push(worktreeAuthor)
  }

  for (const commit of commits) {
    const authorTrusted = allowedIdentities.some((id) =>
      sameIdentity(commit.authorName, commit.authorEmail, id),
    )
    const committerTrusted = allowedIdentities.some((id) =>
      sameIdentity(commit.committerName, commit.committerEmail, id),
    )
    if (!authorTrusted || !committerTrusted) {
      return {
        ok: false,
        reasonCode: 'UNTRUSTED_WORKTREE_COMMIT',
        detail: `提交 ${commit.sha.slice(0, 7)} 作者 ${commit.authorName} <${commit.authorEmail}> 与当前执行工作区受信任身份不符，拒绝接纳未知进程提交`,
      }
    }
  }

  if (input.mode === 'autonomous') {
    const executeAttempts = previous.filter((r) => r.stage === 'execute')
    if (executeAttempts.length === 0) {
      return {
        ok: false,
        reasonCode: 'MISSING_EXECUTE_PROVENANCE',
        detail: '缺少运行时 checkpoint 且无 execute 执行历史记录，拒绝自动采纳孤立工作区提交',
      }
    }
    const queryDb = <T>(fn: (c: PoolClient) => Promise<T>) =>
      input.dbClient === undefined ? asRole('keel_control', fn) : fn(input.dbClient)
    const attemptEventCount = (
      await queryDb((c) =>
        c.query<{ count: string }>(
          `SELECT count(*)::int AS count FROM managed_ticket_event
           WHERE task_id=$1 AND type IN ('ManagedTicketAttemptStarted', 'ManagedTicketStageStarted')`,
          [task.id],
        ),
      )
    ).rows[0]
    if (Number(attemptEventCount?.count ?? 0) === 0) {
      return {
        ok: false,
        reasonCode: 'MISSING_EXECUTE_PROVENANCE',
        detail: '缺少 execute 阶段启动事件证据链，拒绝自动采纳',
      }
    }
    const earliestStartMs = Math.min(
      ...executeAttempts.map((a) => Date.parse(String(a.started_at))).filter(Number.isFinite),
    )
    for (const commit of commits) {
      const committedMs = Date.parse(commit.committedAt)
      if (Number.isFinite(earliestStartMs) && committedMs < earliestStartMs - 120_000) {
        return {
          ok: false,
          reasonCode: 'UNTRUSTED_WORKTREE_COMMIT',
          detail: `提交 ${commit.sha.slice(0, 7)} 早于首次 execute 尝试时间，非受控执行产出`,
        }
      }
    }
    return {
      ok: true,
      value: {
        provenance: 'legacy_event_provenance',
        headCommit: effectiveHead,
        checkpoint: null,
        changedFiles: delta.value,
        diffDigestValue: diffRes.value,
        commits,
        ...(normalizedCommitMetadata === undefined ? {} : { normalizedCommitMetadata }),
        ...(autoExpandPaths === undefined ? {} : { autoExpandPaths }),
        ...(autoExpandReason === undefined ? {} : { autoExpandReason }),
      },
    }
  }

  return {
    ok: true,
    value: {
      provenance: 'operator_verified',
      headCommit: effectiveHead,
      checkpoint: null,
      changedFiles: delta.value,
      diffDigestValue: diffRes.value,
      commits,
      ...(normalizedCommitMetadata === undefined ? {} : { normalizedCommitMetadata }),
      ...(autoExpandPaths === undefined ? {} : { autoExpandPaths }),
      ...(autoExpandReason === undefined ? {} : { autoExpandReason }),
    },
  }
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
  readonly previousError?: string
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
  if (Array.isArray(options)) {
    for (const item of options) {
      const rec = objectRecord(item)
      if (rec !== null && rec.id === answerOptionId && typeof rec.text === 'string') {
        const controlEffect =
          rec.control_effect === 'business_choice' ||
          rec.control_effect === 'approve_once' ||
          rec.control_effect === 'stop_and_wait'
            ? rec.control_effect
            : undefined
        return optionContinues({ text: rec.text, control_effect: controlEffect }, true)
      }
    }
  }
  const text = typeof answerText === 'string' ? answerText : ''
  if (text.trim() === '') return false
  return optionContinues(text, true)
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

export {
  buildConflictResolutionProvenance,
  type IntegrationConflictHandoff,
  type IntegrationConflictInputEntry,
  integrationConflictForTask,
} from './ticket-store.js'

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

/**
 * 仍待 execute 回应的内部 review 返工记录：最近一次成功的 execute 之后那条 REWORK 的 review。
 * execute 成功产出新提交后即清零，由新一轮 verify + review 在新提交上重新判定。
 */
export function pendingReviewRework(
  stages: readonly ManagedTicketStageRecord[],
): ManagedTicketStageRecord | null {
  let pending: ManagedTicketStageRecord | null = null
  for (const record of stages) {
    if (record.stage === 'execute' && record.status === 'SUCCEEDED') pending = null
    else if (record.stage === 'review' && record.status === 'REWORK') pending = record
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
  const directMatch = previous.some((record) => {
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
  if (directMatch) return true

  // merge_sync 仅向前合并主干并生成新 HEAD，未重跑 execute；若新基线 verify 发现跨文件组合回归，
  // 允许追溯到 merge_sync 前同一分支上的原始 execute 证据继续自动返工。
  const mergeSync = objectRecord(objectRecord(claim.task.handoff)?.merge_sync)
  if (
    mergeSync === null ||
    mergeSync.conflict === true ||
    mergeSync.synced_head_sha !== binding.commit
  ) {
    return false
  }
  const anchorShas = [mergeSync.execute_commit_sha, mergeSync.previous_head_sha].filter(
    (sha): sha is string => typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha),
  )
  if (anchorShas.length === 0) return false
  return previous.some((record) => {
    if (
      record.stage !== 'execute' ||
      (record.status !== 'SUCCEEDED' && record.status !== 'REUSED') ||
      record.output_commit === null ||
      !anchorShas.includes(record.output_commit) ||
      record.package_digest !== binding.packageDigest ||
      record.baseline_commit !== claim.task.baseline_commit
    ) {
      return false
    }
    const git = objectRecord(objectRecord(record.evidence)?.git)
    return (
      git?.output_commit === record.output_commit &&
      git.branch === branch &&
      git.clean === true &&
      typeof git.diff_digest === 'string' &&
      git.diff_digest.length > 0 &&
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

const INTERRUPTED_EXECUTE_ERRORS = new Set([
  'RUN_TIMEOUT',
  'RUN_TURN_LIMIT',
  'owner lease expired',
  'SCHEMA_VIOLATION',
  'PROTOCOL_ERROR',
  'RUN_STALLED',
  'HARNESS_UNAVAILABLE',
])

const CHECKPOINT_ONLY_EXECUTE_ERRORS = new Set(['SCHEMA_VIOLATION', 'PROTOCOL_ERROR'])

/** 控制面监督、天问故障切换与 Issue 补充审计事件；不改写 Git，也不代表进入其他阶段。 */
const NON_STAGE_CONTROL_AUDIT_EVENTS = new Set([
  'ManagedSupervisorDeterministicRecovery',
  'ManagedSupervisorStarted',
  'ManagedSupervisorDiagnosed',
  'ManagedSupervisorStrategySelected',
  'ManagedSupervisorProposalRejected',
  'ManagedSupervisorFailoverScheduled',
  'ManagedSupervisorFailoverIsolated',
  'ManagedSupervisorBudgetExhausted',
  'ManagedSupervisorOutcomeTracked',
  'ManagedSupervisorHotspotCoordinated',
  'ManagedSupervisorDependencySyncFailed',
  'ManagedSupervisorSystemicIssueLinked',
  'ManagedSupervisorSystemicRouteRejected',
  'ManagedSupervisorSystemicInvestigating',
  'ManagedSupervisorSystemicIssueReconciled',
  'ManagedSupervisorSystemicIsolated',
  'ManagedTicketTianwenStarted',
  'ManagedTicketTianwenFailoverScheduled',
  'ManagedTicketTianwenUnavailable',
  'ManagedTicketTianwenLeaseExpired',
  'ManagedTicketTianwenMemoryEscalated',
  'ManagedTicketDecisionRequested',
  'ManagedTicketDecisionEscalated',
  'ManagedTicketDecisionDelegated',
  'ManagedDecisionExpired',
  'ManagedHumanEscalationAttributed',
  'ManagedHumanEscalationReevaluated',
  'ManagedBatchRecoveryApplied',
  'ManagedTicketHeartbeatStallFenced',
  'ManagedSpecSupplementRecorded',
  'ManagedActionBlockedByControl',
  'ManagedActionControlBoundary',
])

/** 在保留 execute 现场前提下允许继续恢复的非破坏性监督动作（排除 reset_worktree / adopt_commit 等）。 */
const NON_MUTATING_SUPERVISOR_EXECUTE_ACTIONS = new Set([
  'rework',
  'expand_scope',
  'cooldown_reschedule',
  'switch_diagnostic_profile',
  'targeted_investigate',
  'coordinate_dependency',
])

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
    executeHistory[interruptedIndex]?.error === 'HARNESS_UNAVAILABLE' &&
    objectRecord(executeHistory[interruptedIndex]?.evidence)?.execute_checkpoint === undefined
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
  const activeWriter = objectRecord(
    objectRecord(task.handoff)?.active_writer,
  ) as ActiveWriterProcessInfo | null
  const exitStatus = await confirmWriterProcessExited(activeWriter)
  if (exitStatus !== 'confirmed_exited') {
    return err(
      makeError(
        'WORKSPACE_ERROR',
        exitStatus === 'still_running'
          ? '原执行写入进程仍在运行，拒绝抢占并恢复工作区'
          : '无法确认原执行写入进程已退出，保留现场并拒绝恢复',
      ),
    )
  }

  if (workflowNode === null && !(worktree.clean && worktree.head !== expectedInput))
    return err(
      makeError(
        'WORKSPACE_ERROR',
        `SCOPE_VIOLATION: ${errorLabel} 后保留的 WIP 需要 ticket 声明 scope_paths，无法证明边界时拒绝续跑`,
      ),
    )

  if (
    CHECKPOINT_ONLY_EXECUTE_ERRORS.has(errorLabel) &&
    !(worktree.clean && worktree.head !== expectedInput)
  ) {
    // 无干净后代 commit 的协议/格式错误不走脏 WIP 自动续跑
    return ok(null)
  }

  const queryDb = <T>(fn: (c: PoolClient) => Promise<T>) =>
    dbClient === undefined ? asRole('keel_control', fn) : fn(dbClient)

  let anchorSeq: string | undefined
  if (errorLabel !== 'owner lease expired') {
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
  if (anchorSeq === undefined) {
    if (
      worktree.clean &&
      worktree.head !== expectedInput &&
      extractExecuteCheckpoint(task, previous) !== null
    ) {
      // 显式运行时 checkpoint 允许进入下方严格 provenance 校验
    } else {
      return err(makeError('WORKSPACE_ERROR', `无法证明脏工作区来自紧接的 ${errorLabel}，拒绝续跑`))
    }
  }

  if (anchorSeq !== undefined) {
    const laterEvents = await queryDb((c) =>
      c.query<{ type: string; payload: unknown }>(
        `SELECT type,payload FROM managed_ticket_event
         WHERE task_id=$1 AND seq > $2::bigint ORDER BY seq`,
        [task.id, anchorSeq],
      ),
    )
    for (const event of laterEvents.rows) {
      if (event.type === 'ManagedTicketResumed') continue
      if (errorLabel === 'owner lease expired' && event.type === 'ManagedTicketLeaseExpired')
        continue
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
          if (
            typeof payload.controlEffect === 'string' &&
            (payload.controlEffect === 'business_choice' ||
              payload.controlEffect === 'approve_once' ||
              payload.controlEffect === 'stop_and_wait')
          ) {
            semanticApproved = optionContinues(
              {
                text: typeof payload.optionText === 'string' ? payload.optionText : '',
                control_effect: payload.controlEffect,
              },
              true,
            )
          } else if (typeof payload.optionText === 'string') {
            semanticApproved = optionContinues(payload.optionText, true)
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
      if (
        event.type === 'ManagedTicketPaused' ||
        event.type === 'ManagedTicketScopeExpanded' ||
        NON_STAGE_CONTROL_AUDIT_EVENTS.has(event.type)
      ) {
        continue
      }
      if (
        event.type === 'ManagedSupervisorActionExecuted' &&
        typeof payload.action === 'string' &&
        NON_MUTATING_SUPERVISOR_EXECUTE_ACTIONS.has(payload.action)
      ) {
        continue
      }
      if (
        (event.type === 'ManagedTicketTimeoutRecovery' ||
          event.type === 'ManagedTicketCheckpointRecovered') &&
        payload.stage === 'execute' &&
        Number(payload.previousAttempt) === interrupted.attempt
      ) {
        continue
      }
      if (
        (event.type === 'ManagedTicketStageStarted' ||
          event.type === 'ManagedTicketProgress' ||
          event.type === 'ManagedTicketStageFailed' ||
          event.type === 'ManagedTicketCheckpointRecorded' ||
          event.type === 'ManagedTicketWriterSpawned') &&
        typeof payload.stageId === 'string' &&
        (payload.stageId === interrupted.id || skippedInfraStageIds.has(payload.stageId))
      ) {
        continue
      }
      return err(
        makeError(
          'WORKSPACE_ERROR',
          `${errorLabel} 后出现 ${event.type}，不能确认是紧接的中断恢复`,
        ),
      )
    }
  }

  // 若已有干净的后代 commit（例如 execute 已提交但回执 SCHEMA_VIOLATION / PROTOCOL_ERROR / 超时 / 崩溃），
  // 优先走严格来源与 checkpoint 核验，确认无误后进入回执补齐/复核而不重复扣代码返工次数。
  if (worktree.clean && worktree.head !== expectedInput) {
    const repoBinding = await getRepoBinding(task.repo_id)
    const provenance = await verifyWorktreeCommitProvenance({
      task,
      previous,
      workflowNode,
      repoBinding,
      expectedInput,
      worktree,
      mode: 'autonomous',
      ...(dbClient === undefined ? {} : { dbClient }),
    })
    if (!provenance.ok) {
      return err(makeError('WORKSPACE_ERROR', provenance.detail))
    }
    return ok({
      previousAttempt: interrupted.attempt,
      previousError: errorLabel,
      previousInputCommit: expectedInput,
      inputCommit: provenance.value.headCommit,
      worktreeState: 'committed',
      changedFiles: provenance.value.changedFiles,
      dirtyDigest: provenance.value.diffDigestValue,
    })
  }

  if (workflowNode === null || workflowNode.scope_paths.length === 0)
    return err(
      makeError(
        'WORKSPACE_ERROR',
        `SCOPE_VIOLATION: ${errorLabel} 后保留的 WIP 需要 ticket 声明 scope_paths，无法证明边界时拒绝续跑`,
      ),
    )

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

  const changed =
    worktree.head !== expectedInput
      ? await (async () => {
          const committed = await computeEffectiveBranchDelta(
            worktree.path,
            expectedInput,
            worktree.head,
          )
          if (!committed.ok) return committed
          const wip = await workingTreeChangedFiles(worktree.path, worktree.head)
          if (!wip.ok) return wip
          return ok([...new Set([...committed.value.changedFiles, ...wip.value])].sort())
        })()
      : await workingTreeChangedFiles(worktree.path, expectedInput)
  if (!changed.ok) return changed
  if (changed.value.length === 0)
    return err(makeError('WORKSPACE_ERROR', `${errorLabel} 后没有识别到 ticket 改动`))
  const security = await inspectChangedPathsSecurity(
    worktree.path,
    changed.value,
    worktree.clean ? worktree.head : undefined,
  )
  if (!security.ok) return security
  const outside = security.value.effectivePaths.filter(
    (path) => !workflowNode.scope_paths.some((scope) => scopeAllows(scope, path)),
  )
  if (outside.length > 0) {
    const repoBinding = await getRepoBinding(task.repo_id, dbClient)
    const verdict = await queryDb((c) =>
      evaluateAutoScopeExpansionAuthorizationInTx(c, {
        task,
        workflowNode,
        repoBinding,
        candidatePaths: security.value.effectivePaths,
        now: new Date().toISOString(),
      }),
    )
    if (!verdict.allowed) {
      return err(
        makeError(
          'WORKSPACE_ERROR',
          formatScopeViolationDetail({
            context: `${errorLabel} 后保留的 WIP`,
            taskId: task.id,
            allowedScopes: workflowNode.scope_paths,
            workflowScopes: verdict.authority.ownerCeilingPaths,
            outside,
            suggestAdoptCommit: false,
          }),
        ),
      )
    }
  }
  return ok({
    previousAttempt: interrupted.attempt,
    previousError: errorLabel,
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
    [
      'HARNESS_UNAVAILABLE',
      'PROTOCOL_ERROR',
      'SCHEMA_VIOLATION',
      'RUN_TIMEOUT',
      'RUN_TURN_LIMIT',
      'RUN_STALLED',
      'owner lease expired',
    ].includes(previous[blockedIndex]?.error ?? '')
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
    previous.at(-1)?.error === 'RUN_TURN_LIMIT' ||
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
  const changed =
    worktree.head !== expectedInput
      ? await (async () => {
          const committed = await computeEffectiveBranchDelta(
            worktree.path,
            expectedInput,
            worktree.head,
          )
          if (!committed.ok) return committed
          const wip = await workingTreeChangedFiles(worktree.path, worktree.head)
          if (!wip.ok) return wip
          return ok([...new Set([...committed.value.changedFiles, ...wip.value])].sort())
        })()
      : await workingTreeChangedFiles(worktree.path, expectedInput)
  if (!changed.ok) return changed
  if (node === null || node.scope_paths.length === 0 || changed.value.length === 0) {
    return err(makeError('WORKSPACE_ERROR', 'SCOPE_VIOLATION: 决策恢复点无法证明 scope 边界'))
  }
  const security = await inspectChangedPathsSecurity(worktree.path, changed.value, worktree.head)
  if (!security.ok) return security
  const outside = security.value.effectivePaths.filter(
    (path) => !node.scope_paths.some((scope) => scopeAllows(scope, path)),
  )
  if (outside.length > 0) {
    const repoBinding = await getRepoBinding(task.repo_id, dbClient)
    const queryDb = <T>(fn: (c: PoolClient) => Promise<T>) =>
      dbClient === undefined ? asRole('keel_control', fn) : fn(dbClient)
    const verdict = await queryDb((c) =>
      evaluateAutoScopeExpansionAuthorizationInTx(c, {
        task,
        workflowNode: node,
        repoBinding,
        candidatePaths: security.value.effectivePaths,
        now: new Date().toISOString(),
      }),
    )
    if (!verdict.allowed) {
      return err(makeError('WORKSPACE_ERROR', 'SCOPE_VIOLATION: 决策恢复点无法证明 scope 边界'))
    }
  }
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

export { recheckTicketDecisionAuthority } from './decision-core.js'
export { openFindingEntries } from './ticket-gates.js'
