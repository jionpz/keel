import { ok, type Result } from '../../contracts/errors.js'
import type {
  ManagedTicketStageInput,
  ManagedTicketStageRecord,
  ManagedTicketToolPlan,
} from '../../contracts/managed.js'
import type { ProjectVerificationBinding } from '../../contracts/project-verification.js'
import type { Usage } from '../../contracts/types.js'
import { asRole } from '../../fact/db.js'
import type { JstackTicketPackage, ManagedTicketStageResult } from '../../generated/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { type RepoCommitPolicy, validateManagedCommitList } from '../../shared/commit-policy.js'
import {
  DEFAULT_MAX_AUTO_MERGE_FILES,
  effectiveProtectedPaths,
  evaluateMergeGovernance,
  matchesProtectedPath,
  type RepoElevatedReviewPolicy,
} from '../../shared/redline-policy.js'
import {
  detectTestWeakeningInDiff,
  formatTestWeakeningDetail,
} from '../../shared/test-weakening.js'
import type { RepoActionBinding } from './action-store.js'
import { resolveAutonomyRuntimeCapabilities } from './autonomy-runtime.js'
import { tryAutoNormalizeBranchCommitsMetadata } from './commit-metadata-repair.js'
import { computeTaskEffectiveBranchDelta } from './effective-branch-diff.js'
import { computeCanonicalExecutionId } from './execution-identity.js'
import {
  extractStageObligationSnapshot,
  findGitIgnoredPaths,
  validateStageObligationVerifications,
} from './requirement-obligations.js'
import { checkHighAutonomyRootBudgetInTx } from './rework-progress.js'
import { buildTicketContext } from './ticket-context.js'
import {
  combineVerificationUsage,
  extractPriorReviewFindingPaths,
  extractReviewFindingPaths,
  failStage,
  filterAutoExpandablePaths,
  formatScopeViolationDetail,
  isSupportingOnlyPath,
  type ManagedTicketStageWorker,
  type ManagedTicketTickResult,
  openFindingEntries,
} from './ticket-gates.js'
import {
  normalizeStageResultCommitRefsForCleanHead,
  validateTicketStageResult,
} from './ticket-protocol.js'
import {
  buildReworkHandoffPatch,
  type CiReworkHandoff,
  type ExecuteRecovery,
  integrationConflictForTask,
  MANAGED_TICKET_REWORK_LIMIT,
  type MergeSyncConflictHandoff,
  type PrReworkHandoff,
  reverifyApproved,
} from './ticket-rework.js'
import {
  evaluateAutoScopeExpansionAuthorizationInTx,
  scopeAllows,
  type WorkflowNodeReference,
} from './ticket-scope.js'
import {
  assertManagedTicketStatusTransition,
  type ManagedTicketClaim,
  objectRecord,
  readLiveConflictBaselineAnchor,
  ticketEvent,
  withManagedTicketClaim,
} from './ticket-store.js'
import {
  addedFilesBetween,
  changedFiles,
  inspectChangedPathsSecurity,
  isAncestor,
  listCommitsInRange,
  resolveCommit,
  type TicketWorktreeState,
} from './ticket-workspace.js'

export interface ExecuteGateOutcome {
  readonly tickResult?: ManagedTicketTickResult
  readonly reconfirmedCommit: boolean
  readonly clearCiRework?: boolean
  readonly verifyReworkDelta: number
  readonly normalizedHead?: {
    readonly previousHeadSha: string
    readonly newHeadSha: string
    readonly treeSha: string
    readonly repairs: readonly string[]
  }
  readonly autoExpandExecuteScope: {
    readonly paths: readonly string[]
    readonly reason: string
  } | null
}

export interface ReviewUnavailableRecord {
  readonly head_sha: string
  readonly profile: string
  readonly pass: number
  readonly reason: string
}

export interface ReviewGateOutcome {
  readonly tickResult?: ManagedTicketTickResult
  readonly finalResult: ManagedTicketStageResult
  readonly stageUsage: Usage
  readonly finalEvidence: Record<string, unknown>
  readonly elevatedUnavailable: ReviewUnavailableRecord | null
  readonly reviewScopeDelta: readonly string[]
}

/** 校验并处理 `execute` 阶段输出：提交祖先、返工改动、作用域边界与 commit_policy。 */
export async function validateExecuteStageResult(input: {
  readonly claim: ManagedTicketClaim
  readonly stageId: string
  readonly stageUsage: Usage
  readonly effectiveResult: ManagedTicketStageResult
  readonly result: ManagedTicketStageResult
  readonly evidence: Record<string, unknown>
  readonly after: TicketWorktreeState
  readonly inputCommit: string
  readonly recovery: ExecuteRecovery | null
  readonly pendingVerifyRework: ManagedTicketStageRecord | null
  readonly pendingCiRework: CiReworkHandoff | null
  readonly pendingPrRework: PrReworkHandoff | null
  readonly pendingMergeSyncConflict: MergeSyncConflictHandoff | null
  readonly autoProvenFlakeReverify: boolean
  readonly workflowNode: WorkflowNodeReference | null
  readonly previous: readonly ManagedTicketStageRecord[]
  readonly repoBinding: RepoActionBinding | null
  readonly repoCommitPolicy: RepoCommitPolicy
}): Promise<Result<ExecuteGateOutcome>> {
  const {
    claim,
    stageId,
    stageUsage,
    effectiveResult,
    result,
    evidence,
    after,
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
  } = input
  if (effectiveResult.status !== 'completed' || effectiveResult.commit === undefined) {
    const failed = await failStage(
      claim,
      stageId,
      'STAGE_GATE_FAILED',
      stageUsage,
      true,
      effectiveResult.status !== 'completed'
        ? `execute 结束状态为 ${effectiveResult.status}，未达到 completed`
        : 'execute 输出缺少 commit 字段',
    )
    return failed.ok
      ? ok({
          tickResult: failed.value,
          reconfirmedCommit: false,
          verifyReworkDelta: 0,
          autoExpandExecuteScope: null,
        })
      : failed
  }

  let resolvedCommit = await resolveCommit(claim.task.worktree_path, effectiveResult.commit)
  const confirmedRecovery =
    recovery?.worktreeState === 'committed' && recovery.inputCommit !== recovery.previousInputCommit
  const verifyFailure = pendingVerifyRework
  const reverify = reverifyApproved(recovery, verifyFailure) || autoProvenFlakeReverify
  const ciReworkTargetReady =
    pendingCiRework !== null &&
    (await (async () => {
      const { asRole } = await import('../../fact/db.js')
      const targetRow = (
        await asRole('keel_control', (c) =>
          c.query<{ status: string; head_sha: string }>(
            `SELECT status, head_sha FROM managed_check_target
             WHERE id=$1 OR (task_id=$2 AND head_sha=$3)
             ORDER BY (id=$1) DESC, updated_at DESC LIMIT 1`,
            [pendingCiRework.target_id, claim.task.id, inputCommit],
          ),
        )
      ).rows[0]
      return (
        targetRow !== undefined &&
        targetRow.status === 'READY' &&
        targetRow.head_sha === inputCommit &&
        resolvedCommit === inputCommit
      )
    })())
  const reverifyOnlyObligationDelta =
    verifyFailure === null &&
    !reverify &&
    workflowNode !== null &&
    workflowNode.node_key?.startsWith('delta-repair-r') === true &&
    workflowNode.acceptance.some((item) => item.includes('[OBL-') || item.includes('补验'))
  if (
    resolvedCommit === null ||
    resolvedCommit !== after.head ||
    (resolvedCommit === inputCommit &&
      !confirmedRecovery &&
      !reverify &&
      !ciReworkTargetReady &&
      !reverifyOnlyObligationDelta) ||
    !(await isAncestor(claim.task.worktree_path, inputCommit, resolvedCommit))
  ) {
    const reason =
      resolvedCommit === null
        ? `execute 输出 commit ${effectiveResult.commit} 在工作区中无法解析`
        : resolvedCommit !== after.head
          ? `execute 输出 commit ${resolvedCommit} 与工作区 HEAD ${after.head} 不一致`
          : resolvedCommit === inputCommit
            ? `execute 未产生新提交，HEAD 仍停留在输入提交 ${inputCommit}`
            : `execute 输出 commit ${resolvedCommit} 不是输入提交 ${inputCommit} 的后代`
    const failed = await failStage(claim, stageId, 'STAGE_GATE_FAILED', stageUsage, true, reason)
    return failed.ok
      ? ok({
          tickResult: failed.value,
          reconfirmedCommit: false,
          verifyReworkDelta: 0,
          autoExpandExecuteScope: null,
        })
      : failed
  }

  const reconfirmedCommit = resolvedCommit === inputCommit && (reverify || ciReworkTargetReady)
  let verifyReworkDelta = 0
  if (verifyFailure !== null) {
    const deferred = objectRecord(verifyFailure.evidence)?.code_rework_deferred === true
    if (resolvedCommit !== verifyFailure.input_commit) {
      const repair = await changedFiles(
        claim.task.worktree_path,
        verifyFailure.input_commit,
        resolvedCommit,
      )
      if (!repair.ok) {
        const failed = await failStage(
          claim,
          stageId,
          'WORKSPACE_ERROR',
          stageUsage,
          true,
          repair.error.detail,
        )
        return failed.ok
          ? ok({
              tickResult: failed.value,
              reconfirmedCommit: false,
              verifyReworkDelta: 0,
              autoExpandExecuteScope: null,
            })
          : failed
      }
      if (repair.value.length === 0) {
        const failed = await failStage(
          claim,
          stageId,
          'STAGE_GATE_FAILED',
          stageUsage,
          true,
          'verify 返工提交没有改动',
        )
        return failed.ok
          ? ok({
              tickResult: failed.value,
              reconfirmedCommit: false,
              verifyReworkDelta: 0,
              autoExpandExecuteScope: null,
            })
          : failed
      }
      verifyReworkDelta = Number(deferred)
    } else if (reconfirmedCommit && !deferred && claim.task.rework_count > 0) {
      verifyReworkDelta = -1
    }
  }

  if (pendingCiRework !== null && resolvedCommit !== pendingCiRework.head_sha) {
    const ciRepair = await changedFiles(
      claim.task.worktree_path,
      pendingCiRework.head_sha,
      resolvedCommit,
    )
    if (!ciRepair.ok) {
      const failed = await failStage(
        claim,
        stageId,
        'WORKSPACE_ERROR',
        stageUsage,
        true,
        ciRepair.error.detail,
      )
      return failed.ok
        ? ok({
            tickResult: failed.value,
            reconfirmedCommit: false,
            verifyReworkDelta: 0,
            autoExpandExecuteScope: null,
          })
        : failed
    }
    if (ciRepair.value.length === 0) {
      const failed = await failStage(
        claim,
        stageId,
        'STAGE_GATE_FAILED',
        stageUsage,
        true,
        'CI 返工提交没有改动；空提交不算修复。保留现场，在原 PR/head 核对或重跑 CI，不要再次创建空提交。',
      )
      return failed.ok
        ? ok({
            tickResult: failed.value,
            reconfirmedCommit: false,
            verifyReworkDelta: 0,
            autoExpandExecuteScope: null,
          })
        : failed
    }
  }

  if (pendingPrRework !== null && resolvedCommit !== pendingPrRework.head_sha) {
    const prRepair = await changedFiles(
      claim.task.worktree_path,
      pendingPrRework.head_sha,
      resolvedCommit,
    )
    if (!prRepair.ok) {
      const failed = await failStage(
        claim,
        stageId,
        'WORKSPACE_ERROR',
        stageUsage,
        true,
        prRepair.error.detail,
      )
      return failed.ok
        ? ok({
            tickResult: failed.value,
            reconfirmedCommit: false,
            verifyReworkDelta: 0,
            autoExpandExecuteScope: null,
          })
        : failed
    }
    if (prRepair.value.length === 0) {
      const failed = await failStage(
        claim,
        stageId,
        'STAGE_GATE_FAILED',
        stageUsage,
        true,
        'PR 返工提交没有改动',
      )
      return failed.ok
        ? ok({
            tickResult: failed.value,
            reconfirmedCommit: false,
            verifyReworkDelta: 0,
            autoExpandExecuteScope: null,
          })
        : failed
    }
  }

  if (
    pendingMergeSyncConflict !== null &&
    !(await isAncestor(claim.task.worktree_path, pendingMergeSyncConflict.base_sha, resolvedCommit))
  ) {
    const failed = await failStage(
      claim,
      stageId,
      'STAGE_GATE_FAILED',
      stageUsage,
      true,
      `合并冲突返工尚未合入目标基线提交 ${pendingMergeSyncConflict.base_sha}`,
    )
    return failed.ok
      ? ok({
          tickResult: failed.value,
          reconfirmedCommit: false,
          verifyReworkDelta: 0,
          autoExpandExecuteScope: null,
        })
      : failed
  }

  const pendingIntegrationConflict = integrationConflictForTask(claim.task.handoff)
  if (pendingIntegrationConflict !== null) {
    for (const conflictInput of pendingIntegrationConflict.inputs) {
      if (!(await isAncestor(claim.task.worktree_path, conflictInput.commit_sha, resolvedCommit))) {
        const failed = await failStage(
          claim,
          stageId,
          'STAGE_GATE_FAILED',
          stageUsage,
          true,
          `冲突修复提交 ${resolvedCommit} 未合入并行依赖节点 ${conflictInput.node_key} 的提交 ${conflictInput.commit_sha}（禁止丢弃任一侧提交）`,
        )
        return failed.ok
          ? ok({
              tickResult: failed.value,
              reconfirmedCommit: false,
              verifyReworkDelta: 0,
              autoExpandExecuteScope: null,
            })
          : failed
      }
    }
    const baselineAnchor = await readLiveConflictBaselineAnchor(
      claim.task.handoff,
      workflowNode,
      claim.task.id,
    )
    const requiredAnchor = baselineAnchor.syncedBaseCommit ?? baselineAnchor.workflowBaselineCommit
    if (
      requiredAnchor !== undefined &&
      requiredAnchor !== claim.task.baseline_commit &&
      !(await isAncestor(claim.task.worktree_path, requiredAnchor, resolvedCommit))
    ) {
      const failed = await failStage(
        claim,
        stageId,
        'STAGE_GATE_FAILED',
        stageUsage,
        true,
        `冲突修复提交 ${resolvedCommit} 尚未合入已前移的工作流基线 ${requiredAnchor}`,
      )
      return failed.ok
        ? ok({
            tickResult: failed.value,
            reconfirmedCommit: false,
            verifyReworkDelta: 0,
            autoExpandExecuteScope: null,
          })
        : failed
    }
  }

  let autoExpandExecuteScope: {
    readonly paths: readonly string[]
    readonly reason: string
  } | null = null
  const deltaForGitignore = await computeTaskEffectiveBranchDelta(
    claim.task.worktree_path,
    claim.task,
    after.head,
    { baseBranch: repoBinding?.default_branch ?? null },
  )
  if (!deltaForGitignore.ok) {
    const failed = await failStage(
      claim,
      stageId,
      'WORKSPACE_ERROR',
      stageUsage,
      true,
      deltaForGitignore.error.detail,
    )
    return failed.ok
      ? ok({
          tickResult: failed.value,
          reconfirmedCommit: false,
          verifyReworkDelta: 0,
          autoExpandExecuteScope: null,
        })
      : failed
  }
  // 禁止使用 `git add -f` 强行提交被 `.gitignore` 忽略的新增文件（单票与工作流均 fail-closed，#686-18 / #687-2）
  const addedRes = await addedFilesBetween(
    claim.task.worktree_path,
    deltaForGitignore.value.effectiveBaseSha,
    after.head,
  )
  if (!addedRes.ok) {
    const failed = await failStage(
      claim,
      stageId,
      'WORKSPACE_ERROR',
      stageUsage,
      true,
      `GITIGNORED_CHECK_FAILED: 无法检查新增文件列表：${addedRes.error.detail}`,
    )
    return failed.ok
      ? ok({
          tickResult: failed.value,
          reconfirmedCommit: false,
          verifyReworkDelta: 0,
          autoExpandExecuteScope: null,
        })
      : failed
  }
  if (addedRes.value.length > 0) {
    const deltaChangedSet = new Set(deltaForGitignore.value.changedFiles)
    const addedOwnFiles = addedRes.value.filter((f) => deltaChangedSet.has(f))
    if (addedOwnFiles.length > 0) {
      const ignoredRes = await findGitIgnoredPaths(claim.task.worktree_path, addedOwnFiles)
      if (!ignoredRes.ok) {
        const failed = await failStage(
          claim,
          stageId,
          'WORKSPACE_ERROR',
          stageUsage,
          true,
          `GITIGNORED_CHECK_FAILED: 无法校验 .gitignore 状态：${ignoredRes.error.detail}`,
        )
        return failed.ok
          ? ok({
              tickResult: failed.value,
              reconfirmedCommit: false,
              verifyReworkDelta: 0,
              autoExpandExecuteScope: null,
            })
          : failed
      }
      if (ignoredRes.value.size > 0) {
        const forbidden = [...ignoredRes.value].sort()
        const failed = await failStage(
          claim,
          stageId,
          'STAGE_GATE_FAILED',
          stageUsage,
          true,
          `GITIGNORED_FILE_FORBIDDEN: 禁止使用 git add -f 强行提交被 .gitignore 忽略的新增文件：${forbidden.join(', ')}`,
        )
        return failed.ok
          ? ok({
              tickResult: failed.value,
              reconfirmedCommit: false,
              verifyReworkDelta: 0,
              autoExpandExecuteScope: null,
            })
          : failed
      }
    }
  }
  if (workflowNode !== null) {
    const delta = deltaForGitignore
    const security = await inspectChangedPathsSecurity(
      claim.task.worktree_path,
      delta.value.changedFiles,
      after.head,
    )
    if (!security.ok) {
      const failed = await failStage(
        claim,
        stageId,
        'SCOPE_VIOLATION',
        stageUsage,
        true,
        security.error.detail,
      )
      return failed.ok
        ? ok({
            tickResult: failed.value,
            reconfirmedCommit: false,
            verifyReworkDelta: 0,
            autoExpandExecuteScope: null,
          })
        : failed
    }
    const effectiveChangedPaths = security.value.effectivePaths
    const outside = effectiveChangedPaths.filter(
      (path) => !workflowNode.scope_paths.some((scope) => scopeAllows(scope, path)),
    )
    if (outside.length > 0) {
      const reviewFindingPaths = extractPriorReviewFindingPaths(
        previous,
        claim.task.worktree_path,
        workflowNode.scope_paths,
      )
      const protectedPatterns = effectiveProtectedPaths(repoBinding?.protected_paths)
      const allWithinWorkflow = outside.every((path) =>
        workflowNode.workflow_scope_paths.some((wfScope) => scopeAllows(wfScope, path)),
      )
      const hitsProtected = outside.some((path) =>
        protectedPatterns.some((pattern) => matchesProtectedPath(path, pattern)),
      )
      const allAllowableAutoExpand =
        allWithinWorkflow &&
        !hitsProtected &&
        outside.every(
          (path) =>
            isSupportingOnlyPath(path) || reviewFindingPaths.some((ref) => scopeAllows(ref, path)),
        )
      const authorityVerdict = allAllowableAutoExpand
        ? null
        : await asRole('keel_control', (c) =>
            evaluateAutoScopeExpansionAuthorizationInTx(c, {
              task: claim.task,
              workflowNode,
              repoBinding,
              candidatePaths: effectiveChangedPaths,
              now: new Date().toISOString(),
            }),
          )
      if (allAllowableAutoExpand || authorityVerdict?.allowed === true) {
        autoExpandExecuteScope = {
          paths: outside,
          reason: allAllowableAutoExpand
            ? outside.every((path) => isSupportingOnlyPath(path))
              ? 'supporting_only_auto_expand'
              : 'review_finding_auto_expand'
            : (authorityVerdict?.reason ?? 'delegated_policy_auto_expand'),
        }
      } else {
        const failed = await failStage(
          claim,
          stageId,
          'SCOPE_VIOLATION',
          stageUsage,
          true,
          formatScopeViolationDetail({
            context: 'execute 阶段改动',
            taskId: claim.task.id,
            allowedScopes: workflowNode.scope_paths,
            workflowScopes: workflowNode.workflow_scope_paths,
            outside,
            suggestAdoptCommit: true,
            reviewFindingPaths,
          }),
        )
        return failed.ok
          ? ok({
              tickResult: failed.value,
              reconfirmedCommit: false,
              verifyReworkDelta: 0,
              autoExpandExecuteScope: null,
            })
          : failed
      }
    }
  }

  let normalizedHead: ExecuteGateOutcome['normalizedHead']
  if (repoBinding?.commit_policy_error != null) {
    const failed = await failStage(
      claim,
      stageId,
      'SCHEMA_VIOLATION',
      stageUsage,
      true,
      `repo commit_policy 语义配置无效：${repoBinding.commit_policy_error}`,
    )
    return failed.ok
      ? ok({
          tickResult: failed.value,
          reconfirmedCommit: false,
          verifyReworkDelta: 0,
          autoExpandExecuteScope: null,
        })
      : failed
  }
  if (Object.keys(repoCommitPolicy).length > 0 && !reconfirmedCommit) {
    const commitBase = recovery?.previousInputCommit ?? inputCommit
    const commits = await listCommitsInRange(claim.task.worktree_path, commitBase, resolvedCommit)
    if (!commits.ok) {
      const failed = await failStage(
        claim,
        stageId,
        commits.error.kind,
        stageUsage,
        true,
        commits.error.detail,
      )
      return failed.ok
        ? ok({
            tickResult: failed.value,
            reconfirmedCommit: false,
            verifyReworkDelta: 0,
            autoExpandExecuteScope: null,
          })
        : failed
    }
    let policyCheck = validateManagedCommitList(repoCommitPolicy, commits.value)
    if (!policyCheck.ok) {
      const repaired = await tryAutoNormalizeBranchCommitsMetadata({
        worktreePath: claim.task.worktree_path,
        baseCommit: commitBase,
        headCommit: resolvedCommit,
        policy: repoCommitPolicy,
        commits: commits.value,
        defaultScope: repoBinding?.default_scope_paths?.[0] ?? null,
      })
      if (repaired.ok && repaired.value.repaired) {
        const previousHeadSha = resolvedCommit
        resolvedCommit = repaired.value.newHeadSha
        normalizedHead = {
          previousHeadSha,
          newHeadSha: repaired.value.newHeadSha,
          treeSha: repaired.value.treeSha,
          repairs: repaired.value.repairs,
        }
        await asRole('keel_control', (c) =>
          ticketEvent(c, claim.task.id, 'ManagedTicketCommitMetadataNormalized', {
            stageId,
            previousHeadSha,
            newHeadSha: repaired.value.repaired ? repaired.value.newHeadSha : resolvedCommit,
            treeSha: repaired.value.repaired ? repaired.value.treeSha : null,
            repairs: repaired.value.repaired ? repaired.value.repairs : [],
          }),
        )
        const reloaded = await listCommitsInRange(
          claim.task.worktree_path,
          commitBase,
          resolvedCommit,
        )
        if (reloaded.ok) {
          policyCheck = validateManagedCommitList(repoCommitPolicy, reloaded.value)
        }
      }
    }
    if (!policyCheck.ok) {
      const autonomyCaps = resolveAutonomyRuntimeCapabilities(repoBinding?.autonomy_preset)
      const commitPolicySig = sha256CanonicalJson({
        commits: commits.value.map((entry) => `${entry.subject}\n${entry.body}`.trim()),
        detail: policyCheck.error.detail,
      })
      const priorCommitPolicy = [...previous]
        .reverse()
        .find((record) => record.error === 'COMMIT_POLICY_VIOLATION')
      const repeatedCommitPolicy =
        priorCommitPolicy !== undefined &&
        objectRecord(priorCommitPolicy.evidence)?.commit_policy_signature === commitPolicySig
      const canReworkCommitPolicy = autonomyCaps.autoReworkAndRootRecovery
        ? !repeatedCommitPolicy && claim.attempt < claim.task.max_attempts
        : claim.task.rework_count < MANAGED_TICKET_REWORK_LIMIT &&
          claim.attempt + 1 < claim.task.max_attempts
      if (canReworkCommitPolicy) {
        const handoffPatch = buildReworkHandoffPatch(
          {
            kind: 'commit_policy',
            base_sha: inputCommit,
            head_sha: resolvedCommit,
            round: claim.task.rework_count + 1,
            limit: MANAGED_TICKET_REWORK_LIMIT,
            feedback_facts: {
              reset_base: inputCommit,
              rejected_head: resolvedCommit,
              detail: policyCheck.error.detail,
            },
          },
          {
            commit_policy_rework: {
              reset_base: inputCommit,
              rejected_head: resolvedCommit,
              detail: policyCheck.error.detail,
            },
          },
        )
        const stageEvidence = { ...evidence, commit_policy_signature: commitPolicySig }
        const persisted = await withManagedTicketClaim(claim, async (c) => {
          if (autonomyCaps.autoReworkAndRootRecovery) {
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
                 usage=$7::jsonb,error='COMMIT_POLICY_VIOLATION',ended_at=now()
             WHERE id=$1`,
            [
              stageId,
              resolvedCommit,
              sha256CanonicalJson(result),
              sha256CanonicalJson(stageEvidence),
              JSON.stringify(result),
              JSON.stringify(stageEvidence),
              JSON.stringify(stageUsage),
            ],
          )
          assertManagedTicketStatusTransition(claim.task.status, 'READY', 'AdvanceStage')
          await c.query(
            `UPDATE managed_ticket_task
             SET status='READY',current_stage='execute',rework_count=rework_count+1,
                 max_attempts=CASE WHEN $4::boolean AND max_attempts >= 12 THEN GREATEST(max_attempts, attempts + 4) ELSE max_attempts END,
                 lease_token=NULL,lease_until=NULL,last_error=$2,
                 handoff=COALESCE(handoff,'{}'::jsonb) || $3::jsonb,
                 updated_at=now()
             WHERE id=$1`,
            [
              claim.task.id,
              `COMMIT_POLICY_VIOLATION: ${policyCheck.error.detail}`,
              JSON.stringify(handoffPatch),
              autonomyCaps.autoExtendAttempts,
            ],
          )
          await ticketEvent(c, claim.task.id, 'ManagedTicketReworkRequested', {
            stageId,
            stage: 'execute',
            reason: 'commit_policy_violation',
            detail: policyCheck.error.detail,
            reworkCount: claim.task.rework_count + 1,
          })
          return { paused: false as const }
        })
        if (!persisted.ok) return persisted
        if (persisted.value.paused) {
          const failed = await failStage(
            claim,
            stageId,
            persisted.value.code,
            stageUsage,
            true,
            persisted.value.detail,
          )
          return failed.ok
            ? ok({
                tickResult: failed.value,
                reconfirmedCommit: false,
                verifyReworkDelta: 0,
                autoExpandExecuteScope: null,
              })
            : failed
        }
        return ok({
          tickResult: { taskId: claim.task.id, status: 'READY', stage: 'execute' },
          reconfirmedCommit: false,
          verifyReworkDelta: 0,
          autoExpandExecuteScope: null,
        })
      }
      const failed = await failStage(
        claim,
        stageId,
        'COMMIT_POLICY_VIOLATION',
        stageUsage,
        true,
        policyCheck.error.detail,
      )
      return failed.ok
        ? ok({
            tickResult: failed.value,
            reconfirmedCommit: false,
            verifyReworkDelta: 0,
            autoExpandExecuteScope: null,
          })
        : failed
    }
  }

  if (!reconfirmedCommit && resolvedCommit !== inputCommit) {
    // 沿 --first-parent 仅检查本分支新增提交与冲突解决块的 unified diff，避免 merge main 带入既有 skipif 误报
    const deltaRes = await computeTaskEffectiveBranchDelta(
      claim.task.worktree_path,
      claim.task,
      resolvedCommit,
      {
        extraCandidateBaseShas: [recovery?.previousInputCommit ?? inputCommit],
        baseBranch: repoBinding?.default_branch ?? null,
        includeUnifiedDiff: true,
      },
    )
    if (deltaRes.ok && deltaRes.value.unifiedDiffForTestGate !== '') {
      const weakening = detectTestWeakeningInDiff(deltaRes.value.unifiedDiffForTestGate)
      if (weakening.weakened) {
        const failed = await failStage(
          claim,
          stageId,
          'STAGE_GATE_FAILED',
          stageUsage,
          true,
          formatTestWeakeningDetail(weakening),
        )
        return failed.ok
          ? ok({
              tickResult: failed.value,
              reconfirmedCommit: false,
              verifyReworkDelta: 0,
              autoExpandExecuteScope: null,
            })
          : failed
      }
    }
  }

  return ok({
    reconfirmedCommit,
    ...(ciReworkTargetReady ? { clearCiRework: true } : {}),
    verifyReworkDelta,
    autoExpandExecuteScope,
    ...(normalizedHead === undefined ? {} : { normalizedHead }),
  })
}

/** 校验并处理 `review` 阶段输出（含红线加审 multi-pass 调度与 `review_gate` 证据）。 */
export async function validateReviewStageResult(input: {
  readonly stageWorker: ManagedTicketStageWorker
  readonly stageInput: ManagedTicketStageInput
  readonly claim: ManagedTicketClaim
  readonly ticketPackage: JstackTicketPackage
  readonly stageId: string
  readonly initialUsage: Usage
  readonly initialResult: ManagedTicketStageResult
  readonly evidence: Record<string, unknown>
  readonly after: TicketWorktreeState
  readonly inputCommit: string
  readonly plan: ManagedTicketToolPlan
  readonly recovery: ExecuteRecovery | null
  readonly verification: ProjectVerificationBinding | null
  readonly paths: readonly string[]
  readonly changedDiffDigest: string
  readonly repoBinding: RepoActionBinding | null
  readonly workflowNode: WorkflowNodeReference | null
  readonly elevatedSnapshot: RepoElevatedReviewPolicy
  readonly contextId: string
}): Promise<Result<ReviewGateOutcome>> {
  const {
    stageWorker,
    stageInput,
    claim,
    ticketPackage,
    stageId,
    evidence,
    after,
    inputCommit,
    plan,
    recovery,
    verification,
    paths,
    changedDiffDigest,
    repoBinding,
    workflowNode,
    elevatedSnapshot,
    contextId,
  } = input
  let stageUsage = input.initialUsage
  let finalResult = input.initialResult
  let elevatedGate: Record<string, unknown> | null = null
  let elevatedUnavailable: ReviewUnavailableRecord | null = null

  if (finalResult.review === undefined) {
    const failed = await failStage(
      claim,
      stageId,
      'REVIEW_EVIDENCE_MISSING',
      stageUsage,
      true,
      'review 输出缺少 review 结构化字段',
    )
    return failed.ok
      ? ok({
          tickResult: failed.value,
          finalResult,
          stageUsage,
          finalEvidence: evidence,
          elevatedUnavailable,
          reviewScopeDelta: [],
        })
      : failed
  }

  let commitRefNormalizations: ReturnType<
    typeof normalizeStageResultCommitRefsForCleanHead
  >['normalizations'] = []
  if (after.clean && after.head === inputCommit) {
    const normalizedRefs = normalizeStageResultCommitRefsForCleanHead(finalResult, inputCommit)
    if (normalizedRefs.normalizations.length > 0) {
      finalResult = normalizedRefs.result
      commitRefNormalizations = normalizedRefs.normalizations
    }
  }
  const activeReview = finalResult.review
  if (activeReview === undefined) {
    const failed = await failStage(
      claim,
      stageId,
      'REVIEW_EVIDENCE_MISSING',
      stageUsage,
      true,
      'review 输出缺少 review 结构化字段',
    )
    return failed.ok
      ? ok({
          tickResult: failed.value,
          finalResult,
          stageUsage,
          finalEvidence: evidence,
          elevatedUnavailable,
          reviewScopeDelta: [],
        })
      : failed
  }

  const reviewedCommit = await resolveCommit(claim.task.worktree_path, activeReview.reviewed_commit)
  if (reviewedCommit !== after.head) {
    // 若工作树实际干净且仍停留在 inputCommit（零漂移），模型误填了其他合法 40 位旧 SHA：
    // 同一 (stage='review', input_commit) 允许自动触发 1 次协议重审，第二次仍错才暂停。
    const canRetryWrongReviewCommitOnce =
      after.clean &&
      after.head === inputCommit &&
      claim.attempt < claim.task.max_attempts &&
      !(await asRole('keel_control', async (c) => {
        const prior = await c.query<{ exists: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM managed_ticket_stage
             WHERE task_id=$1 AND stage='review' AND input_commit=$2
               AND status='FAILED' AND error='STALE_EVIDENCE' AND id <> $3
           ) AS exists`,
          [claim.task.id, inputCommit, stageId],
        )
        return prior.rows[0]?.exists === true
      }))
    const failed = await failStage(
      claim,
      stageId,
      'STALE_EVIDENCE',
      stageUsage,
      !canRetryWrongReviewCommitOnce,
      `review 审阅提交（${activeReview.reviewed_commit}）与工作区 HEAD（${after.head}）不一致`,
    )
    return failed.ok
      ? ok({
          tickResult: failed.value,
          finalResult,
          stageUsage,
          finalEvidence: evidence,
          elevatedUnavailable,
          reviewScopeDelta: [],
        })
      : failed
  }
  if (activeReview.diff_digest !== changedDiffDigest) {
    const failed = await failStage(
      claim,
      stageId,
      'STALE_EVIDENCE',
      stageUsage,
      true,
      'review 的 diff_digest 与当前提交不一致',
    )
    return failed.ok
      ? ok({
          tickResult: failed.value,
          finalResult,
          stageUsage,
          finalEvidence: evidence,
          elevatedUnavailable,
          reviewScopeDelta: [],
        })
      : failed
  }

  const open = activeReview.findings.filter((finding) => finding.disposition === 'open')
  if (finalResult.status === 'rework') {
    if (open.length === 0) {
      const failed = await failStage(
        claim,
        stageId,
        'REVIEW_EVIDENCE_MISSING',
        stageUsage,
        true,
        'review 返回 rework 但缺少 open finding',
      )
      return failed.ok
        ? ok({
            tickResult: failed.value,
            finalResult,
            stageUsage,
            finalEvidence: evidence,
            elevatedUnavailable,
            reviewScopeDelta: [],
          })
        : failed
    }
  } else if (finalResult.status === 'completed') {
    const reviewIntegrationConflict = integrationConflictForTask(claim.task.handoff)
    if (reviewIntegrationConflict !== null) {
      for (const conflictInput of reviewIntegrationConflict.inputs) {
        if (!(await isAncestor(claim.task.worktree_path, conflictInput.commit_sha, after.head))) {
          const failed = await failStage(
            claim,
            stageId,
            'STAGE_GATE_FAILED',
            stageUsage,
            true,
            `review 目标提交 ${after.head} 未包含冲突输入节点 ${conflictInput.node_key} 的提交 ${conflictInput.commit_sha}`,
          )
          return failed.ok
            ? ok({
                tickResult: failed.value,
                finalResult,
                stageUsage,
                finalEvidence: evidence,
                elevatedUnavailable,
                reviewScopeDelta: [],
              })
            : failed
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
        const failed = await failStage(
          claim,
          stageId,
          'STALE_EVIDENCE',
          stageUsage,
          true,
          `工作流基线已前移至 ${requiredAnchor.slice(0, 7)}，review 目标提交 ${after.head.slice(0, 7)} 未包含最新基线，禁止复用旧结果`,
        )
        return failed.ok
          ? ok({
              tickResult: failed.value,
              finalResult,
              stageUsage,
              finalEvidence: evidence,
              elevatedUnavailable,
              reviewScopeDelta: [],
            })
          : failed
      }
    }
    if (open.length > 0) {
      const failed = await failStage(
        claim,
        stageId,
        'REVIEW_FINDINGS_OPEN',
        stageUsage,
        true,
        `review 返回 completed 但仍有 ${open.length} 条 open finding`,
      )
      return failed.ok
        ? ok({
            tickResult: failed.value,
            finalResult,
            stageUsage,
            finalEvidence: evidence,
            elevatedUnavailable,
            reviewScopeDelta: [],
          })
        : failed
    }
    if (after.head !== inputCommit) {
      const failed = await failStage(
        claim,
        stageId,
        'STALE_EVIDENCE',
        stageUsage,
        true,
        `review 期间工作区 HEAD（${after.head}）偏离输入提交（${inputCommit}）`,
      )
      return failed.ok
        ? ok({
            tickResult: failed.value,
            finalResult,
            stageUsage,
            finalEvidence: evidence,
            elevatedUnavailable,
            reviewScopeDelta: [],
          })
        : failed
    }

    const deltaForGovernance = await computeTaskEffectiveBranchDelta(
      claim.task.worktree_path,
      claim.task,
      after.head,
      { baseBranch: repoBinding?.default_branch ?? null },
    )
    if (!deltaForGovernance.ok) {
      const failed = await failStage(
        claim,
        stageId,
        deltaForGovernance.error.kind,
        stageUsage,
        true,
        deltaForGovernance.error.detail,
      )
      return failed.ok
        ? ok({
            tickResult: failed.value,
            finalResult,
            stageUsage,
            finalEvidence: evidence,
            elevatedUnavailable,
            reviewScopeDelta: [],
          })
        : failed
    }

    const governance = evaluateMergeGovernance({
      changedFiles: deltaForGovernance.value.changedFiles,
      ...(repoBinding?.autonomy_preset === undefined
        ? {}
        : { autonomyPreset: repoBinding.autonomy_preset }),
      redline: {
        protectedPaths: repoBinding?.protected_paths ?? null,
        maxAutoMergeFiles: repoBinding?.max_auto_merge_files ?? DEFAULT_MAX_AUTO_MERGE_FILES,
      },
      elevated: elevatedSnapshot,
    })
    if (governance.tier === 'elevated') {
      const passContextIds: string[] = []
      const passExecutionIds: string[] = []
      for (let pass = 1; pass <= governance.passes; pass++) {
        if (stageInput.signal?.aborted) {
          elevatedUnavailable = {
            head_sha: after.head,
            profile: governance.profile,
            pass,
            reason: '控制代次或租约状态已变更，撤回加审 pass',
          }
          break
        }
        const elevatedContext = await asRole('keel_control', (c) =>
          buildTicketContext(
            c,
            claim,
            ticketPackage,
            'review',
            inputCommit,
            plan,
            recovery,
            null,
            verification,
            paths,
            {
              pass,
              totalPasses: governance.passes,
              profile: governance.profile,
              matchedFiles: governance.matchedFiles,
            },
          ),
        )
        const elevatedPassExecutionId =
          stageInput.execution === undefined
            ? undefined
            : computeCanonicalExecutionId({
                workflowId: stageInput.execution.workflow_id,
                ticketId: stageInput.execution.ticket_id,
                taskId: claim.task.id,
                stage: 'review',
                stageId,
                attempt: stageInput.execution.attempt,
                controlGeneration: stageInput.execution.control_generation,
                leaseToken: stageInput.execution.lease_token,
                packageDigest: stageInput.execution.package_digest,
                policyDigest: stageInput.execution.policy_digest,
                inputCommit,
                harnessId: plan.harness,
                elevatedPass: pass,
              })
        let elevatedOutcome: Awaited<ReturnType<ManagedTicketStageWorker['run']>> | null = null
        let elevatedThrown: string | null = null
        for (let elevatedAttempt = 1; elevatedAttempt <= 2; elevatedAttempt++) {
          if (stageInput.signal?.aborted) {
            elevatedThrown = '控制代次或租约状态已变更，撤回加审尝试'
            break
          }
          elevatedThrown = null
          try {
            elevatedOutcome = await stageWorker.run({
              ...stageInput,
              resume_session_ref: undefined,
              attempt_id:
                elevatedAttempt === 1
                  ? `${stageId}:elevated:${pass}`
                  : `${stageId}:elevated:${pass}:retry-${elevatedAttempt - 1}`,
              context: elevatedContext,
              model_profile_override: governance.profile,
              ...(stageInput.execution === undefined || elevatedPassExecutionId === undefined
                ? {}
                : {
                    execution: {
                      ...stageInput.execution,
                      stage_id: `${stageId}:elevated:${pass}`,
                      execution_id: elevatedPassExecutionId,
                    },
                  }),
            })
          } catch (error) {
            elevatedThrown = error instanceof Error ? error.message : '加审执行异常'
            if (elevatedAttempt === 1) continue
            break
          }
          stageUsage = combineVerificationUsage(
            stageUsage,
            elevatedOutcome.ok ? elevatedOutcome.value.usage : elevatedOutcome.usage,
          )
          if (
            !elevatedOutcome.ok &&
            elevatedAttempt === 1 &&
            ['HARNESS_UNAVAILABLE', 'RUN_TIMEOUT'].includes(elevatedOutcome.error.kind)
          ) {
            continue
          }
          break
        }
        if (elevatedThrown !== null || elevatedOutcome === null) {
          elevatedUnavailable = {
            head_sha: after.head,
            profile: governance.profile,
            pass,
            reason: elevatedThrown ?? '加审执行异常',
          }
          break
        }
        if (!elevatedOutcome.ok) {
          elevatedUnavailable = {
            head_sha: after.head,
            profile: governance.profile,
            pass,
            reason: elevatedOutcome.error.detail,
          }
          break
        }
        const elevatedParsed = validateTicketStageResult(elevatedOutcome.value.output)
        if (!elevatedParsed.ok) {
          elevatedUnavailable = {
            head_sha: after.head,
            profile: governance.profile,
            pass,
            reason: elevatedParsed.error.detail,
          }
          break
        }
        if (elevatedParsed.value.stage !== 'review' || elevatedParsed.value.review === undefined) {
          elevatedUnavailable = {
            head_sha: after.head,
            profile: governance.profile,
            pass,
            reason: '加审输出缺少 review 结果',
          }
          break
        }
        const normalizedElevated =
          after.clean && after.head === inputCommit
            ? normalizeStageResultCommitRefsForCleanHead(elevatedParsed.value, inputCommit).result
            : elevatedParsed.value
        const elevatedReviewBody = normalizedElevated.review ?? elevatedParsed.value.review
        const elevatedReviewedCommit = await resolveCommit(
          claim.task.worktree_path,
          elevatedReviewBody.reviewed_commit,
        )
        if (
          elevatedReviewedCommit !== after.head ||
          elevatedReviewBody.diff_digest !== changedDiffDigest
        ) {
          elevatedUnavailable = {
            head_sha: after.head,
            profile: governance.profile,
            pass,
            reason: '加审输出的 reviewed_commit 或 diff_digest 与当前提交不一致',
          }
          break
        }
        const elevatedOpen = elevatedReviewBody.findings.filter(
          (finding) => finding.disposition === 'open',
        )
        if (normalizedElevated.status === 'rework') {
          if (elevatedOpen.length === 0) {
            elevatedUnavailable = {
              head_sha: after.head,
              profile: governance.profile,
              pass,
              reason: '加审返回 rework 但缺少 open finding',
            }
            break
          }
          finalResult = {
            ...normalizedElevated,
            summary: `加审（${governance.profile} 第 ${pass}/${governance.passes} 遍）发现 ${elevatedOpen.length} 条问题：${normalizedElevated.summary}`,
          }
          break
        }
        if (normalizedElevated.status !== 'completed' || elevatedOpen.length > 0) {
          elevatedUnavailable = {
            head_sha: after.head,
            profile: governance.profile,
            pass,
            reason:
              elevatedOpen.length > 0
                ? '加审返回 completed 但仍有 open finding'
                : `加审返回非预期状态 ${normalizedElevated.status}`,
          }
          break
        }
        passContextIds.push(elevatedContext.context_id)
        if (elevatedPassExecutionId !== undefined) passExecutionIds.push(elevatedPassExecutionId)
      }
      if (finalResult.status === 'completed' && elevatedUnavailable === null) {
        elevatedGate = {
          profile: governance.profile,
          required_passes: governance.passes,
          completed_passes: governance.passes,
          pass_context_ids: passContextIds,
          ...(passExecutionIds.length > 0 ? { pass_execution_ids: passExecutionIds } : {}),
          matched_files: [...governance.matchedFiles],
          reviewed_commit: after.head,
          diff_digest: changedDiffDigest,
          open_findings: 0,
        }
      }
    }
  } else {
    const failed = await failStage(
      claim,
      stageId,
      'STAGE_GATE_FAILED',
      stageUsage,
      true,
      `review 结束状态为 ${finalResult.status}，未达到 completed 或 rework`,
    )
    return failed.ok
      ? ok({
          tickResult: failed.value,
          finalResult,
          stageUsage,
          finalEvidence: evidence,
          elevatedUnavailable,
          reviewScopeDelta: [],
        })
      : failed
  }

  const rework = finalResult.status === 'rework'
  const reviewOutput = finalResult.review
  let validatedObligationEv:
    | {
        readonly ledger_revision: number
        readonly items: readonly {
          readonly obligationId: string
          readonly basis: string
          readonly checkCommands?: readonly string[]
        }[]
      }
    | undefined
  if (!rework && finalResult.obligation_verifications !== undefined) {
    const snapshot = extractStageObligationSnapshot(stageInput.context)
    const checkedObl = await validateStageObligationVerifications({
      stage: 'review',
      result: finalResult,
      afterHead: after.head,
      worktreePath: claim.task.worktree_path,
      projectResults: null,
      snapshot,
      openReviewFindingsCount: openFindingEntries(finalResult).length,
      ...(workflowNode === null ? {} : { scopePaths: workflowNode.scope_paths }),
      ...(repoBinding?.deliverable_path_gate === undefined
        ? {}
        : { deliverablePathGate: repoBinding.deliverable_path_gate }),
    })
    if (!checkedObl.ok) {
      const priorFormatError =
        checkedObl.error.kind === 'PROTOCOL_ERROR' &&
        (await asRole('keel_control', async (c) => {
          const r = await c.query<{ exists: boolean }>(
            `SELECT EXISTS (
               SELECT 1 FROM managed_ticket_stage
               WHERE task_id=$1 AND stage='review' AND input_commit=$2
                 AND status='FAILED' AND error='PROTOCOL_ERROR' AND id <> $3
             ) AS exists`,
            [claim.task.id, inputCommit, stageId],
          )
          return r.rows[0]?.exists === true
        }))
      const shouldPause = checkedObl.error.kind === 'PROTOCOL_ERROR' ? priorFormatError : true
      const failed = await failStage(
        claim,
        stageId,
        checkedObl.error.kind,
        stageUsage,
        shouldPause,
        checkedObl.error.detail,
      )
      return failed.ok
        ? ok({
            tickResult: failed.value,
            finalResult,
            stageUsage,
            finalEvidence: evidence,
            elevatedUnavailable,
            reviewScopeDelta: [],
          })
        : failed
    }
    if (checkedObl.value.satisfied.length > 0) {
      validatedObligationEv = {
        ledger_revision: snapshot.ledgerRevision ?? 1,
        items: checkedObl.value.satisfied,
      }
    }
  }
  const finalEvidence: Record<string, unknown> =
    !rework && reviewOutput !== undefined
      ? await (async () => {
          const syncRecord = objectRecord(objectRecord(claim.task.handoff)?.merge_sync)
          const syncExecuteSha =
            typeof syncRecord?.execute_commit_sha === 'string' &&
            /^[a-f0-9]{40}$/.test(syncRecord.execute_commit_sha)
              ? syncRecord.execute_commit_sha
              : null
          const executeHarness = await asRole('keel_control', async (c) => {
            const stageRow = await c.query<{ harness: string | null }>(
              `SELECT evidence->'execution_identity'->>'harness_id' AS harness
               FROM managed_ticket_stage
               WHERE task_id=$1
                 AND stage='execute'
                 AND status IN ('SUCCEEDED','REUSED')
                 AND (output_commit=$2 OR ($3::text IS NOT NULL AND output_commit=$3))
               ORDER BY attempt DESC, started_at DESC
               LIMIT 1`,
              [claim.task.id, after.head, syncExecuteSha],
            )
            if (stageRow.rows[0]?.harness) return stageRow.rows[0].harness
            const latestExecRow = await c.query<{ harness: string | null }>(
              `SELECT evidence->'execution_identity'->>'harness_id' AS harness
               FROM managed_ticket_stage
               WHERE task_id=$1
                 AND stage='execute'
                 AND status IN ('SUCCEEDED','REUSED')
               ORDER BY attempt DESC, started_at DESC
               LIMIT 1`,
              [claim.task.id],
            )
            if (latestExecRow.rows[0]?.harness) return latestExecRow.rows[0].harness
            const row = await c.query<{ harness: string | null }>(
              `SELECT payload->'toolPlan'->>'harness' AS harness
               FROM managed_ticket_event
               WHERE task_id=$1
                 AND type='ManagedTicketStageStarted'
                 AND payload->>'stage'='execute'
               ORDER BY seq DESC
               LIMIT 1`,
              [claim.task.id],
            )
            return row.rows[0]?.harness ?? null
          })
          return {
            ...evidence,
            review_gate: {
              independent_context_id: contextId,
              reviewer_harness: plan.harness,
              author_harness: executeHarness,
              heterogeneous: executeHarness !== null && executeHarness !== plan.harness,
              reviewed_commit: after.head,
              diff_digest: changedDiffDigest,
              open_findings: 0,
              total_findings: reviewOutput.findings.length,
            },
            ...(elevatedGate === null ? {} : { elevated_review_gate: elevatedGate }),
            ...(commitRefNormalizations.length === 0
              ? {}
              : { normalized_commit_refs: commitRefNormalizations }),
            ...(validatedObligationEv === undefined
              ? {}
              : { obligation_verifications: validatedObligationEv }),
          }
        })()
      : commitRefNormalizations.length === 0
        ? evidence
        : { ...evidence, normalized_commit_refs: commitRefNormalizations }
  const reviewScopeDelta =
    rework && workflowNode !== null
      ? filterAutoExpandablePaths(
          extractReviewFindingPaths(
            openFindingEntries(finalResult),
            claim.task.worktree_path,
            workflowNode.scope_paths,
          ),
          workflowNode,
          effectiveProtectedPaths(repoBinding?.protected_paths),
        )
      : []

  return ok({ finalResult, stageUsage, finalEvidence, elevatedUnavailable, reviewScopeDelta })
}
