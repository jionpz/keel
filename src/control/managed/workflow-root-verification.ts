import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { PoolClient } from 'pg'
import {
  type ErrorKind,
  err,
  makeError,
  ok,
  RETRYABLE,
  type Result,
} from '../../contracts/errors.js'
import type {
  ManagedTicketDecisionRunner,
  ManagedTicketStageRecord,
  ManagedWorkflow,
  ManagedWorkflowEvidence,
  ManagedWorkflowNode,
} from '../../contracts/managed.js'
import type {
  ProjectCheckResult,
  ProjectVerificationBinding,
} from '../../contracts/project-verification.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import type { Context, ContextSection } from '../../contracts/types.js'
import { projectCheckEnvironmentMatches } from '../../execution/project-verification.js'
import { asRole } from '../../fact/db.js'
import {
  computeEffectiveBranchDelta,
  resolveEffectiveBaseSha,
} from '../../fact/git-branch-delta.js'
import { fetchMergedBaseIntoWorktree } from '../../fact/git-push.js'
import type {
  JstackRoutePackage,
  JstackRoutePlan,
  TianwenDecision,
} from '../../generated/managed.js'
import { canonicalJson, sha256CanonicalJson } from '../../shared/canonical-json.js'
import { objectRecord } from '../../shared/json-record.js'
import { MANAGED_SKIP_PROJECT_JSTACK_DIRECTIVE } from '../../shared/jstack-session-directive.js'
import { resolveGitRemoteTimeoutMs } from '../../shared/managed-limits.js'
import {
  applicableProjectChecks,
  coversLocalProjectChecks,
  parseProjectVerificationBinding,
  parseRepoVerification,
  projectVerificationDigest,
} from '../../shared/project-verification.js'
import {
  detectTestWeakeningInDiff,
  formatTestWeakeningDetail,
} from '../../shared/test-weakening.js'
import { enqueueManagedWorkflowWriteback } from '../issue-writeback.js'
import { verifyProjectCommit } from '../project-verification.js'
import {
  deriveRepoOwnerBudgetCaps,
  evaluateOwnerBudgetGate,
  REPLAN_DELIVERED_ERROR_PREFIX,
} from './adaptive-rescue-policy.js'
import {
  isAnyPolicyRevocationBlocked,
  readRepoAutonomyCapabilitiesInTx,
  resolveAutonomyRuntimeCapabilities,
} from './autonomy-runtime.js'
import {
  readRepoDelegationPoliciesInTx,
  readRootWorkflowBudgetUsageInTx,
} from './budget-evidence.js'
import { listCheckEvidenceInTx } from './check-store.js'
import { isStopDecisionOption } from './decision-applicability.js'
import { openDecisionRequestForWorkflowRootInTx } from './decision-store.js'
import { isManualPauseError } from './liveness-policy.js'
import type { DecisionOptionLike } from './policy-store.js'
import {
  bindWorkflowPlanObligationsInTx,
  discoverManifestSubappDirs,
  extractExplicitRepoFilePaths,
  findGitIgnoredPaths,
  findMissingDeliverableFiles,
  inferMonorepoSubappPrefixes,
  isAutoRootSatisfiableObligation,
  listCommittedTreeFiles,
  type ObligationEvidenceBinding,
  queryWorkflowObligationLedgerInTx,
  type RequirementObligationView,
  readWorkflowSourceInTx,
  satisfyRootOnlyObligationsInTx,
} from './requirement-obligations.js'
import { routePlanDigest } from './route-protocol.js'
import { readWorkflowSpecSyncGateInTx } from './spec-supplement-sync.js'
import { DEFAULT_TIANWEN_FAILOVER_POLICY } from './tianwen-failover-policy.js'
import { runTianwenDecisionWithFailover } from './tianwen-runner.js'
import {
  addedFilesBetween,
  commitExists,
  getCommitTreeSha,
  inspectTicketWorktree,
  isAncestor,
  probeAndIntegrateDependencyCommits,
} from './ticket-workspace.js'
import { cloneFromManagedSource, repoLocation, workflowSource } from './workflow-archive.js'
import {
  assertManagedWorkflowStatusTransition,
  listWorkflowNodesInTx,
  type ManagedWorkflowClaim,
  releaseWorkflowAndUnarchivedClaimsInTx,
  workflowEvent,
} from './workflow-store.js'

const runExecFile = promisify(execFile)

export const MAX_ROOT_DELTA_ROUNDS = 3
export const MAX_AUTONOMOUS_ROOT_DELTA_ROUNDS = 12
export const MAX_ROOT_VERIFY_TRANSIENT_ATTEMPTS = 6
export const MAX_ROOT_STRATEGY_SWITCHES = 2
export const ROOT_VERIFY_TRANSIENT_PREFIX = 'ROOT_VERIFY_TRANSIENT:'
export const ROOT_VERIFY_NO_PROGRESS_PREFIX = 'ROOT_VERIFY_NO_PROGRESS:'
export const ROOT_DELTA_REPAIR_LIMIT_PREFIX = 'ROOT_DELTA_REPAIR_LIMIT:'
export const ROOT_VERIFY_INFRA_EXHAUSTED_PREFIX = 'ROOT_VERIFY_INFRA_EXHAUSTED:'
export const AUTH_BLOCKED_PREFIX = 'AUTH_BLOCKED:'
const DELTA_NODE_PREFIX = 'delta-repair-r'

export type RootVerificationFailureClass =
  | 'transient_infra'
  | 'code_defect'
  | 'auth_blocked'
  | 'owner_budget_exhausted'
  | 'evidence_invalid'

export interface RootVerifiedObligationItem {
  readonly obligation_id: string
  readonly text: string
  readonly node_key: string
  readonly commit_sha: string
  readonly evidence_digest: string
  readonly ledger_revision: number
}

export interface WorkflowRootVerificationReport {
  readonly status: 'PASSED' | 'FAILED' | 'DEFERRED'
  readonly graph_version: number
  readonly ledger_revision: number
  readonly completion_target: ManagedWorkflow['completion_target']
  readonly integrated_commit: string
  readonly tree_sha?: string
  readonly baseline_commit?: string
  readonly input_commits?: readonly { readonly node_key: string; readonly commit_sha: string }[]
  readonly contract_digest?: string | null
  readonly checks?: readonly ProjectCheckResult[]
  readonly reused_single_node: boolean
  readonly failure_code?: string
  readonly failure_detail?: string
  readonly failure_class?: RootVerificationFailureClass
  readonly progress_fingerprint?: string
  readonly used_repair_rounds?: number
  readonly next_retry_at?: string | null
  readonly responsibility?: string
  readonly next_step?: string
  readonly items: readonly RootVerifiedObligationItem[]
  readonly verified_at: string
}

interface RootVerificationFailureMetadata {
  readonly integratedCommit?: string
  readonly treeSha?: string
  readonly contractDigest?: string | null
  readonly checks?: readonly ProjectCheckResult[]
  readonly conflictFiles?: readonly string[]
  readonly conflictFingerprint?: string
  readonly errorKind?: ErrorKind
  readonly retryable?: boolean
  readonly failureClass?: RootVerificationFailureClass
  readonly progressFingerprint?: string
  readonly missingObligationIds?: readonly string[]
  readonly responsibility?: string
  readonly nextStep?: string
  readonly usedRepairRounds?: number
  readonly nextRetryAt?: string | null
}

export type RootIntegrationVerifyHook = (input: {
  readonly workflow: ManagedWorkflow
  readonly nodes: readonly ManagedWorkflowNode[]
  readonly workspacePath: string
  readonly integratedCommit: string
}) => Promise<Result<void>>

export interface RootVerificationPrecheckSnapshot {
  readonly graphVersion: number
  readonly ledgerRevision: number
  readonly completionTarget: ManagedWorkflow['completion_target']
  readonly nodeSnapshots: Readonly<
    Record<
      string,
      {
        readonly outputCommit: string | null
        readonly archiveDigest: string | null
        readonly verifyDigest: string | null
        readonly reviewDigest: string | null
      }
    >
  >
}

export type RootDeliveryReconcileResult =
  | {
      readonly kind: 'passed'
      readonly report: WorkflowRootVerificationReport
      readonly alreadySettled?: boolean
      readonly precheckSnapshot?: RootVerificationPrecheckSnapshot
    }
  | {
      readonly kind: 'delta_spawned'
      readonly newGraphVersion: number
      readonly deltaNodeKey: string
      readonly failureCode: string
      readonly failureDetail: string
    }
  | {
      readonly kind: 'deferred_backoff'
      readonly code: 'ROOT_VERIFY_TRANSIENT'
      readonly detail: string
      readonly retryAfter: string
      readonly attempt: number
      readonly backoffSeconds: number
      readonly integratedCommit: string
      readonly errorKind: ErrorKind
      readonly usedRepairRounds: number
    }
  | { readonly kind: 'blocked'; readonly code: string; readonly detail: string }

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function resolveNodeArchiveEvidence(
  node: ManagedWorkflowNode,
  validEvidence: readonly ManagedWorkflowEvidence[],
): ManagedWorkflowEvidence | undefined {
  const byNodeId = validEvidence.filter((ev) => ev.stage === 'archive' && ev.node_id === node.id)
  if (byNodeId.length > 0) return byNodeId.at(-1)
  const byNodeKey = validEvidence.filter((ev) => {
    if (ev.stage !== 'archive') return false
    const evObj = objectRecord(ev.evidence)
    return evObj?.node_key === node.node_key
  })
  return byNodeKey.at(-1)
}

function resolveStageEvidenceForArchive(
  archiveEv: ManagedWorkflowEvidence,
  stage: 'verify' | 'review',
  expectedHead: string,
  validEvidence: readonly ManagedWorkflowEvidence[],
): ManagedWorkflowEvidence | undefined {
  return validEvidence
    .filter(
      (ev) =>
        ev.stage === stage &&
        ev.node_id === archiveEv.node_id &&
        ev.graph_version === archiveEv.graph_version &&
        ev.input_commit === expectedHead,
    )
    .at(-1)
}

async function checkoutDetachedCommit(cwd: string, commit: string): Promise<boolean> {
  try {
    await runExecFile(
      'git',
      [
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.hooksPath=/dev/null',
        '-C',
        cwd,
        'checkout',
        '--detach',
        commit,
      ],
      {
        encoding: 'utf8',
        timeout: 15_000,
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_TERMINAL_PROMPT: '0',
        },
      },
    )
    return true
  } catch {
    return false
  }
}

async function detectTestWeakening(
  workspacePath: string,
  baselineCommit: string,
  headCommit: string,
  requirementTexts?: readonly string[],
): Promise<string | null> {
  const effectiveBase = await resolveEffectiveBaseSha({
    worktreePath: workspacePath,
    baselineCommit,
    headSha: headCommit,
    targetBranchRefs: ['refs/keel/sync-base', 'refs/remotes/origin/main', 'refs/heads/main'],
  })
  const delta = await computeEffectiveBranchDelta(workspacePath, effectiveBase, headCommit, {
    includeUnifiedDiff: true,
  })
  const diffText = delta.ok ? delta.value.unifiedDiffForTestGate : null
  if (diffText === null || diffText.trim() === '') return null

  const report = detectTestWeakeningInDiff(
    diffText,
    requirementTexts === undefined ? undefined : { requirementTexts },
  )
  return report.weakened ? formatTestWeakeningDetail(report) : null
}

interface VerifiedNodeEvidenceRecord {
  readonly ok: true
  readonly archiveEv: ManagedWorkflowEvidence
  readonly verifyEv: ManagedWorkflowEvidence
  readonly reviewEv: ManagedWorkflowEvidence
  readonly stageHeadSha: string
  readonly outputCommit: string
  readonly mergeSha: string | null
  readonly supersededChildDelivered: boolean
  readonly childLeafNodes: readonly ManagedWorkflowNode[]
  readonly taskProjectVerification: ProjectVerificationBinding | null
}

async function verifyNodeEvidenceAndTarget(
  c: PoolClient,
  workflow: ManagedWorkflow,
  node: ManagedWorkflowNode,
  validEvidence: readonly ManagedWorkflowEvidence[],
  pullRequests: PullRequestStateGateway | undefined,
): Promise<
  Result<
    | VerifiedNodeEvidenceRecord
    | {
        readonly ok: false
        readonly kind: 'recoverable' | 'blocked'
        readonly code: string
        readonly detail: string
      }
  >
> {
  if ((node.last_error ?? '').startsWith(REPLAN_DELIVERED_ERROR_PREFIX)) {
    const childWfId = (node.last_error ?? '').slice(REPLAN_DELIVERED_ERROR_PREFIX.length).trim()
    const childWf = (
      await c.query<ManagedWorkflow>('SELECT * FROM managed_workflow WHERE id=$1', [childWfId])
    ).rows[0]
    if (childWf === undefined || childWf.status !== 'DONE') {
      return ok({
        ok: false,
        kind: 'blocked',
        code: 'FAKE_OR_MISSING_EVIDENCE',
        detail: `被拆分接管节点 ${node.node_key} 指向的子工作流 ${childWfId} 未完成 DONE`,
      })
    }
    const childNodes = await listWorkflowNodesInTx(c, childWf.id, childWf.current_graph_version)
    const childValidEv = (
      await c.query<ManagedWorkflowEvidence>(
        `SELECT * FROM managed_workflow_evidence
         WHERE workflow_id=$1 AND status='VALID'
         ORDER BY created_at ASC`,
        [childWf.id],
      )
    ).rows
    const rawChildLeaves = childNodes.filter(
      (candidate) => !childNodes.some((other) => other.depends_on.includes(candidate.node_key)),
    )
    const fallbackChildLeaf = childNodes.at(-1)
    const childLeaf =
      rawChildLeaves.length > 0
        ? rawChildLeaves
        : fallbackChildLeaf === undefined
          ? []
          : [fallbackChildLeaf]
    if (
      childLeaf.length === 0 ||
      childLeaf.some((n) => n.status !== 'ARCHIVED' || n.output_commit === null)
    ) {
      return ok({
        ok: false,
        kind: 'blocked',
        code: 'FAKE_OR_MISSING_EVIDENCE',
        detail: `子工作流 ${childWfId} 存在未归档或缺少输出提交的叶节点`,
      })
    }
    const firstChildLeaf = childLeaf.at(-1)!
    const childArchive =
      resolveNodeArchiveEvidence(firstChildLeaf, childValidEv) ??
      childValidEv.filter((e) => e.stage === 'archive').at(-1)
    const childArchiveHead =
      asNonEmptyString(objectRecord(childArchive?.evidence)?.head_sha) ??
      firstChildLeaf.output_commit
    const childVerify =
      childArchive !== undefined && childArchiveHead !== null
        ? (resolveStageEvidenceForArchive(childArchive, 'verify', childArchiveHead, childValidEv) ??
          childValidEv.filter((e) => e.stage === 'verify').at(-1))
        : childValidEv.filter((e) => e.stage === 'verify').at(-1)
    const childReview =
      childArchive !== undefined && childArchiveHead !== null
        ? (resolveStageEvidenceForArchive(childArchive, 'review', childArchiveHead, childValidEv) ??
          childValidEv.filter((e) => e.stage === 'review').at(-1))
        : childValidEv.filter((e) => e.stage === 'review').at(-1)
    if (
      childArchive === undefined ||
      childVerify === undefined ||
      childReview === undefined ||
      firstChildLeaf.output_commit === null
    ) {
      return ok({
        ok: false,
        kind: 'blocked',
        code: 'FAKE_OR_MISSING_EVIDENCE',
        detail: `子工作流 ${childWfId} 缺少有效 archive/verify/review 或输出提交`,
      })
    }
    let childProjectBinding: ProjectVerificationBinding | null = null
    if (firstChildLeaf.ticket_task_id !== null) {
      const taskPvRow = (
        await c.query<{ project_verification: unknown }>(
          'SELECT project_verification FROM managed_ticket_task WHERE id=$1',
          [firstChildLeaf.ticket_task_id],
        )
      ).rows[0]
      if (taskPvRow !== undefined && taskPvRow.project_verification != null) {
        const parsedPv = parseProjectVerificationBinding(taskPvRow.project_verification)
        if (!parsedPv.ok) {
          return ok({
            ok: false,
            kind: 'blocked',
            code: 'INVALID_VERIFICATION_CONTRACT',
            detail: parsedPv.error.detail,
          })
        }
        childProjectBinding = parsedPv.value
      }
    }
    return ok({
      ok: true,
      archiveEv: childArchive,
      verifyEv: childVerify,
      reviewEv: childReview,
      stageHeadSha: childArchiveHead ?? firstChildLeaf.output_commit,
      outputCommit: firstChildLeaf.output_commit,
      mergeSha: null,
      supersededChildDelivered: true,
      childLeafNodes: childLeaf,
      taskProjectVerification: childProjectBinding,
    })
  }

  const archiveEv = resolveNodeArchiveEvidence(node, validEvidence)
  if (archiveEv === undefined) {
    return ok({
      ok: false,
      kind: 'blocked',
      code: 'FAKE_OR_MISSING_EVIDENCE',
      detail: `节点 ${node.node_key} 缺少有效 archive 证据`,
    })
  }
  const archivePayload = objectRecord(archiveEv.evidence)
  const stageHeadSha =
    asNonEmptyString(archivePayload?.head_sha) ?? node.output_commit ?? archiveEv.input_commit
  const outputCommit = node.output_commit ?? stageHeadSha
  const ticketTaskId = asNonEmptyString(archivePayload?.ticket_task_id) ?? node.ticket_task_id

  const verifyEv = resolveStageEvidenceForArchive(archiveEv, 'verify', stageHeadSha, validEvidence)
  const reviewEv = resolveStageEvidenceForArchive(archiveEv, 'review', stageHeadSha, validEvidence)
  if (verifyEv === undefined || reviewEv === undefined) {
    return ok({
      ok: false,
      kind: 'blocked',
      code: 'FAKE_OR_MISSING_EVIDENCE',
      detail: `节点 ${node.node_key} 缺少与当前提交 ${stageHeadSha.slice(0, 7)} 匹配的 VALID verify/review 证据`,
    })
  }

  // 交叉核对 Execution/Control 真实阶段表与检查结论，防止伪造通过或弱化验证结果
  let taskProjectVerification: ProjectVerificationBinding | null = null
  if (ticketTaskId !== null) {
    const taskPvRow = (
      await c.query<{ project_verification: unknown }>(
        'SELECT project_verification FROM managed_ticket_task WHERE id=$1',
        [ticketTaskId],
      )
    ).rows[0]
    if (taskPvRow !== undefined && taskPvRow.project_verification != null) {
      const parsedPv = parseProjectVerificationBinding(taskPvRow.project_verification)
      if (!parsedPv.ok) {
        return ok({
          ok: false,
          kind: 'blocked',
          code: 'INVALID_VERIFICATION_CONTRACT',
          detail: parsedPv.error.detail,
        })
      }
      taskProjectVerification = parsedPv.value
    }
    const stageRows = (
      await c.query<ManagedTicketStageRecord>(
        `SELECT * FROM managed_ticket_stage
         WHERE task_id=$1 AND stage IN ('verify','review') AND status IN ('SUCCEEDED','REUSED')
         ORDER BY attempt DESC`,
        [ticketTaskId],
      )
    ).rows
    const verifyStage = stageRows.find((r) => r.stage === 'verify')
    const reviewStage = stageRows.find((r) => r.stage === 'review')
    if (
      verifyStage === undefined ||
      reviewStage === undefined ||
      verifyStage.evidence_digest !== verifyEv.evidence_digest ||
      reviewStage.evidence_digest !== reviewEv.evidence_digest ||
      verifyStage.output_commit !== stageHeadSha ||
      reviewStage.output_commit !== stageHeadSha
    ) {
      return ok({
        ok: false,
        kind: 'blocked',
        code: 'FAKE_OR_MISSING_EVIDENCE',
        detail: `节点 ${node.node_key} 的 managed_workflow_evidence 与真实 stage 记录不一致`,
      })
    }
    const verifyResult = objectRecord(verifyEv.result)
    if (verifyResult !== null && Array.isArray(verifyResult.checks)) {
      const hasFailedCheck = verifyResult.checks.some((ch) => {
        const rec = objectRecord(ch)
        return rec !== null && rec.passed === false
      })
      if (hasFailedCheck) {
        return ok({
          ok: false,
          kind: 'blocked',
          code: 'FAKE_OR_MISSING_EVIDENCE',
          detail: `节点 ${node.node_key} 的 verify checks 含未通过项，拒绝假绿结案`,
        })
      }
    }
  }

  // branch_ready 时核对工作树 HEAD 未被事后篡改/陈旧漂移
  if (workflow.completion_target === 'branch_ready' && node.worktree_path !== null) {
    const wtCheck = await inspectTicketWorktree(node.worktree_path)
    if (wtCheck.ok && (!wtCheck.value.clean || wtCheck.value.head !== outputCommit)) {
      return ok({
        ok: false,
        kind: 'recoverable',
        code: 'STALE_EVIDENCE',
        detail: `节点 ${node.node_key} 工作树当前 HEAD(${wtCheck.value.head.slice(0, 7)}) 与已归档 commit(${outputCommit.slice(0, 7)}) 不一致`,
      })
    }
  }

  // 对账 completion_target 契约（pr_ready 不得冒充 merged）
  let mergeSha: string | null = null
  if (workflow.completion_target === 'pr_ready' || workflow.completion_target === 'merged') {
    const prObj = objectRecord(archivePayload?.pr)
    const remotePr = objectRecord(archivePayload?.remote_pr)
    const mergeGate = objectRecord(archivePayload?.merge_gate)
    if (prObj === null || prObj.status !== 'READY' || prObj.head_sha !== stageHeadSha) {
      return ok({
        ok: false,
        kind: 'blocked',
        code: 'TARGET_MISMATCH',
        detail: `节点 ${node.node_key} 缺少匹配提交 ${stageHeadSha.slice(0, 7)} 的 READY PR/check 证据`,
      })
    }
    if (workflow.completion_target === 'pr_ready' && ticketTaskId !== null) {
      const checkRows = await listCheckEvidenceInTx(c, { taskId: ticketTaskId })
      const readyTargets = checkRows.filter((entry) => entry.target.status === 'READY')
      if (readyTargets.length === 0) {
        return ok({
          ok: false,
          kind: 'blocked',
          code: 'TARGET_MISMATCH',
          detail: `节点 ${node.node_key} pr_ready 缺少持久化 READY check_target 记录`,
        })
      }
    }
    const prNumber = typeof remotePr?.number === 'number' ? remotePr.number : null
    if (workflow.completion_target === 'merged') {
      const recordedMergeSha = asNonEmptyString(mergeGate?.merge_sha)
      const remoteMerged = remotePr?.merged === true
      if (!remoteMerged || recordedMergeSha === null || mergeGate?.head_sha !== stageHeadSha) {
        return ok({
          ok: false,
          kind: 'blocked',
          code: 'TARGET_MISMATCH',
          detail: `节点 ${node.node_key} 在 merged 目标下缺少已合并的 remote_pr/merge_gate 证据（未合并 PR 不得结案）`,
        })
      }
      mergeSha = recordedMergeSha
    }
    if (pullRequests !== undefined && prNumber !== null) {
      const repoInfo = await repoLocation(workflow.repo_id)
      if (repoInfo.ok) {
        const livePr = await pullRequests.getPullRequest({
          repoId: workflow.repo_id,
          remoteUrl: repoInfo.value.remote_url,
          number: prNumber,
        })
        if (livePr.ok) {
          if (workflow.completion_target === 'merged' && !livePr.value.merged) {
            return ok({
              ok: false,
              kind: 'blocked',
              code: 'TARGET_MISMATCH',
              detail: `PR #${prNumber} 远端尚未合并（merged=false），不能按 merged 结案`,
            })
          }
          if (
            workflow.completion_target === 'pr_ready' &&
            livePr.value.state === 'closed' &&
            !livePr.value.merged
          ) {
            return ok({
              ok: false,
              kind: 'recoverable',
              code: 'STALE_EVIDENCE',
              detail: `PR #${prNumber} 在最终交付核对前已未合并关闭`,
            })
          }
        }
      }
    }
  }

  return ok({
    ok: true,
    archiveEv,
    verifyEv,
    reviewEv,
    stageHeadSha,
    outputCommit,
    mergeSha,
    supersededChildDelivered: false,
    childLeafNodes: [],
    taskProjectVerification,
  })
}

function createRootVerifyTempRoot(): Promise<string> {
  const baseTmpDir =
    process.platform !== 'win32' && tmpdir().length > 24 && existsSync('/tmp') ? '/tmp' : tmpdir()
  return mkdtemp(join(baseTmpDir, 'keel-root-verify-'))
}

async function canReuseSingleLeafContractEvidence(input: {
  readonly gitDir: string
  readonly workflow: ManagedWorkflow
  readonly leafNode: ManagedWorkflowNode
  readonly candidateCommit: string
  readonly leafEvidence: VerifiedNodeEvidenceRecord
  readonly contract: NonNullable<ProjectVerificationBinding['contract']>
}): Promise<
  | { readonly matched: true; readonly checks: readonly ProjectCheckResult[] }
  | { readonly matched: false }
> {
  const binding = input.leafEvidence.taskProjectVerification
  if (binding === null || binding.contract === null) return { matched: false }
  if (binding.baseline !== input.workflow.baseline_commit) return { matched: false }
  if (
    input.leafNode.node_key.startsWith(DELTA_NODE_PREFIX) &&
    input.leafNode.depends_on.length >= 2
  ) {
    return { matched: false }
  }
  const conflictProvenance = objectRecord(
    objectRecord(input.leafEvidence.verifyEv.evidence)?.conflict_resolution_provenance,
  )
  if (
    typeof conflictProvenance?.workflow_baseline_commit === 'string' &&
    conflictProvenance.workflow_baseline_commit !== input.workflow.baseline_commit
  ) {
    return { matched: false }
  }
  if (canonicalJson(binding.contract) !== canonicalJson(input.contract)) return { matched: false }
  const pv = objectRecord(objectRecord(input.leafEvidence.verifyEv.evidence)?.project_verification)
  if (pv?.status !== 'executed' || pv.contract_digest !== projectVerificationDigest(binding)) {
    return { matched: false }
  }
  const effectiveBaseForReuse = await resolveEffectiveBaseSha({
    worktreePath: input.gitDir,
    baselineCommit: input.workflow.baseline_commit,
    headSha: input.candidateCommit,
    targetBranchRefs: ['refs/keel/sync-base', 'refs/remotes/origin/main', 'refs/heads/main'],
  })
  const deltaForReuse = await computeEffectiveBranchDelta(
    input.gitDir,
    effectiveBaseForReuse,
    input.candidateCommit,
  )
  const filesRes = deltaForReuse.ok ? ok(deltaForReuse.value.changedFiles) : deltaForReuse
  const localChecks = input.contract.checks.filter((ch) => ch.kind === 'local')
  if (localChecks.length === 0) {
    return { matched: true, checks: [] }
  }
  const applicable = filesRes.ok
    ? applicableProjectChecks(
        { baseline: input.workflow.baseline_commit, contract: input.contract, rules: [] },
        filesRes.value,
      )
    : ok(localChecks)
  const requiredLocal = (applicable.ok ? applicable.value : localChecks).filter(
    (ch) => ch.kind === 'local',
  )
  if (
    !projectCheckEnvironmentMatches(requiredLocal, pv.environment_fingerprint) ||
    !coversLocalProjectChecks(requiredLocal, pv.local)
  ) {
    return { matched: false }
  }
  const passedAll = pv.local.every((ch) => ch.exit_code === 0)
  return passedAll ? { matched: true, checks: pv.local } : { matched: false }
}

type CombinedCandidateVerificationOutcome =
  | {
      readonly ok: true
      readonly integratedCommit: string
      readonly treeSha: string
      readonly treeFiles: ReadonlySet<string> | null
      readonly contractDigest: string | null
      readonly checks: readonly ProjectCheckResult[]
      readonly reusedSingleNode: boolean
    }
  | {
      readonly ok: false
      readonly kind: 'recoverable' | 'blocked' | 'transient_infra' | 'auth_blocked'
      readonly code: string
      readonly detail: string
      readonly metadata?: RootVerificationFailureMetadata
    }

function classifyRootFailureClass(
  code: string,
  failureClass?: RootVerificationFailureClass,
): RootVerificationFailureClass {
  if (failureClass !== undefined) return failureClass
  if (
    code === 'ROOT_VERIFY_TRANSIENT' ||
    code === 'ROOT_VERIFY_INFRA_EXHAUSTED' ||
    code === 'CANDIDATE_COMMIT_UNAVAILABLE'
  ) {
    return 'transient_infra'
  }
  if (code === 'AUTH_BLOCKED' || code === 'PERMISSION_DENIED' || code === 'SCOPE_VIOLATION') {
    return 'auth_blocked'
  }
  if (code === 'OWNER_BUDGET_EXHAUSTED') {
    return 'owner_budget_exhausted'
  }
  if (
    code === 'STALE_EVIDENCE' ||
    code === 'FAKE_OR_MISSING_EVIDENCE' ||
    code === 'INVALID_VERIFICATION_CONTRACT' ||
    code === 'UNAUTHORIZED_ROLLBACK' ||
    code === 'TEST_WEAKENING_DETECTED' ||
    code === 'PR_NOT_MERGED'
  ) {
    return 'evidence_invalid'
  }
  return 'code_defect'
}

function defaultRootResponsibility(code: string, highAutonomy = false): string {
  const cls = classifyRootFailureClass(code)
  if (code === 'ROOT_VERIFY_TRANSIENT') return 'service'
  if (cls === 'auth_blocked' || cls === 'owner_budget_exhausted' || cls === 'evidence_invalid') {
    return 'owner'
  }
  if (
    code === 'ROOT_VERIFY_NO_PROGRESS' ||
    code === 'INTEGRATION_CONFLICT_NO_PROGRESS' ||
    code === 'ROOT_VERIFY_INFRA_EXHAUSTED'
  ) {
    return highAutonomy ? 'tianwen_supervisor' : 'owner'
  }
  if (code === 'ROOT_DELTA_REPAIR_LIMIT') {
    return highAutonomy ? 'tianwen_supervisor' : 'owner'
  }
  return 'workflow_runtime'
}

function defaultRootNextStep(
  code: string,
  highAutonomy = false,
  retryAfter?: string | null,
): string {
  if (code === 'ROOT_VERIFY_TRANSIENT') {
    return retryAfter
      ? `检查基础设施暂障，等待退避至 ${retryAfter} 后自动重观测`
      : '等待检查基础设施恢复后自动重观测'
  }
  if (code === 'AUTH_BLOCKED') return '检查并重新授权委托策略或凭据后恢复工作流'
  if (code === 'OWNER_BUDGET_EXHAUSTED') return '调高或解除所有者预算上限后将自动或显式恢复工作流'
  if (code === 'ROOT_VERIFY_NO_PROGRESS' || code === 'INTEGRATION_CONFLICT_NO_PROGRESS') {
    return highAutonomy
      ? '等待天问监督诊断重复无进展并切换处置策略'
      : '人工排查重复失败根因并恢复或取消工作流'
  }
  if (code === 'ROOT_VERIFY_INFRA_EXHAUSTED') {
    return highAutonomy
      ? '连续暂障达重试上限，等待天问监督决策重观测或升级处理'
      : '检查基础设施持续不可用，修复后执行 workflow retry'
  }
  if (code === 'ROOT_DELTA_REPAIR_LIMIT') {
    return '确认累计返工进展后可执行 retry 续跑新一轮切片，或启用 high_autonomy'
  }
  return '等待最小增量修复或执行 workflow retry 复验根门'
}

function normalizeDetailForProgressFingerprint(detail: string): string {
  return detail
    .replace(/\b[0-9a-f]{7,40}\b/gi, '<sha>')
    .replace(/(?:keel-root-verify|keel-project-check-source|kpct)-[A-Za-z0-9_-]+/g, '<temp>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, '<ts>')
    .replace(/\s+/g, ' ')
    .trim()
}

function computeRootDefectProgressFingerprint(input: {
  readonly failureCode: string
  readonly failureDetail: string
  readonly metadata?: RootVerificationFailureMetadata
}): string {
  const failedChecks = (input.metadata?.checks ?? [])
    .filter((ch) => ch.exit_code !== 0)
    .map((ch) => `${ch.id}:${ch.exit_code}`)
    .sort()
  const missingObls = [...(input.metadata?.missingObligationIds ?? [])].sort()
  return sha256CanonicalJson({
    failure_code: input.failureCode,
    error_kind: input.metadata?.errorKind ?? null,
    missing_obligation_ids: missingObls,
    failed_checks: failedChecks,
    conflict_fingerprint: input.metadata?.conflictFingerprint ?? null,
    normalized_detail: normalizeDetailForProgressFingerprint(input.failureDetail),
  })
}

export const DEFAULT_ROOT_VERIFICATION_TIMEOUT_MS = 300_000
const MAX_SCALED_ROOT_VERIFICATION_TIMEOUT_MS = 900_000

function classifyRootExecutionError(
  error: {
    readonly kind: ErrorKind
    readonly retryable?: boolean
  },
  source: 'local_check' | 'verify_hook',
): {
  readonly outcomeKind: 'auth_blocked' | 'transient_infra' | 'recoverable'
  readonly failureCode: 'AUTH_BLOCKED' | 'ROOT_VERIFY_TRANSIENT' | 'INTEGRATION_VERIFICATION_FAILED'
  readonly failureClass: RootVerificationFailureClass
  readonly retryable: boolean
} {
  if (error.kind === 'AUTH_FAILED' || error.kind === 'PERMISSION_DENIED') {
    return {
      outcomeKind: 'auth_blocked',
      failureCode: 'AUTH_BLOCKED',
      failureClass: 'auth_blocked',
      retryable: false,
    }
  }
  const isTransient =
    source === 'local_check'
      ? error.kind === 'HARNESS_UNAVAILABLE' ||
        error.kind === 'WORKSPACE_ERROR' ||
        error.kind === 'RUN_TIMEOUT' ||
        error.kind === 'RUN_STALLED' ||
        error.kind === 'RUN_CANCELLED'
      : error.retryable === true || RETRYABLE[error.kind] === true
  if (isTransient) {
    return {
      outcomeKind: 'transient_infra',
      failureCode: 'ROOT_VERIFY_TRANSIENT',
      failureClass: 'transient_infra',
      retryable: true,
    }
  }
  return {
    outcomeKind: 'recoverable',
    failureCode: 'INTEGRATION_VERIFICATION_FAILED',
    failureClass: 'code_defect',
    retryable: false,
  }
}

async function runCombinedCandidateVerification(
  claim: ManagedWorkflowClaim,
  nodes: readonly ManagedWorkflowNode[],
  nodeEvidenceMap: ReadonlyMap<string, VerifiedNodeEvidenceRecord>,
  childLeafNodesMap: ReadonlyMap<string, readonly ManagedWorkflowNode[]>,
  verifyHook: RootIntegrationVerifyHook | undefined,
  timeoutMs: number,
): Promise<Result<CombinedCandidateVerificationOutcome>> {
  const workflow = claim.workflow
  const parsedContract =
    workflow.verification_contract == null
      ? null
      : parseRepoVerification(workflow.verification_contract)
  if (parsedContract !== null && !parsedContract.ok) {
    return ok({
      ok: false,
      kind: 'blocked',
      code: 'INVALID_VERIFICATION_CONTRACT',
      detail: `工作流验证契约无效：${parsedContract.error.detail}`,
    })
  }
  const contract = parsedContract === null ? null : parsedContract.value
  const contractDigest = contract === null ? null : sha256CanonicalJson(contract)

  const leafNodes = nodes.filter(
    (candidate) => !nodes.some((other) => other.depends_on.includes(candidate.node_key)),
  )
  const fallbackLast = nodes.at(-1)
  const rawLeaves =
    leafNodes.length > 0 ? leafNodes : fallbackLast === undefined ? [] : [fallbackLast]
  const effectiveLeaves: ManagedWorkflowNode[] = []
  for (const leaf of rawLeaves) {
    const childExpanded = childLeafNodesMap.get(leaf.node_key)
    if (childExpanded !== undefined && childExpanded.length > 0) {
      effectiveLeaves.push(...childExpanded)
    } else {
      effectiveLeaves.push(leaf)
    }
  }

  const firstLeaf = effectiveLeaves[0]
  if (
    firstLeaf === undefined ||
    effectiveLeaves.some((leaf) => leaf.output_commit === null) ||
    firstLeaf.output_commit === null
  ) {
    return ok({
      ok: false,
      kind: 'blocked',
      code: 'FAKE_OR_MISSING_EVIDENCE',
      detail: '缺少有效叶节点输出提交 SHA',
    })
  }

  const repoRes = await repoLocation(workflow.repo_id)
  const localRepoPath = repoRes.ok ? repoRes.value.local_path : null
  const primaryWorktree = firstLeaf.worktree_path
  const sourceRes = await workflowSource(workflow)
  const fallbackSourcePath = sourceRes.ok
    ? sourceRes.value.path
    : (primaryWorktree ?? localRepoPath)
  const inspectionGitDir = primaryWorktree ?? fallbackSourcePath

  // 查找单叶对应的 VerifiedNodeEvidenceRecord（支持单节点直达与单父单子叶拆包）
  const firstLeafEvidence =
    nodeEvidenceMap.get(firstLeaf.node_key) ??
    [...nodeEvidenceMap.values()].find(
      (entry) =>
        entry.supersededChildDelivered &&
        entry.childLeafNodes.some((child) => child.id === firstLeaf.id),
    )

  // 单叶且无外部 hook：仅在实际叶数为 1、提交与 verify stage 匹配、基线/候选存在且无弱化测试、契约匹配已执行证据时复用
  if (
    effectiveLeaves.length === 1 &&
    verifyHook === undefined &&
    firstLeafEvidence !== undefined &&
    firstLeaf.output_commit === firstLeafEvidence.stageHeadSha
  ) {
    if (
      inspectionGitDir === null ||
      !(await commitExists(inspectionGitDir, firstLeaf.output_commit)) ||
      !(await commitExists(inspectionGitDir, workflow.baseline_commit))
    ) {
      return ok({
        ok: false,
        kind: 'recoverable',
        code: 'CANDIDATE_COMMIT_UNAVAILABLE',
        detail: `无法在本地仓库或工作树找到基线 ${workflow.baseline_commit.slice(0, 7)} 或候选提交 ${firstLeaf.output_commit.slice(0, 7)}`,
        metadata: {
          integratedCommit: firstLeaf.output_commit,
          contractDigest,
        },
      })
    }
    if (!(await isAncestor(inspectionGitDir, workflow.baseline_commit, firstLeaf.output_commit))) {
      return ok({
        ok: false,
        kind: 'blocked',
        code: 'UNAUTHORIZED_ROLLBACK',
        detail: `节点 ${firstLeaf.node_key} 提交 ${firstLeaf.output_commit.slice(0, 7)} 未包含工作流基线 ${workflow.baseline_commit.slice(0, 7)}（拒绝非授权回滚）`,
        metadata: {
          integratedCommit: firstLeaf.output_commit,
          contractDigest,
        },
      })
    }
    for (const archivedNode of nodes) {
      if (
        archivedNode.id !== firstLeaf.id &&
        !(archivedNode.last_error ?? '').startsWith(REPLAN_DELIVERED_ERROR_PREFIX) &&
        archivedNode.output_commit !== null &&
        !(await commitExists(inspectionGitDir, archivedNode.output_commit))
      ) {
        return ok({
          ok: false,
          kind: 'recoverable',
          code: 'CANDIDATE_COMMIT_UNAVAILABLE',
          detail: `前驱节点 ${archivedNode.node_key} 提交 ${archivedNode.output_commit.slice(0, 7)} 在工作区不可达`,
          metadata: {
            integratedCommit: firstLeaf.output_commit,
            contractDigest,
          },
        })
      }
      if (
        archivedNode.id !== firstLeaf.id &&
        !(archivedNode.last_error ?? '').startsWith(REPLAN_DELIVERED_ERROR_PREFIX) &&
        archivedNode.output_commit !== null &&
        !(await isAncestor(inspectionGitDir, archivedNode.output_commit, firstLeaf.output_commit))
      ) {
        return ok({
          ok: false,
          kind: 'blocked',
          code: 'UNAUTHORIZED_ROLLBACK',
          detail: `叶节点 ${firstLeaf.node_key} 未包含前驱节点 ${archivedNode.node_key} 提交 ${archivedNode.output_commit.slice(0, 7)}`,
          metadata: {
            integratedCommit: firstLeaf.output_commit,
            contractDigest,
          },
        })
      }
    }
    const rootReqTexts = await asRole('keel_control', async (c) => {
      const src = await readWorkflowSourceInTx(c, workflow.id)
      return [src.text, workflow.request, ...nodes.flatMap((n) => n.acceptance)]
    })
    const weakened = await detectTestWeakening(
      inspectionGitDir,
      workflow.baseline_commit,
      firstLeaf.output_commit,
      rootReqTexts,
    )
    if (weakened !== null) {
      return ok({
        ok: false,
        kind: 'blocked',
        code: 'TEST_WEAKENING_DETECTED',
        detail: weakened,
        metadata: {
          integratedCommit: firstLeaf.output_commit,
          contractDigest,
        },
      })
    }
    const treeSha = await getCommitTreeSha(inspectionGitDir, firstLeaf.output_commit)
    if (treeSha === null) {
      return ok({
        ok: false,
        kind: 'recoverable',
        code: 'CANDIDATE_COMMIT_UNAVAILABLE',
        detail: `无法解析候选提交 ${firstLeaf.output_commit.slice(0, 7)} 的 Git tree`,
        metadata: {
          integratedCommit: firstLeaf.output_commit,
          contractDigest,
        },
      })
    }
    const treeFiles = await listCommittedTreeFiles(inspectionGitDir, firstLeaf.output_commit)
    if (contract === null) {
      return ok({
        ok: true,
        integratedCommit: firstLeaf.output_commit,
        treeSha,
        treeFiles,
        contractDigest: null,
        checks: [],
        reusedSingleNode: nodes.length === 1,
      })
    }
    const contractReuse = await canReuseSingleLeafContractEvidence({
      gitDir: inspectionGitDir,
      workflow,
      leafNode: firstLeaf,
      candidateCommit: firstLeaf.output_commit,
      leafEvidence: firstLeafEvidence,
      contract,
    })
    if (contractReuse.matched) {
      return ok({
        ok: true,
        integratedCommit: firstLeaf.output_commit,
        treeSha,
        treeFiles,
        contractDigest,
        checks: contractReuse.checks,
        reusedSingleNode: nodes.length === 1,
      })
    }
  }

  // 非快速复用路径（多叶合流、串行重跑、merged SHA 与本地 HEAD 不同、验证契约未同提交实测、或有外部集成 hook）：
  // 一律在独立临时克隆与 detached 精确提交上运行，绝不写入 primaryWorktree 或 repo.local_path
  let tempRoot: string | null = null
  const firstCandidateCommit = firstLeaf.output_commit
  const baseCloneSource = primaryWorktree ?? fallbackSourcePath
  if (baseCloneSource === null) {
    return ok({
      ok: false,
      kind: 'recoverable',
      code: 'CANDIDATE_COMMIT_UNAVAILABLE',
      detail: '缺少可用于检出候选提交的仓库或工作树路径',
      metadata: { integratedCommit: firstCandidateCommit, contractDigest },
    })
  }

  try {
    tempRoot = await createRootVerifyTempRoot()
    const candidateWorkspace = join(tempRoot, 'candidate')
    let integratedCommit = firstCandidateCommit
    const cloneBranch = `ai/wf-${workflow.id.slice(0, 8)}-root-verify`
    const usingFallbackMirror = primaryWorktree === null && sourceRes.ok
    const cloned = await cloneFromManagedSource(
      workflow,
      baseCloneSource,
      candidateWorkspace,
      cloneBranch,
      (await commitExists(baseCloneSource, firstCandidateCommit))
        ? firstCandidateCommit
        : workflow.baseline_commit,
      usingFallbackMirror ? sourceRes.value.sourceBranch : undefined,
      '无法创建根集成候选验证工作树',
    )
    if (!cloned.ok) {
      return ok({
        ok: false,
        kind: 'recoverable',
        code: 'CANDIDATE_COMMIT_UNAVAILABLE',
        detail: cloned.error.detail,
        metadata: { integratedCommit, contractDigest },
      })
    }

    // 确保 firstLeaf 提交与 baseline_commit 均在隔离克隆库 reachable（支持 merged 远端合入 SHA）
    for (const requiredSha of [firstCandidateCommit, workflow.baseline_commit]) {
      if (!(await commitExists(candidateWorkspace, requiredSha))) {
        if (repoRes.ok) {
          await fetchMergedBaseIntoWorktree({
            worktreePath: candidateWorkspace,
            remoteUrl: repoRes.value.remote_url,
            baseBranch: repoRes.value.default_branch,
            expectedSha: requiredSha,
            timeoutMs: resolveGitRemoteTimeoutMs(repoRes.value.git_remote_timeout_ms),
          }).catch(() => undefined)
        }
        if (!(await commitExists(candidateWorkspace, requiredSha))) {
          return ok({
            ok: false,
            kind: 'recoverable',
            code: 'CANDIDATE_COMMIT_UNAVAILABLE',
            detail: `候选验证隔离工作区缺少提交 ${requiredSha.slice(0, 7)}`,
            metadata: { integratedCommit, contractDigest },
          })
        }
      }
    }

    if (effectiveLeaves.length >= 2) {
      const deps: { key: string; commit: string; sourcePath: string }[] = []
      for (const leaf of effectiveLeaves) {
        const cSha = leaf.output_commit
        if (cSha === null) continue
        const sPath = leaf.worktree_path ?? fallbackSourcePath ?? baseCloneSource
        if (
          !(await commitExists(sPath, cSha)) &&
          workflow.completion_target === 'merged' &&
          repoRes.ok
        ) {
          await fetchMergedBaseIntoWorktree({
            worktreePath: candidateWorkspace,
            remoteUrl: repoRes.value.remote_url,
            baseBranch: repoRes.value.default_branch,
            expectedSha: cSha,
            timeoutMs: resolveGitRemoteTimeoutMs(repoRes.value.git_remote_timeout_ms),
          }).catch(() => undefined)
        }
        deps.push({
          key: leaf.node_key,
          commit: cSha,
          sourcePath: (await commitExists(candidateWorkspace, cSha)) ? candidateWorkspace : sPath,
        })
      }
      const integrated = await probeAndIntegrateDependencyCommits(candidateWorkspace, deps)
      if (!integrated.ok) {
        const detail = integrated.error.detail
        if (
          integrated.error.kind === 'WORKSPACE_ERROR' ||
          detail.includes('不可达') ||
          detail.includes('无效') ||
          detail.includes('DEPENDENCY_OBJECT_MISSING') ||
          detail.includes('DEPENDENCY_FETCH_FAILED')
        ) {
          return ok({
            ok: false,
            kind: 'recoverable',
            code: 'CANDIDATE_COMMIT_UNAVAILABLE',
            detail,
            metadata: { integratedCommit, contractDigest },
          })
        }
        return ok({
          ok: false,
          kind: 'blocked',
          code: integrated.error.kind,
          detail,
          metadata: { integratedCommit, contractDigest },
        })
      }
      if (integrated.value.kind === 'conflict') {
        const conflictFiles = integrated.value.conflictFiles
        const filesNote = conflictFiles.length > 0 ? conflictFiles.join(', ') : '未知冲突文件'
        const conflictFingerprint = sha256CanonicalJson({
          inputs: deps.map((d) => [d.key, d.commit]),
          conflict_files: conflictFiles,
        })
        return ok({
          ok: false,
          kind: 'recoverable',
          code: 'INTEGRATION_MERGE_CONFLICT',
          detail: `DEPENDENCY_HANDOFF_CONFLICT: 依赖节点 ${integrated.value.firstConflictDepKey} 与当前汇聚基线存在合并冲突（${filesNote}）`,
          metadata: {
            integratedCommit,
            contractDigest,
            conflictFiles,
            conflictFingerprint,
          },
        })
      }
      integratedCommit = integrated.value.commit
    }

    if (!(await commitExists(candidateWorkspace, integratedCommit))) {
      return ok({
        ok: false,
        kind: 'recoverable',
        code: 'CANDIDATE_COMMIT_UNAVAILABLE',
        detail: `最终集成候选提交 ${integratedCommit.slice(0, 7)} 不存在`,
        metadata: { integratedCommit, contractDigest },
      })
    }
    if (!(await checkoutDetachedCommit(candidateWorkspace, integratedCommit))) {
      return ok({
        ok: false,
        kind: 'recoverable',
        code: 'CANDIDATE_COMMIT_UNAVAILABLE',
        detail: `无法检出精确候选提交 ${integratedCommit.slice(0, 7)}`,
        metadata: { integratedCommit, contractDigest },
      })
    }

    if (!(await isAncestor(candidateWorkspace, workflow.baseline_commit, integratedCommit))) {
      return ok({
        ok: false,
        kind: 'blocked',
        code: 'UNAUTHORIZED_ROLLBACK',
        detail: `组合候选 ${integratedCommit.slice(0, 7)} 未保留基线 ${workflow.baseline_commit.slice(0, 7)}`,
        metadata: { integratedCommit, contractDigest },
      })
    }
    for (const leaf of effectiveLeaves) {
      if (
        leaf.output_commit !== null &&
        !(await isAncestor(candidateWorkspace, leaf.output_commit, integratedCommit))
      ) {
        return ok({
          ok: false,
          kind: 'recoverable',
          code: 'CANDIDATE_COMMIT_UNAVAILABLE',
          detail: `组合候选 ${integratedCommit.slice(0, 7)} 未包含叶节点 ${leaf.node_key} 的提交 ${leaf.output_commit.slice(0, 7)}`,
          metadata: { integratedCommit, contractDigest },
        })
      }
    }

    const treeSha = await getCommitTreeSha(candidateWorkspace, integratedCommit)
    if (treeSha === null) {
      return ok({
        ok: false,
        kind: 'recoverable',
        code: 'CANDIDATE_COMMIT_UNAVAILABLE',
        detail: `无法计算候选提交 ${integratedCommit.slice(0, 7)} 的 Git tree`,
        metadata: { integratedCommit, contractDigest },
      })
    }

    const rootReqTexts = await asRole('keel_control', async (c) => {
      const src = await readWorkflowSourceInTx(c, workflow.id)
      return [src.text, workflow.request, ...nodes.flatMap((n) => n.acceptance)]
    })
    const weakened = await detectTestWeakening(
      candidateWorkspace,
      workflow.baseline_commit,
      integratedCommit,
      rootReqTexts,
    )
    if (weakened !== null) {
      return ok({
        ok: false,
        kind: 'blocked',
        code: 'TEST_WEAKENING_DETECTED',
        detail: weakened,
        metadata: { integratedCommit, treeSha, contractDigest },
      })
    }

    let executedChecks: readonly ProjectCheckResult[] = []
    if (contract !== null) {
      const localChecks = contract.checks.filter((ch) => ch.kind === 'local')
      if (localChecks.length > 0) {
        const effectiveBaseForChecks = await resolveEffectiveBaseSha({
          worktreePath: candidateWorkspace,
          baselineCommit: workflow.baseline_commit,
          headSha: integratedCommit,
          targetBranchRefs: ['refs/keel/sync-base', 'refs/remotes/origin/main', 'refs/heads/main'],
        })
        const deltaForChecks = await computeEffectiveBranchDelta(
          candidateWorkspace,
          effectiveBaseForChecks,
          integratedCommit,
        )
        const filesRes = deltaForChecks.ok ? ok(deltaForChecks.value.changedFiles) : deltaForChecks
        const applicable = filesRes.ok
          ? applicableProjectChecks(
              { baseline: workflow.baseline_commit, contract, rules: [] },
              filesRes.value,
            )
          : ok(localChecks)
        const checksToRun = (applicable.ok ? applicable.value : localChecks).filter(
          (ch) => ch.kind === 'local',
        )
        if (checksToRun.length > 0) {
          const verifiedChecks = await verifyProjectCommit({
            checks: checksToRun,
            workspace: candidateWorkspace,
            commit: integratedCommit,
            timeoutMs,
          })
          if (!verifiedChecks.ok) {
            const classified = classifyRootExecutionError(verifiedChecks.error, 'local_check')
            return ok({
              ok: false,
              kind: classified.outcomeKind,
              code: classified.failureCode,
              detail: `组合集成候选检查异常（${verifiedChecks.error.kind}）：${verifiedChecks.error.detail}`,
              metadata: {
                integratedCommit,
                treeSha,
                contractDigest,
                errorKind: verifiedChecks.error.kind,
                retryable: classified.retryable,
                failureClass: classified.failureClass,
              },
            })
          }
          executedChecks = verifiedChecks.value.checks
          const failedCheck = executedChecks.find((ch) => ch.exit_code !== 0)
          if (failedCheck !== undefined) {
            return ok({
              ok: false,
              kind: 'recoverable',
              code: 'INTEGRATION_VERIFICATION_FAILED',
              detail: `组合集成候选检查 ${failedCheck.id} (${failedCheck.argv.join(' ')}) 失败：${failedCheck.output_excerpt.slice(0, 1200)}`,
              metadata: {
                integratedCommit,
                treeSha,
                contractDigest,
                checks: executedChecks,
                errorKind: 'STAGE_GATE_FAILED',
                retryable: false,
                failureClass: 'code_defect',
              },
            })
          }
        }
      }
    }

    if (verifyHook !== undefined) {
      const hooked = await verifyHook({
        workflow,
        nodes,
        workspacePath: candidateWorkspace,
        integratedCommit,
      })
      if (!hooked.ok) {
        const classified = classifyRootExecutionError(hooked.error, 'verify_hook')
        return ok({
          ok: false,
          kind: classified.outcomeKind,
          code: classified.failureCode,
          detail: hooked.error.detail,
          metadata: {
            integratedCommit,
            treeSha,
            contractDigest,
            checks: executedChecks,
            errorKind: hooked.error.kind,
            retryable: classified.retryable,
            failureClass: classified.failureClass,
          },
        })
      }
    }

    const isolatedTreeFiles = await listCommittedTreeFiles(candidateWorkspace, integratedCommit)

    return ok({
      ok: true,
      integratedCommit,
      treeSha,
      treeFiles: isolatedTreeFiles,
      contractDigest,
      checks: executedChecks,
      reusedSingleNode: false,
    })
  } finally {
    if (tempRoot !== null) {
      await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

export async function verifyRootSettlementSnapshotInTx(
  c: PoolClient,
  claim: ManagedWorkflowClaim,
  snapshot: RootVerificationPrecheckSnapshot,
): Promise<Result<true>> {
  const wfRes = await c.query<{
    current_graph_version: number
    completion_target: ManagedWorkflow['completion_target']
  }>(
    `SELECT current_graph_version, completion_target
     FROM managed_workflow
     WHERE id=$1 AND status='RUNNING' AND lease_token=$2 AND lease_until>clock_timestamp()
     FOR UPDATE`,
    [claim.workflow.id, claim.token],
  )
  const lockedWf = wfRes.rows[0]
  if (lockedWf === undefined) {
    return err(makeError('CONFLICT', 'workflow lease 已失效或已被接管，拒绝写入根验收结算结果'))
  }
  const specSyncGate = await readWorkflowSpecSyncGateInTx(c, claim.workflow.id)
  if (specSyncGate?.blocking === true) {
    return err(
      makeError(
        'CONFLICT',
        specSyncGate.detail ?? '工作流需求同步未读全或失败，禁止写入根验收结算结果',
      ),
    )
  }
  if (
    lockedWf.current_graph_version !== snapshot.graphVersion ||
    lockedWf.completion_target !== snapshot.completionTarget
  ) {
    return err(
      makeError(
        'CONFLICT',
        `workflow 图版本或交付目标已漂移 (v${lockedWf.current_graph_version}/${lockedWf.completion_target} !== v${snapshot.graphVersion}/${snapshot.completionTarget})`,
      ),
    )
  }
  const pendingRootDecision = await c.query(
    `SELECT 1 FROM managed_decision_request
     WHERE project_id=$1
       AND managed_ticket_task_id IS NULL
       AND node_id = ('root:' || $2::text)
       AND status IN ('OPEN', 'PROCESSING', 'WAITING_HUMAN')
     LIMIT 1`,
    [claim.workflow.repo_id, claim.workflow.id],
  )
  if (pendingRootDecision.rowCount !== 0) {
    return err(makeError('CONFLICT', 'workflow 存在未决根级人工决策，拒绝写入根验收结算结果'))
  }
  const ledgerQuery = await queryWorkflowObligationLedgerInTx(c, claim.workflow.id)
  if (!ledgerQuery.ok) return ledgerQuery
  if (ledgerQuery.value.ledger_revision !== snapshot.ledgerRevision) {
    return err(
      makeError(
        'CONFLICT',
        `需求修订版本已漂移 (r${ledgerQuery.value.ledger_revision} !== r${snapshot.ledgerRevision})，拒绝结算过期根验收`,
      ),
    )
  }
  const latestNodes = await listWorkflowNodesInTx(c, claim.workflow.id, snapshot.graphVersion)
  const expectedKeys = Object.keys(snapshot.nodeSnapshots).sort()
  const actualKeys = latestNodes.map((n) => n.node_key).sort()
  if (
    expectedKeys.length !== actualKeys.length ||
    expectedKeys.some((k, idx) => k !== actualKeys[idx])
  ) {
    return err(makeError('CONFLICT', '工作流图节点集合已变化，拒绝结算过期根验收'))
  }
  const validEvidence = (
    await c.query<ManagedWorkflowEvidence>(
      `SELECT * FROM managed_workflow_evidence
       WHERE workflow_id=$1 AND status='VALID'
       ORDER BY created_at ASC`,
      [claim.workflow.id],
    )
  ).rows
  for (const node of latestNodes) {
    const snap = snapshot.nodeSnapshots[node.node_key]
    if (
      snap === undefined ||
      node.status !== 'ARCHIVED' ||
      node.output_commit !== snap.outputCommit
    ) {
      return err(
        makeError('CONFLICT', `节点 ${node.node_key} 状态或交付提交已漂移，拒绝结算过期根验收`),
      )
    }
    const archiveEv = resolveNodeArchiveEvidence(node, validEvidence)
    const stageHead =
      asNonEmptyString(objectRecord(archiveEv?.evidence)?.head_sha) ??
      node.output_commit ??
      archiveEv?.input_commit ??
      null
    const verifyEv =
      archiveEv !== undefined && stageHead !== null
        ? resolveStageEvidenceForArchive(archiveEv, 'verify', stageHead, validEvidence)
        : undefined
    const reviewEv =
      archiveEv !== undefined && stageHead !== null
        ? resolveStageEvidenceForArchive(archiveEv, 'review', stageHead, validEvidence)
        : undefined
    if (
      (archiveEv?.evidence_digest ?? null) !== snap.archiveDigest ||
      (verifyEv?.evidence_digest ?? null) !== snap.verifyDigest ||
      (reviewEv?.evidence_digest ?? null) !== snap.reviewDigest
    ) {
      return err(
        makeError('CONFLICT', `节点 ${node.node_key} 的有效阶段证据摘要已变更，拒绝结算过期根验收`),
      )
    }
  }
  return ok(true)
}

async function recordRootVerificationFailedEventInTx(
  c: PoolClient,
  workflowId: string,
  snapshot: RootVerificationPrecheckSnapshot,
  failureCode: string,
  failureDetail: string,
  metadata?: RootVerificationFailureMetadata,
  extra?: { readonly deltaNodeKey?: string; readonly nextGraphVersion?: number },
): Promise<void> {
  const failureClass = classifyRootFailureClass(failureCode, metadata?.failureClass)
  await workflowEvent(c, workflowId, 'ManagedWorkflowRootVerificationFailed', {
    graphVersion: snapshot.graphVersion,
    ledgerRevision: snapshot.ledgerRevision,
    failureCode,
    failureDetail,
    failure_class: failureClass,
    ...(extra?.deltaNodeKey !== undefined ? { deltaNodeKey: extra.deltaNodeKey } : {}),
    ...(extra?.nextGraphVersion !== undefined ? { nextGraphVersion: extra.nextGraphVersion } : {}),
    ...(metadata?.integratedCommit !== undefined
      ? { integrated_commit: metadata.integratedCommit }
      : {}),
    ...(metadata?.treeSha !== undefined ? { tree_sha: metadata.treeSha } : {}),
    ...(metadata?.contractDigest !== undefined ? { contract_digest: metadata.contractDigest } : {}),
    ...(metadata?.checks !== undefined ? { checks: metadata.checks } : {}),
    ...(metadata?.conflictFiles !== undefined ? { conflictFiles: metadata.conflictFiles } : {}),
    ...(metadata?.conflictFingerprint !== undefined
      ? { conflictFingerprint: metadata.conflictFingerprint }
      : {}),
    ...(metadata?.errorKind !== undefined ? { error_kind: metadata.errorKind } : {}),
    ...(metadata?.retryable !== undefined ? { retryable: metadata.retryable } : {}),
    ...(metadata?.progressFingerprint !== undefined
      ? { progress_fingerprint: metadata.progressFingerprint }
      : {}),
    ...(metadata?.usedRepairRounds !== undefined
      ? { used_repair_rounds: metadata.usedRepairRounds }
      : {}),
    ...(metadata?.nextRetryAt !== undefined ? { next_retry_at: metadata.nextRetryAt } : {}),
    ...(metadata?.responsibility !== undefined ? { responsibility: metadata.responsibility } : {}),
    ...(metadata?.nextStep !== undefined ? { next_step: metadata.nextStep } : {}),
  })
}

async function recordRootVerificationBlockedWithLease(
  claim: ManagedWorkflowClaim,
  snapshot: RootVerificationPrecheckSnapshot,
  failureCode: string,
  failureDetail: string,
  metadata?: RootVerificationFailureMetadata,
): Promise<Result<RootDeliveryReconcileResult>> {
  const res = await asRole('keel_control', async (c) => {
    const verified = await verifyRootSettlementSnapshotInTx(c, claim, snapshot)
    if (!verified.ok) return verified
    const autonomyCaps = await readRepoAutonomyCapabilitiesInTx(c, claim.workflow.repo_id)
    const highAutonomy = autonomyCaps.autoReworkAndRootRecovery
    const enrichedMeta: RootVerificationFailureMetadata = {
      ...metadata,
      failureClass: classifyRootFailureClass(failureCode, metadata?.failureClass),
      responsibility:
        metadata?.responsibility ?? defaultRootResponsibility(failureCode, highAutonomy),
      nextStep: metadata?.nextStep ?? defaultRootNextStep(failureCode, highAutonomy),
    }
    await recordRootVerificationFailedEventInTx(
      c,
      claim.workflow.id,
      snapshot,
      failureCode,
      failureDetail,
      enrichedMeta,
    )
    return ok<RootDeliveryReconcileResult>({
      kind: 'blocked',
      code: failureCode,
      detail: failureDetail,
    })
  })
  return res
}

async function recordRootVerificationDeferredWithLease(
  claim: ManagedWorkflowClaim,
  snapshot: RootVerificationPrecheckSnapshot,
  nodes: readonly ManagedWorkflowNode[],
  _failureCode: string,
  failureDetail: string,
  now: string,
  metadata?: RootVerificationFailureMetadata,
): Promise<Result<RootDeliveryReconcileResult>> {
  const integratedCommit =
    metadata?.integratedCommit ?? nodes.find((n) => n.output_commit !== null)?.output_commit ?? ''
  const priorRoundCount = nodes.filter((n) => n.node_key.startsWith(DELTA_NODE_PREFIX)).length
  const errorKind: ErrorKind = metadata?.errorKind ?? 'HARNESS_UNAVAILABLE'

  return asRole('keel_control', async (c) => {
    const verified = await verifyRootSettlementSnapshotInTx(c, claim, snapshot)
    if (!verified.ok) return verified

    const resetSeqRow = (
      await c.query<{ seq: number }>(
        `SELECT seq FROM managed_workflow_event
         WHERE workflow_id=$1
           AND (
             type='ManagedWorkflowRootStrategySwitched'
             OR (type='ManagedWorkflowRetryRequested' AND payload->>'reason'='retry_root_verification')
           )
         ORDER BY seq DESC LIMIT 1`,
        [claim.workflow.id],
      )
    ).rows[0]
    const sinceSeq = resetSeqRow?.seq ?? 0
    const deferredRows = (
      await c.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM managed_workflow_event
         WHERE workflow_id=$1
           AND seq > $2
           AND type='ManagedWorkflowRootVerificationDeferred'
           AND (payload->>'graphVersion')::int = $3
           AND COALESCE(payload->>'integrated_commit', '') = $4
         ORDER BY seq ASC`,
        [claim.workflow.id, sinceSeq, snapshot.graphVersion, integratedCommit],
      )
    ).rows

    const attempt = deferredRows.length + 1
    if (attempt > MAX_ROOT_VERIFY_TRANSIENT_ATTEMPTS) {
      const autonomyCaps = await readRepoAutonomyCapabilitiesInTx(c, claim.workflow.repo_id)
      const highAutonomy = autonomyCaps.autoReworkAndRootRecovery
      const exhaustedDetail = `检查基础设施持续暂障已达重试上限（${deferredRows.length}/${MAX_ROOT_VERIFY_TRANSIENT_ATTEMPTS}）：${failureDetail}`
      await recordRootVerificationFailedEventInTx(
        c,
        claim.workflow.id,
        snapshot,
        'ROOT_VERIFY_INFRA_EXHAUSTED',
        exhaustedDetail,
        {
          ...metadata,
          integratedCommit,
          errorKind,
          retryable: false,
          failureClass: 'transient_infra',
          usedRepairRounds: priorRoundCount,
          responsibility: defaultRootResponsibility('ROOT_VERIFY_INFRA_EXHAUSTED', highAutonomy),
          nextStep: defaultRootNextStep('ROOT_VERIFY_INFRA_EXHAUSTED', highAutonomy),
        },
      )
      return ok<RootDeliveryReconcileResult>({
        kind: 'blocked',
        code: 'ROOT_VERIFY_INFRA_EXHAUSTED',
        detail: exhaustedDetail,
      })
    }

    const backoffSeconds = Math.min(300, 5 * 2 ** (attempt - 1))
    const baseMs = Date.parse(now)
    const retryAfter = new Date(
      (Number.isFinite(baseMs) ? baseMs : Date.now()) + backoffSeconds * 1000,
    ).toISOString()
    const nextStep = defaultRootNextStep('ROOT_VERIFY_TRANSIENT', false, retryAfter)

    await workflowEvent(c, claim.workflow.id, 'ManagedWorkflowRootVerificationDeferred', {
      graphVersion: snapshot.graphVersion,
      ledgerRevision: snapshot.ledgerRevision,
      failureCode: 'ROOT_VERIFY_TRANSIENT',
      failureDetail,
      failure_class: 'transient_infra',
      error_kind: errorKind,
      retryable: true,
      integrated_commit: integratedCommit,
      attempt,
      backoffSeconds,
      next_retry_at: retryAfter,
      used_repair_rounds: priorRoundCount,
      responsibility: 'service',
      next_step: nextStep,
      ...(metadata?.treeSha !== undefined ? { tree_sha: metadata.treeSha } : {}),
      ...(metadata?.contractDigest !== undefined
        ? { contract_digest: metadata.contractDigest }
        : {}),
    })

    return ok<RootDeliveryReconcileResult>({
      kind: 'deferred_backoff',
      code: 'ROOT_VERIFY_TRANSIENT',
      detail: failureDetail,
      retryAfter,
      attempt,
      backoffSeconds,
      integratedCommit,
      errorKind,
      usedRepairRounds: priorRoundCount,
    })
  })
}

async function checkRootAuthorityAndOwnerBudgetOnFailure(
  claim: ManagedWorkflowClaim,
  snapshot: RootVerificationPrecheckSnapshot,
  now: string,
  failureCode: string,
  failureDetail: string,
  metadata?: RootVerificationFailureMetadata,
): Promise<Result<RootDeliveryReconcileResult | null>> {
  return asRole('keel_control', async (c) => {
    const verified = await verifyRootSettlementSnapshotInTx(c, claim, snapshot)
    if (!verified.ok) return verified

    const policies = await readRepoDelegationPoliciesInTx(c, claim.workflow.repo_id)
    const usage = await readRootWorkflowBudgetUsageInTx(c, {
      workflowId: claim.workflow.id,
      now,
    })
    const caps = deriveRepoOwnerBudgetCaps(policies, now, {
      hardDeadlineAt: usage.ownerHardDeadlineAt,
    })
    const revoked = isAnyPolicyRevocationBlocked(caps)

    if (revoked || metadata?.failureClass === 'auth_blocked' || failureCode === 'AUTH_BLOCKED') {
      const authDetail = revoked ? `委托策略已撤销或授权不可用：${failureDetail}` : failureDetail
      await recordRootVerificationFailedEventInTx(
        c,
        claim.workflow.id,
        snapshot,
        'AUTH_BLOCKED',
        authDetail,
        {
          ...metadata,
          failureClass: 'auth_blocked',
          responsibility: 'owner',
          nextStep: defaultRootNextStep('AUTH_BLOCKED'),
        },
      )
      return ok<RootDeliveryReconcileResult>({
        kind: 'blocked',
        code: 'AUTH_BLOCKED',
        detail: authDetail,
      })
    }

    const budgetGate = evaluateOwnerBudgetGate(caps, usage, now)
    if (budgetGate.exhausted) {
      await recordRootVerificationFailedEventInTx(
        c,
        claim.workflow.id,
        snapshot,
        'OWNER_BUDGET_EXHAUSTED',
        budgetGate.detail,
        {
          ...metadata,
          failureClass: 'owner_budget_exhausted',
          responsibility: 'owner',
          nextStep: defaultRootNextStep('OWNER_BUDGET_EXHAUSTED'),
        },
      )
      return ok<RootDeliveryReconcileResult>({
        kind: 'blocked',
        code: 'OWNER_BUDGET_EXHAUSTED',
        detail: budgetGate.detail,
      })
    }

    return ok(null)
  })
}

type SpawnDeltaRepairOutcome =
  | { readonly kind: 'spawned'; readonly newGraphVersion: number; readonly deltaNodeKey: string }
  | { readonly kind: 'blocked'; readonly code: string; readonly detail: string }

async function spawnRootDeltaRepairInTx(
  c: PoolClient,
  claim: ManagedWorkflowClaim,
  snapshot: RootVerificationPrecheckSnapshot,
  nodes: readonly ManagedWorkflowNode[],
  failureCode: string,
  failureDetail: string,
  acceptanceItems: readonly string[],
  now: string,
  unlockToReady: boolean,
  metadata?: RootVerificationFailureMetadata,
): Promise<Result<SpawnDeltaRepairOutcome>> {
  const verified = await verifyRootSettlementSnapshotInTx(c, claim, snapshot)
  if (!verified.ok) {
    return verified
  }
  const workflow = claim.workflow
  const currentVersion = snapshot.graphVersion
  const priorRoundCount = nodes.filter((n) => n.node_key.startsWith(DELTA_NODE_PREFIX)).length
  const progressFingerprint =
    metadata?.progressFingerprint ??
    computeRootDefectProgressFingerprint({
      failureCode,
      failureDetail,
      ...(metadata === undefined ? {} : { metadata }),
    })
  const enrichedMetadata: RootVerificationFailureMetadata = {
    ...metadata,
    failureClass: classifyRootFailureClass(failureCode, metadata?.failureClass),
    progressFingerprint,
    usedRepairRounds: priorRoundCount,
  }

  const autonomyCaps = await readRepoAutonomyCapabilitiesInTx(c, workflow.repo_id)
  const highAutonomy = autonomyCaps.autoReworkAndRootRecovery

  if (
    failureCode === 'INTEGRATION_MERGE_CONFLICT' &&
    metadata?.conflictFingerprint !== undefined &&
    metadata.conflictFingerprint !== ''
  ) {
    const repeatedConflict = await c.query<{ count: number }>(
      `SELECT count(*)::int AS count
       FROM managed_workflow_event
       WHERE workflow_id=$1
         AND type='ManagedWorkflowDeltaRepairSpawned'
         AND payload->>'failureCode'='INTEGRATION_MERGE_CONFLICT'
         AND payload->>'conflictFingerprint'=$2`,
      [workflow.id, metadata.conflictFingerprint],
    )
    if ((repeatedConflict.rows[0]?.count ?? 0) > 0) {
      const conflictNoProgDetail = `INTEGRATION_CONFLICT_NO_PROGRESS: 合流冲突指纹（${metadata.conflictFingerprint.slice(0, 12)}）无新进展，停止重复派单并切换处置策略`
      await recordRootVerificationFailedEventInTx(
        c,
        workflow.id,
        snapshot,
        'INTEGRATION_CONFLICT_NO_PROGRESS',
        conflictNoProgDetail,
        {
          ...enrichedMetadata,
          responsibility: defaultRootResponsibility(
            'INTEGRATION_CONFLICT_NO_PROGRESS',
            highAutonomy,
          ),
          nextStep: defaultRootNextStep('INTEGRATION_CONFLICT_NO_PROGRESS', highAutonomy),
        },
      )
      return ok({
        kind: 'blocked',
        code: 'INTEGRATION_CONFLICT_NO_PROGRESS',
        detail: conflictNoProgDetail,
      })
    }
  }

  const rootHistory = (
    await c.query<{ seq: number; type: string; payload: Record<string, unknown> }>(
      `SELECT seq, type, payload
       FROM managed_workflow_event
       WHERE workflow_id=$1
         AND type IN (
           'ManagedWorkflowRootVerificationFailed',
           'ManagedWorkflowRetryRequested',
           'ManagedWorkflowRootGateAutoResumed',
           'ManagedWorkflowRootStrategySwitched'
         )
       ORDER BY seq ASC`,
      [workflow.id],
    )
  ).rows

  const deltaSpawnFailures = rootHistory.filter(
    (ev) =>
      ev.type === 'ManagedWorkflowRootVerificationFailed' &&
      typeof ev.payload.deltaNodeKey === 'string' &&
      ev.payload.deltaNodeKey !== '',
  )
  const lastDeltaSpawnFail = deltaSpawnFailures.at(-1)
  const lastResetSeq = rootHistory
    .filter(
      (ev) =>
        ev.type === 'ManagedWorkflowRootGateAutoResumed' ||
        ev.type === 'ManagedWorkflowRootStrategySwitched' ||
        (ev.type === 'ManagedWorkflowRetryRequested' &&
          ev.payload.reason === 'retry_root_verification'),
    )
    .reduce((maxSeq, ev) => Math.max(maxSeq, ev.seq), 0)
  const roundsSinceSliceReset = deltaSpawnFailures.filter((ev) => ev.seq > lastResetSeq).length

  const latestSwitch = rootHistory
    .filter((ev) => ev.type === 'ManagedWorkflowRootStrategySwitched')
    .at(-1)
  const unlockedByStrategySwitch =
    latestSwitch !== undefined &&
    latestSwitch.seq > (lastDeltaSpawnFail?.seq ?? 0) &&
    latestSwitch.payload.strategy === 'guided_repair'
  const repairGuidance = unlockedByStrategySwitch
    ? typeof latestSwitch.payload.repairGuidance === 'string'
      ? latestSwitch.payload.repairGuidance
      : undefined
    : undefined

  const lastFailFingerprint =
    typeof lastDeltaSpawnFail?.payload.progress_fingerprint === 'string'
      ? lastDeltaSpawnFail.payload.progress_fingerprint
      : null
  const lastFailTreeSha =
    typeof lastDeltaSpawnFail?.payload.tree_sha === 'string'
      ? lastDeltaSpawnFail.payload.tree_sha
      : null
  const sameFingerprint =
    lastFailFingerprint !== null && lastFailFingerprint === progressFingerprint
  const sameTreeSha =
    metadata?.treeSha !== undefined &&
    lastFailTreeSha !== null &&
    lastFailTreeSha === metadata.treeSha
  const hasNewProgress = lastDeltaSpawnFail === undefined || (!sameFingerprint && !sameTreeSha)

  if (!hasNewProgress && !unlockedByStrategySwitch) {
    const noProgressDetail = `已连续遇到重复无进展根验证失败（${failureCode}，已用修复轮次 ${priorRoundCount}），停止空转派生增量修复票：${failureDetail}`
    await recordRootVerificationFailedEventInTx(
      c,
      workflow.id,
      snapshot,
      'ROOT_VERIFY_NO_PROGRESS',
      noProgressDetail,
      {
        ...enrichedMetadata,
        responsibility: defaultRootResponsibility('ROOT_VERIFY_NO_PROGRESS', highAutonomy),
        nextStep: defaultRootNextStep('ROOT_VERIFY_NO_PROGRESS', highAutonomy),
      },
    )
    return ok({
      kind: 'blocked',
      code: 'ROOT_VERIFY_NO_PROGRESS',
      detail: noProgressDetail,
    })
  }

  const canContinueHighAutonomyWithProgress =
    highAutonomy && hasNewProgress && priorRoundCount < MAX_AUTONOMOUS_ROOT_DELTA_ROUNDS
  if (
    priorRoundCount >= MAX_AUTONOMOUS_ROOT_DELTA_ROUNDS ||
    (roundsSinceSliceReset >= MAX_ROOT_DELTA_ROUNDS && !canContinueHighAutonomyWithProgress)
  ) {
    const limitDetail = `已达当前切片最小返工上限（累计 ${priorRoundCount} 轮，本切片 ${roundsSinceSliceReset}/${MAX_ROOT_DELTA_ROUNDS}），最后失败：${failureCode} - ${failureDetail}`
    await recordRootVerificationFailedEventInTx(
      c,
      workflow.id,
      snapshot,
      'ROOT_DELTA_REPAIR_LIMIT',
      limitDetail,
      {
        ...enrichedMetadata,
        responsibility: defaultRootResponsibility('ROOT_DELTA_REPAIR_LIMIT', highAutonomy),
        nextStep: defaultRootNextStep('ROOT_DELTA_REPAIR_LIMIT', highAutonomy),
      },
    )
    return ok({
      kind: 'blocked',
      code: 'ROOT_DELTA_REPAIR_LIMIT',
      detail: limitDetail,
    })
  }

  const graphRow = (
    await c.query<{ plan: JstackRoutePlan }>(
      'SELECT plan FROM managed_workflow_graph WHERE workflow_id=$1 AND version=$2 FOR UPDATE',
      [workflow.id, currentVersion],
    )
  ).rows[0]
  if (graphRow === undefined) {
    return err(makeError('PROTOCOL_ERROR', `找不到当前图版本 v${currentVersion}`))
  }

  const round = priorRoundCount + 1
  const deltaNodeKey = `${DELTA_NODE_PREFIX}${round}`
  const leafKeys = nodes
    .filter((candidate) => !nodes.some((other) => other.depends_on.includes(candidate.node_key)))
    .map((n) => n.node_key)
  const deltaTicketId = `${workflow.id.slice(0, 8)}-DELTA-${round}`
  const guidedItems = repairGuidance
    ? [`[天问策略指导] ${repairGuidance}`, ...acceptanceItems]
    : acceptanceItems
  const dedupedAcceptance = [...new Set(guidedItems.map((s) => s.trim()).filter(Boolean))]
  if (dedupedAcceptance.length === 0) {
    dedupedAcceptance.push(
      `修复并验证根工作流交付缺口（${failureCode}）：${failureDetail.slice(0, 600)}`,
    )
  }
  const deltaTicket: JstackRoutePlan['tickets'][number] = {
    key: deltaNodeKey,
    ticket_id: deltaTicketId,
    title: `最小增量修复 #${round}：${failureCode}`,
    description:
      `[Root Integration Delta Repair R${round}]\n` +
      `Failure: ${failureCode} - ${failureDetail}\n` +
      (repairGuidance ? `Supervisor Guidance: ${repairGuidance}\n` : '') +
      `Scope boundary preserved: [${workflow.scope_paths.join(', ')}]`,
    size: 'S',
    depends_on: leafKeys.length > 0 ? leafKeys : nodes.slice(-1).map((n) => n.node_key),
    scope_paths: [...workflow.scope_paths],
    acceptance: dedupedAcceptance.slice(0, 200),
  }

  const nextPlan: JstackRoutePlan = {
    ...graphRow.plan,
    tickets: [...graphRow.plan.tickets, deltaTicket],
  }
  const nextPlanDigest = routePlanDigest(nextPlan)
  const nextVersion = currentVersion + 1

  await c.query(
    `UPDATE managed_workflow_graph
     SET status='SUPERSEDED', invalidated_reason=$3
     WHERE workflow_id=$1 AND version=$2`,
    [workflow.id, currentVersion, `root verification delta repair (${failureCode})`],
  )
  await c.query(
    `INSERT INTO managed_workflow_graph(workflow_id,version,plan_digest,plan,status,invalidated_reason)
     VALUES($1,$2,$3,$4::jsonb,'COMMITTED',$5)`,
    [
      workflow.id,
      nextVersion,
      nextPlanDigest,
      JSON.stringify(nextPlan),
      `delta repair round ${round}`,
    ],
  )

  const nodesByKey = new Map<string, string>()
  for (const prev of nodes) {
    const carriedId = randomUUID()
    nodesByKey.set(prev.node_key, carriedId)
    await c.query(
      `INSERT INTO managed_workflow_node(
         id,workflow_id,graph_version,node_key,ticket_id,external_issue,ticket_title,
         ticket_size,depends_on,scope_paths,acceptance,status,
         ticket_task_id,base_commit,worktree_path,output_commit,last_error
       ) VALUES($1,$2,$3,$4,$5,NULL,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,'ARCHIVED',NULL,$11,$12,$13,NULL)`,
      [
        carriedId,
        workflow.id,
        nextVersion,
        prev.node_key,
        prev.ticket_id,
        prev.ticket_title,
        prev.ticket_size,
        JSON.stringify(prev.depends_on),
        JSON.stringify(prev.scope_paths),
        JSON.stringify(prev.acceptance),
        prev.base_commit,
        prev.worktree_path,
        prev.output_commit,
      ],
    )
  }

  const deltaNodeId = randomUUID()
  nodesByKey.set(deltaNodeKey, deltaNodeId)
  await c.query(
    `INSERT INTO managed_workflow_node(
       id,workflow_id,graph_version,node_key,ticket_id,external_issue,ticket_title,
       ticket_size,depends_on,scope_paths,acceptance,status
     ) VALUES($1,$2,$3,$4,$5,NULL,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,'PENDING')`,
    [
      deltaNodeId,
      workflow.id,
      nextVersion,
      deltaTicket.key,
      deltaTicket.ticket_id,
      deltaTicket.title,
      deltaTicket.size,
      JSON.stringify(deltaTicket.depends_on),
      JSON.stringify(deltaTicket.scope_paths),
      JSON.stringify(deltaTicket.acceptance),
    ],
  )

  await c.query(
    unlockToReady
      ? `UPDATE managed_workflow
         SET current_graph_version=$2,
             status='READY',
             last_error=NULL,
             lease_token=NULL,
             lease_until=NULL,
             max_attempts=GREATEST(max_attempts, attempts + 6),
             updated_at=$3
         WHERE id=$1`
      : `UPDATE managed_workflow
         SET current_graph_version=$2,
             max_attempts=GREATEST(max_attempts, attempts + 6),
             updated_at=$3
         WHERE id=$1`,
    [workflow.id, nextVersion, now],
  )

  await bindWorkflowPlanObligationsInTx(c, {
    workflowId: workflow.id,
    completionTarget: workflow.completion_target,
    fallbackTitle: deltaTicket.title,
    tickets: nextPlan.tickets,
    nodesByKey,
    reason: `root_delta_repair_r${round}`,
    now,
  })

  await recordRootVerificationFailedEventInTx(
    c,
    workflow.id,
    snapshot,
    failureCode,
    failureDetail,
    {
      ...enrichedMetadata,
      usedRepairRounds: round,
      responsibility: defaultRootResponsibility(failureCode, highAutonomy),
      nextStep: defaultRootNextStep(failureCode, highAutonomy),
    },
    { deltaNodeKey, nextGraphVersion: nextVersion },
  )
  await workflowEvent(c, workflow.id, 'ManagedWorkflowDeltaRepairSpawned', {
    round,
    fromGraphVersion: currentVersion,
    toGraphVersion: nextVersion,
    deltaNodeKey,
    deltaTicketId,
    acceptance: dedupedAcceptance,
    failureCode,
    failure_class: enrichedMetadata.failureClass,
    progress_fingerprint: progressFingerprint,
    ...(metadata?.conflictFiles !== undefined ? { conflictFiles: metadata.conflictFiles } : {}),
    ...(metadata?.conflictFingerprint !== undefined
      ? { conflictFingerprint: metadata.conflictFingerprint }
      : {}),
  })
  if (unlockToReady) {
    await workflowEvent(c, workflow.id, 'ManagedWorkflowStatusChanged', {
      from: workflow.status,
      to: 'READY',
      action: 'planned',
      error: null,
    })
  }

  return ok({ kind: 'spawned', newGraphVersion: nextVersion, deltaNodeKey })
}

async function executeRootDeltaRepairOrPause(
  claim: ManagedWorkflowClaim,
  snapshot: RootVerificationPrecheckSnapshot,
  nodes: readonly ManagedWorkflowNode[],
  failureCode: string,
  failureDetail: string,
  acceptanceItems: readonly string[],
  now: string,
  unlockDeltaToReady: boolean,
  metadata?: RootVerificationFailureMetadata,
): Promise<Result<RootDeliveryReconcileResult>> {
  const authOrBudget = await checkRootAuthorityAndOwnerBudgetOnFailure(
    claim,
    snapshot,
    now,
    failureCode,
    failureDetail,
    metadata,
  )
  if (!authOrBudget.ok) return err(authOrBudget.error)
  if (authOrBudget.value !== null) return ok(authOrBudget.value)

  const spawned = await asRole('keel_control', (c) =>
    spawnRootDeltaRepairInTx(
      c,
      claim,
      snapshot,
      nodes,
      failureCode,
      failureDetail,
      acceptanceItems,
      now,
      unlockDeltaToReady,
      metadata,
    ),
  )
  if (!spawned.ok) {
    if (spawned.error.kind === 'CONFLICT') return err(spawned.error)
    return ok({
      kind: 'blocked',
      code: spawned.error.kind,
      detail: spawned.error.detail,
    })
  }
  if (spawned.value.kind === 'blocked') {
    return ok({
      kind: 'blocked',
      code: spawned.value.code,
      detail: spawned.value.detail,
    })
  }
  return ok({
    kind: 'delta_spawned',
    newGraphVersion: spawned.value.newGraphVersion,
    deltaNodeKey: spawned.value.deltaNodeKey,
    failureCode,
    failureDetail,
  })
}

/**
 * 工作流所有节点均达到 `ARCHIVED` 后，在结算为 `DONE` 前执行最终组合与逐条需求义务核验；
 * 若发现未覆盖条款（如漏第 16 项）、陈旧/竞态证据或组合接口回归，自动追加最小增量修复节点并保持非终态。
 */
export async function reconcileWorkflowRootDelivery(
  claim: ManagedWorkflowClaim,
  routePackage: JstackRoutePackage,
  options: {
    readonly pullRequests?: PullRequestStateGateway
    readonly verifyRootIntegration?: RootIntegrationVerifyHook
    readonly deferPassedSettlement?: boolean
    readonly unlockDeltaToReady?: boolean
    readonly verificationTimeoutMs?: number
    readonly now?: string
  } = {},
): Promise<Result<RootDeliveryReconcileResult>> {
  const workflow = claim.workflow
  if (routePackage.content_digest !== workflow.package_digest) {
    return err(makeError('STALE_EVIDENCE', '根验收的路线包与工作流绑定不一致'))
  }
  const now = options.now ?? new Date().toISOString()

  const precheck = await asRole('keel_control', async (c) => {
    const wfRow = (
      await c.query<{
        repo_id: string
        status: ManagedWorkflow['status']
        current_graph_version: number
        completion_target: ManagedWorkflow['completion_target']
      }>(
        `SELECT repo_id, status, current_graph_version, completion_target
         FROM managed_workflow WHERE id=$1`,
        [workflow.id],
      )
    ).rows[0]
    if (wfRow === undefined) {
      return { skip: false as const, error: makeError('NOT_FOUND', '找不到 managed workflow') }
    }
    const specSyncGate = await readWorkflowSpecSyncGateInTx(c, workflow.id)
    if (specSyncGate?.blocking === true) {
      return {
        skip: false as const,
        blocked: {
          kind: 'blocked' as const,
          code: 'SPEC_SYNC_INCOMPLETE',
          detail: specSyncGate.detail ?? '工作流需求同步未读全或失败，补齐前禁止最终结案',
        },
      }
    }
    const pendingRootDecision = await c.query(
      `SELECT 1 FROM managed_decision_request
       WHERE project_id=$1
         AND managed_ticket_task_id IS NULL
         AND node_id = ('root:' || $2::text)
         AND status IN ('OPEN', 'PROCESSING', 'WAITING_HUMAN')
       LIMIT 1`,
      [wfRow.repo_id, workflow.id],
    )
    if (wfRow.status === 'WAITING_HUMAN' || pendingRootDecision.rowCount !== 0) {
      return {
        skip: false as const,
        blocked: {
          kind: 'blocked' as const,
          code: 'ROOT_DECISION_PENDING',
          detail: 'workflow 根级人工决策尚未答复，拒绝执行根验收',
        },
      }
    }
    const nodes = await listWorkflowNodesInTx(c, workflow.id, wfRow.current_graph_version)
    if (nodes.length === 0 || !nodes.every((n) => n.status === 'ARCHIVED')) {
      return { skip: true as const }
    }
    const ledgerQuery = await queryWorkflowObligationLedgerInTx(c, workflow.id)
    if (!ledgerQuery.ok) return { skip: false as const, error: ledgerQuery.error }

    const existingPassed = (
      await c.query<{ payload: WorkflowRootVerificationReport }>(
        `SELECT payload
         FROM managed_workflow_event
         WHERE workflow_id=$1 AND type='ManagedWorkflowRootVerificationPassed'
         ORDER BY seq DESC LIMIT 1`,
        [workflow.id],
      )
    ).rows[0]?.payload
    if (
      wfRow.status === 'DONE' &&
      existingPassed !== undefined &&
      existingPassed.status === 'PASSED' &&
      existingPassed.graph_version === wfRow.current_graph_version &&
      existingPassed.ledger_revision === ledgerQuery.value.ledger_revision &&
      existingPassed.completion_target === wfRow.completion_target
    ) {
      return { skip: false as const, idempotentReport: existingPassed }
    }

    const validEvidence = (
      await c.query<ManagedWorkflowEvidence>(
        `SELECT * FROM managed_workflow_evidence
         WHERE workflow_id=$1 AND status='VALID'
         ORDER BY created_at ASC`,
        [workflow.id],
      )
    ).rows

    const nodeSnapshots: Record<
      string,
      {
        readonly outputCommit: string | null
        readonly archiveDigest: string | null
        readonly verifyDigest: string | null
        readonly reviewDigest: string | null
      }
    > = {}
    for (const node of nodes) {
      const archiveEv = resolveNodeArchiveEvidence(node, validEvidence)
      const stageHead =
        asNonEmptyString(objectRecord(archiveEv?.evidence)?.head_sha) ??
        node.output_commit ??
        archiveEv?.input_commit ??
        null
      const verifyEv =
        archiveEv !== undefined && stageHead !== null
          ? resolveStageEvidenceForArchive(archiveEv, 'verify', stageHead, validEvidence)
          : undefined
      const reviewEv =
        archiveEv !== undefined && stageHead !== null
          ? resolveStageEvidenceForArchive(archiveEv, 'review', stageHead, validEvidence)
          : undefined
      nodeSnapshots[node.node_key] = {
        outputCommit: node.output_commit,
        archiveDigest: archiveEv?.evidence_digest ?? null,
        verifyDigest: verifyEv?.evidence_digest ?? null,
        reviewDigest: reviewEv?.evidence_digest ?? null,
      }
    }

    const repoTimeoutRow = (
      await c.query<{ check_timeout_ms: number | null }>(
        'SELECT check_timeout_ms FROM repo WHERE id = $1 LIMIT 1',
        [wfRow.repo_id],
      )
    ).rows[0]
    const repoCheckTimeoutMs =
      typeof repoTimeoutRow?.check_timeout_ms === 'number' &&
      Number.isSafeInteger(repoTimeoutRow.check_timeout_ms) &&
      repoTimeoutRow.check_timeout_ms > 0
        ? repoTimeoutRow.check_timeout_ms
        : null
    const priorTimeoutDeferredRow = (
      await c.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM managed_workflow_event
         WHERE workflow_id = $1
           AND type = 'ManagedWorkflowRootVerificationDeferred'
           AND (payload->>'graphVersion')::int = $2
           AND payload->>'error_kind' IN ('RUN_TIMEOUT', 'RUN_STALLED')`,
        [workflow.id, wfRow.current_graph_version],
      )
    ).rows[0]
    const priorTimeoutDeferredCount = Number(priorTimeoutDeferredRow?.count ?? '0')

    return {
      skip: false as const,
      nodes,
      ledger: ledgerQuery.value,
      validEvidence,
      repoCheckTimeoutMs,
      priorTimeoutDeferredCount: Number.isFinite(priorTimeoutDeferredCount)
        ? priorTimeoutDeferredCount
        : 0,
      precheckSnapshot: {
        graphVersion: wfRow.current_graph_version,
        ledgerRevision: ledgerQuery.value.ledger_revision,
        completionTarget: wfRow.completion_target,
        nodeSnapshots,
      } satisfies RootVerificationPrecheckSnapshot,
    }
  })

  if (precheck.skip) {
    return ok({
      kind: 'blocked',
      code: 'NODES_NOT_ARCHIVED',
      detail: 'workflow 仍有未归档节点',
    })
  }
  if ('blocked' in precheck && precheck.blocked !== undefined) return ok(precheck.blocked)
  if ('error' in precheck && precheck.error !== undefined) return err(precheck.error)
  if ('idempotentReport' in precheck && precheck.idempotentReport !== undefined) {
    return ok({
      kind: 'passed',
      report: precheck.idempotentReport,
      alreadySettled: true,
    })
  }

  const {
    nodes,
    ledger,
    validEvidence,
    repoCheckTimeoutMs,
    priorTimeoutDeferredCount,
    precheckSnapshot,
  } = precheck
  const unlockDeltaToReady = options.unlockDeltaToReady === true

  const nodeEvidenceMap = new Map<string, VerifiedNodeEvidenceRecord>()
  const childLeafNodesMap = new Map<string, readonly ManagedWorkflowNode[]>()
  for (const node of nodes) {
    const verified = await asRole('keel_control', (c) =>
      verifyNodeEvidenceAndTarget(c, workflow, node, validEvidence, options.pullRequests),
    )
    if (!verified.ok) return verified
    const verifiedVal = verified.value
    if (!verifiedVal.ok) {
      if (verifiedVal.kind === 'blocked') {
        return recordRootVerificationBlockedWithLease(
          claim,
          precheckSnapshot,
          verifiedVal.code,
          verifiedVal.detail,
        )
      }
      return executeRootDeltaRepairOrPause(
        claim,
        precheckSnapshot,
        nodes,
        verifiedVal.code,
        verifiedVal.detail,
        node.acceptance,
        now,
        unlockDeltaToReady,
      )
    }
    nodeEvidenceMap.set(node.node_key, verifiedVal)
    if (verifiedVal.childLeafNodes.length > 0) {
      childLeafNodesMap.set(node.node_key, verifiedVal.childLeafNodes)
    }
  }

  // 逐条核对需求义务覆盖、阶段细粒度验证结论与修订版本号（禁止未单独核验直接放行）
  const activeObligations = ledger.obligations.filter(
    (o) => o.status === 'ACTIVE' && o.assignment_mode !== 'waived',
  )
  const missingOrStale: RequirementObligationView[] = []
  const supersededVerifiedBinding = new Map<string, ObligationEvidenceBinding>()
  {
    const childLedgerCache = new Map<
      string,
      Awaited<ReturnType<typeof queryWorkflowObligationLedgerInTx>>
    >()
    const nodeByKey = new Map(nodes.map((n) => [n.node_key, n]))
    for (const obl of activeObligations) {
      const supersededKey = obl.assigned_node_keys.find(
        (key) => nodeEvidenceMap.get(key)?.supersededChildDelivered === true,
      )
      if (supersededKey !== undefined) {
        const parentNode = nodeByKey.get(supersededKey)
        const childWfId = (parentNode?.last_error ?? '')
          .slice(REPLAN_DELIVERED_ERROR_PREFIX.length)
          .trim()
        if (childWfId === '') {
          missingOrStale.push(obl)
          continue
        }
        let childLedgerRes = childLedgerCache.get(childWfId)
        if (childLedgerRes === undefined) {
          childLedgerRes = await asRole('keel_control', (c) =>
            queryWorkflowObligationLedgerInTx(c, childWfId),
          )
          childLedgerCache.set(childWfId, childLedgerRes)
        }
        if (!childLedgerRes.ok) {
          missingOrStale.push(obl)
          continue
        }
        const childObl = childLedgerRes.value.obligations.find(
          (co) =>
            co.status === 'ACTIVE' &&
            (co.obligation_id === obl.obligation_id || co.text_digest === obl.text_digest),
        )
        if (
          childObl === undefined ||
          childObl.coverage_status !== 'SATISFIED' ||
          childObl.satisfied_by === null ||
          childObl.satisfied_by.ledger_revision < obl.min_valid_ledger_revision
        ) {
          missingOrStale.push(obl)
          continue
        }
        supersededVerifiedBinding.set(obl.obligation_id, childObl.satisfied_by)
        continue
      }
      if (obl.coverage_status === 'UNCOVERED' || obl.coverage_status === 'STALE_REVISION') {
        missingOrStale.push(obl)
        continue
      }
      // #721-37 / #721-30：明确交由根门负责的 root_only 义务（含人工改派 root_only、PR 元数据与柔性规划根级兜底）
      // 由下方的根级组合验证 + 根级交付文件核查统一检验，前置不误判为缺失子票回执
      if (obl.satisfied_by === null && isAutoRootSatisfiableObligation(obl)) {
        continue
      }
      if (obl.satisfied_by === null) {
        missingOrStale.push(obl)
        continue
      }
      const boundNodeEv = nodeEvidenceMap.get(obl.satisfied_by.node_key)
      const expectedStageEv =
        obl.satisfied_by.stage === 'review'
          ? boundNodeEv?.reviewEv
          : obl.satisfied_by.stage === 'verify'
            ? boundNodeEv?.verifyEv
            : undefined
      const expectedStageDigest = expectedStageEv?.evidence_digest
      if (
        boundNodeEv === undefined ||
        expectedStageEv === undefined ||
        expectedStageDigest === undefined ||
        obl.satisfied_by.evidence_digest !== expectedStageDigest ||
        obl.satisfied_by.ledger_revision < obl.min_valid_ledger_revision ||
        (obl.satisfied_by.commit_sha !== boundNodeEv.outputCommit &&
          obl.satisfied_by.commit_sha !== boundNodeEv.stageHeadSha) ||
        (obl.satisfied_by.diff_digest !== undefined &&
          obl.satisfied_by.diff_digest !== expectedStageEv.diff_digest)
      ) {
        missingOrStale.push(obl)
      }
    }
  }

  if (missingOrStale.length > 0) {
    const hasStaleOrUncovered = missingOrStale.some(
      (o) =>
        o.coverage_status === 'STALE_REVISION' ||
        o.min_valid_ledger_revision > 1 ||
        (o.satisfied_by !== null && o.satisfied_by.ledger_revision < o.min_valid_ledger_revision),
    )
    const hasOnlyMissingReceipt =
      !hasStaleOrUncovered &&
      missingOrStale.every((o) => o.satisfied_by === null && o.assigned_node_keys.length > 0)
    const failureCode = hasStaleOrUncovered
      ? 'STALE_EVIDENCE'
      : hasOnlyMissingReceipt
        ? 'OBLIGATION_VERIFICATION_MISSING'
        : 'UNCOVERED_OBLIGATIONS'
    const failureDetail = `需求账本仍有 ${missingOrStale.length} 条未覆盖、缺失逐项验证或证据过期条款：[${missingOrStale
      .slice(0, 5)
      .map((o) => o.text)
      .join('；')}]`
    const acceptanceForMissing = missingOrStale.map((o) =>
      o.satisfied_by === null && o.assigned_node_keys.length > 0
        ? `补验或补齐 [${o.obligation_id}] ${o.text}`
        : `[${o.obligation_id}] ${o.text}`,
    )
    return executeRootDeltaRepairOrPause(
      claim,
      precheckSnapshot,
      nodes,
      failureCode,
      failureDetail,
      acceptanceForMissing,
      now,
      unlockDeltaToReady,
      {
        errorKind: hasStaleOrUncovered ? 'STALE_EVIDENCE' : 'STAGE_GATE_FAILED',
        retryable: false,
        failureClass: hasStaleOrUncovered ? 'evidence_invalid' : 'code_defect',
        missingObligationIds: missingOrStale.map((o) => o.obligation_id),
      },
    )
  }

  const baseVerificationTimeoutMs =
    options.verificationTimeoutMs ?? repoCheckTimeoutMs ?? DEFAULT_ROOT_VERIFICATION_TIMEOUT_MS
  const effectiveVerificationTimeoutMs =
    priorTimeoutDeferredCount > 0
      ? Math.max(
          baseVerificationTimeoutMs,
          Math.min(baseVerificationTimeoutMs * 2, MAX_SCALED_ROOT_VERIFICATION_TIMEOUT_MS),
        )
      : baseVerificationTimeoutMs

  const combined = await runCombinedCandidateVerification(
    claim,
    nodes,
    nodeEvidenceMap,
    childLeafNodesMap,
    options.verifyRootIntegration,
    effectiveVerificationTimeoutMs,
  )
  if (!combined.ok) return combined
  const combinedVal = combined.value
  if (!combinedVal.ok) {
    const authOrBudget = await checkRootAuthorityAndOwnerBudgetOnFailure(
      claim,
      precheckSnapshot,
      now,
      combinedVal.code,
      combinedVal.detail,
      combinedVal.metadata,
    )
    if (!authOrBudget.ok) return err(authOrBudget.error)
    if (authOrBudget.value !== null) return ok(authOrBudget.value)

    if (combinedVal.kind === 'auth_blocked') {
      return recordRootVerificationBlockedWithLease(
        claim,
        precheckSnapshot,
        combinedVal.code,
        combinedVal.detail,
        combinedVal.metadata,
      )
    }
    if (combinedVal.kind === 'transient_infra') {
      return recordRootVerificationDeferredWithLease(
        claim,
        precheckSnapshot,
        nodes,
        combinedVal.code,
        combinedVal.detail,
        now,
        combinedVal.metadata,
      )
    }
    if (combinedVal.kind === 'blocked') {
      return recordRootVerificationBlockedWithLease(
        claim,
        precheckSnapshot,
        combinedVal.code,
        combinedVal.detail,
        combinedVal.metadata,
      )
    }
    const acceptanceForIntegration = [
      `修复并复验组合集成失败（${combinedVal.code}）：${combinedVal.detail.slice(0, 600)}`,
    ]
    return executeRootDeltaRepairOrPause(
      claim,
      precheckSnapshot,
      nodes,
      combinedVal.code,
      combinedVal.detail,
      acceptanceForIntegration,
      now,
      unlockDeltaToReady,
      combinedVal.metadata,
    )
  }

  // 最终提交内容核查：
  // 1. 始终禁止集成提交相对工作流基线新增被 `.gitignore` 忽略的文件（严禁 `git add -f`）；
  // 2. 根据 repo.deliverable_path_gate（strict / escalate_human / off）核对显式声明的交付文件。
  const repoGateConfig = await asRole('keel_control', async (c) => {
    const r = await c.query<{
      deliverable_path_gate: 'strict' | 'escalate_human' | 'off'
      local_path: string | null
    }>(`SELECT deliverable_path_gate, local_path FROM repo WHERE id = $1`, [claim.workflow.repo_id])
    return r.rows[0] ?? { deliverable_path_gate: 'strict' as const, local_path: null }
  })
  const deliverableGateMode = repoGateConfig.deliverable_path_gate
  const candidateGitDirs = [
    ...nodes
      .map((node) => node.worktree_path)
      .filter((p): p is string => typeof p === 'string' && p.trim() !== ''),
    ...(repoGateConfig.local_path === null ? [] : [repoGateConfig.local_path]),
  ]
  let inspectionRepoDir: string | null = null
  for (const dir of candidateGitDirs) {
    if (await commitExists(dir, combinedVal.integratedCommit)) {
      inspectionRepoDir = dir
      break
    }
  }
  if (inspectionRepoDir !== null) {
    const effDeltaRes = await computeEffectiveBranchDelta(
      inspectionRepoDir,
      claim.workflow.baseline_commit,
      combinedVal.integratedCommit,
    )
    if (!effDeltaRes.ok) {
      return recordRootVerificationBlockedWithLease(
        claim,
        precheckSnapshot,
        'GITIGNORED_CHECK_FAILED',
        `无法计算集成提交 ${combinedVal.integratedCommit.slice(0, 7)} 的有效分支增量：${effDeltaRes.error.detail}`,
        {
          integratedCommit: combinedVal.integratedCommit,
          treeSha: combinedVal.treeSha,
          contractDigest: combinedVal.contractDigest,
          errorKind: 'WORKSPACE_ERROR',
          retryable: false,
        },
      )
    }
    const addedRes = await addedFilesBetween(
      inspectionRepoDir,
      effDeltaRes.value.effectiveBaseSha,
      combinedVal.integratedCommit,
    )
    if (!addedRes.ok) {
      return recordRootVerificationBlockedWithLease(
        claim,
        precheckSnapshot,
        'GITIGNORED_CHECK_FAILED',
        `无法读取集成提交 ${combinedVal.integratedCommit.slice(0, 7)} 的新增文件列表：${addedRes.error.detail}`,
        {
          integratedCommit: combinedVal.integratedCommit,
          treeSha: combinedVal.treeSha,
          contractDigest: combinedVal.contractDigest,
          errorKind: 'WORKSPACE_ERROR',
          retryable: false,
        },
      )
    }
    const deltaChangedSet = new Set(effDeltaRes.value.changedFiles)
    const addedOwnFiles = addedRes.value.filter((f) => deltaChangedSet.has(f))
    if (addedOwnFiles.length > 0) {
      const ignoredAddedRes = await findGitIgnoredPaths(inspectionRepoDir, addedOwnFiles)
      if (!ignoredAddedRes.ok) {
        return recordRootVerificationBlockedWithLease(
          claim,
          precheckSnapshot,
          'GITIGNORED_CHECK_FAILED',
          `无法校验集成提交 ${combinedVal.integratedCommit.slice(0, 7)} 的 .gitignore 状态：${ignoredAddedRes.error.detail}`,
          {
            integratedCommit: combinedVal.integratedCommit,
            treeSha: combinedVal.treeSha,
            contractDigest: combinedVal.contractDigest,
            errorKind: 'WORKSPACE_ERROR',
            retryable: false,
          },
        )
      }
      if (ignoredAddedRes.value.size > 0) {
        const forbidden = [...ignoredAddedRes.value].sort()
        return recordRootVerificationBlockedWithLease(
          claim,
          precheckSnapshot,
          'GITIGNORED_FILE_FORBIDDEN',
          `集成提交 ${combinedVal.integratedCommit.slice(0, 7)} 包含被 .gitignore 忽略的新增文件（禁止 git add -f）：${forbidden.join(', ')}`,
          {
            integratedCommit: combinedVal.integratedCommit,
            treeSha: combinedVal.treeSha,
            contractDigest: combinedVal.contractDigest,
            errorKind: 'STAGE_GATE_FAILED',
            retryable: false,
            failureClass: 'code_defect',
          },
        )
      }
    }
  }

  const obligationsRequiringFiles =
    deliverableGateMode === 'off'
      ? []
      : activeObligations.filter((obl) => extractExplicitRepoFilePaths(obl.text).length > 0)
  if (obligationsRequiringFiles.length > 0 && combinedVal.treeFiles === null) {
    return recordRootVerificationBlockedWithLease(
      claim,
      precheckSnapshot,
      'CANDIDATE_COMMIT_UNAVAILABLE',
      `需求条款声明了仓库交付文件，但无法读取集成提交 ${combinedVal.integratedCommit.slice(0, 7)} 的 Git 文件树`,
      {
        integratedCommit: combinedVal.integratedCommit,
        treeSha: combinedVal.treeSha,
        contractDigest: combinedVal.contractDigest,
      },
    )
  }
  if (deliverableGateMode !== 'off' && combinedVal.treeFiles !== null) {
    // 根验收站在整个合并候选提交上核查交付文件：始终包含通配 `*` 以允许 discoverManifestSubappDirs 解析子应用相对路径（#721-3）
    const workflowAllScopePaths = [
      '*',
      ...claim.workflow.scope_paths,
      ...nodes.flatMap((node) => node.scope_paths),
    ]
    const allExpectedFiles = obligationsRequiringFiles.flatMap((obl) =>
      extractExplicitRepoFilePaths(obl.text),
    )
    const rootSubappPrefixes = inferMonorepoSubappPrefixes({
      treeFiles: combinedVal.treeFiles,
      scopePaths: workflowAllScopePaths,
      contextTexts: obligationsRequiringFiles.map((obl) => obl.text),
    })
    const effectiveIgnorePrefixes =
      rootSubappPrefixes.length > 0
        ? rootSubappPrefixes
        : discoverManifestSubappDirs(combinedVal.treeFiles)
    const ignoreCandidateSet = new Set<string>(allExpectedFiles)
    for (const filePath of allExpectedFiles) {
      for (const prefix of effectiveIgnorePrefixes) {
        ignoreCandidateSet.add(`${prefix}/${filePath}`)
      }
    }
    const ignoredExpectedRes =
      inspectionRepoDir !== null && ignoreCandidateSet.size > 0
        ? await findGitIgnoredPaths(inspectionRepoDir, [...ignoreCandidateSet])
        : null
    const ignoredExpectedSet = ignoredExpectedRes?.ok ? ignoredExpectedRes.value : undefined
    const missingFilesByObl = obligationsRequiringFiles.flatMap((obl) => {
      const expectedFiles = extractExplicitRepoFilePaths(obl.text)
      const assignedNodeScopes = nodes
        .filter((node) => obl.assigned_node_keys.includes(node.node_key))
        .flatMap((node) => node.scope_paths)
      const missing = findMissingDeliverableFiles({
        requiredFiles: expectedFiles,
        treeFiles: combinedVal.treeFiles!,
        scopePaths: assignedNodeScopes.length > 0 ? assignedNodeScopes : workflowAllScopePaths,
        // 仅传入当前义务自身文本，严禁混入兄弟节点条款文本，防止跨子应用假绿。
        contextTexts: [obl.text],
        ...(ignoredExpectedSet === undefined ? {} : { ignoredPaths: ignoredExpectedSet }),
      })
      return missing.length === 0 ? [] : [{ obl, missing }]
    })
    if (missingFilesByObl.length > 0) {
      const failureDetail = `集成提交 ${combinedVal.integratedCommit.slice(0, 7)} 缺少需求条款要求的交付文件：${missingFilesByObl
        .map(({ obl, missing }) => `[${obl.obligation_id}] ${missing.join(', ')}`)
        .join('；')}`
      if (deliverableGateMode === 'escalate_human') {
        const escalateReason = `${failureDetail}（repo.deliverable_path_gate=escalate_human，已转人工确认）`
        const escalated: Result<RootDeliveryReconcileResult> = await asRole(
          'keel_control',
          async (c): Promise<Result<RootDeliveryReconcileResult>> => {
            const verified = await verifyRootSettlementSnapshotInTx(c, claim, precheckSnapshot)
            if (!verified.ok) return verified
            const lockedRow = (
              await c.query<{ status: string }>(
                'SELECT status FROM managed_workflow WHERE id=$1 FOR UPDATE',
                [claim.workflow.id],
              )
            ).rows[0]
            if (lockedRow === undefined) {
              return err(makeError('NOT_FOUND', '找不到 managed workflow'))
            }
            const openedRoot = await openDecisionRequestForWorkflowRootInTx(
              c,
              {
                workflowId: claim.workflow.id,
                repoId: claim.workflow.repo_id,
                graphVersion: claim.workflow.current_graph_version,
                workflowDigest: claim.workflow.package_digest,
                decisionKey: `root-deliverable-missing-g${claim.workflow.current_graph_version}`,
                kind: 'recovery',
                question: escalateReason,
                options: ['确认缺失文件属预期并重新验证根交付', '停止并等待人工处理'],
                option_specs: [
                  {
                    text: '确认缺失文件属预期并重新验证根交付',
                    control_effect: 'approve_once',
                    action_kind: 'reverify',
                  },
                  {
                    text: '停止并等待人工处理',
                    control_effect: 'stop_and_wait',
                    action_kind: 'stop_and_wait',
                  },
                ],
                actionCategory: 'workflow.root.verification',
                impact: {
                  environment:
                    claim.workflow.completion_target === 'pr_ready' ? 'production' : 'local',
                  reversibility: 'reversible',
                  affected_resources: [`workflow:${claim.workflow.id}`],
                },
                rationale: escalateReason,
              },
              now,
            )
            if (!openedRoot.ok) return openedRoot
            assertManagedWorkflowStatusTransition(
              lockedRow.status as ManagedWorkflow['status'],
              'WAITING_HUMAN',
              'AggregateWaitingHuman',
            )
            await c.query(
              `UPDATE managed_workflow
             SET status='WAITING_HUMAN', last_error=$2, lease_token=NULL, lease_until=NULL, updated_at=$3
             WHERE id=$1`,
              [claim.workflow.id, escalateReason, now],
            )
            await workflowEvent(c, claim.workflow.id, 'ManagedWorkflowStatusChanged', {
              from: lockedRow.status,
              to: 'WAITING_HUMAN',
              action: 'deliverable_path_gate_escalate_human',
              error: escalateReason,
              requestId: openedRoot.value.id,
              revision: openedRoot.value.revision,
            })
            return ok<RootDeliveryReconcileResult>({
              kind: 'blocked',
              code: 'MISSING_DELIVERABLE_FILES',
              detail: escalateReason,
            })
          },
        )
        return escalated
      }
      return executeRootDeltaRepairOrPause(
        claim,
        precheckSnapshot,
        nodes,
        'MISSING_DELIVERABLE_FILES',
        failureDetail,
        missingFilesByObl.map(
          ({ obl, missing }) =>
            `[${obl.obligation_id}] 交付缺失文件 (${missing.join(', ')})：${obl.text}`,
        ),
        now,
        unlockDeltaToReady,
        {
          integratedCommit: combinedVal.integratedCommit,
          treeSha: combinedVal.treeSha,
          contractDigest: combinedVal.contractDigest,
          errorKind: 'STAGE_GATE_FAILED',
          retryable: false,
          failureClass: 'code_defect',
          missingObligationIds: missingFilesByObl.map(({ obl }) => obl.obligation_id),
        },
      )
    }
  }

  const firstNodeFallback = nodes[0]
  const firstEvidenceFallback = [...nodeEvidenceMap.values()][0]
  const verifiedItems: RootVerifiedObligationItem[] = activeObligations.map((obl) => {
    const binding = obl.satisfied_by ?? supersededVerifiedBinding.get(obl.obligation_id) ?? null
    const key =
      binding?.node_key ?? obl.assigned_node_keys[0] ?? firstNodeFallback?.node_key ?? 'main'
    const bound = nodeEvidenceMap.get(key) ?? firstEvidenceFallback
    const fallbackDigest =
      bound?.verifyEv.evidence_digest ?? firstEvidenceFallback?.verifyEv.evidence_digest
    if (binding === null && fallbackDigest === undefined) {
      throw makeError('STALE_EVIDENCE', `需求 ${obl.obligation_id} 缺少阶段验证证据摘要`)
    }
    return {
      obligation_id: obl.obligation_id,
      text: obl.text.length <= 2000 ? obl.text : `${obl.text.slice(0, 1980)}...`,
      node_key: key,
      commit_sha: binding?.commit_sha ?? bound?.outputCommit ?? combinedVal.integratedCommit,
      evidence_digest: binding?.evidence_digest ?? fallbackDigest!,
      ledger_revision: binding?.ledger_revision ?? ledger.ledger_revision,
    }
  })
  const report: WorkflowRootVerificationReport = {
    status: 'PASSED',
    graph_version: precheckSnapshot.graphVersion,
    ledger_revision: ledger.ledger_revision,
    completion_target: precheckSnapshot.completionTarget,
    baseline_commit: workflow.baseline_commit,
    input_commits: nodes
      .filter(
        (n): n is ManagedWorkflowNode & { readonly output_commit: string } =>
          n.output_commit !== null,
      )
      .map((n) => ({ node_key: n.node_key, commit_sha: n.output_commit })),
    integrated_commit: combinedVal.integratedCommit,
    tree_sha: combinedVal.treeSha,
    contract_digest: combinedVal.contractDigest,
    checks: combinedVal.checks,
    reused_single_node: combinedVal.reusedSingleNode,
    items: verifiedItems,
    verified_at: now,
  }
  if (options.deferPassedSettlement === true) {
    const anchorNode = nodes.at(-1) ?? firstNodeFallback
    const anchorEv =
      (anchorNode === undefined ? undefined : nodeEvidenceMap.get(anchorNode.node_key)) ??
      firstEvidenceFallback
    if (anchorNode !== undefined && anchorEv !== undefined) {
      await asRole('keel_control', (c) =>
        satisfyRootOnlyObligationsInTx(c, {
          workflowId: workflow.id,
          anchorNodeId: anchorNode.id,
          anchorNodeKey: anchorNode.node_key,
          stage: 'verify',
          commitSha: combinedVal.integratedCommit,
          evidenceDigest: anchorEv.verifyEv.evidence_digest,
          verifiedAt: now,
        }),
      )
    }
    return ok({ kind: 'passed', report, precheckSnapshot })
  }
  const settled = await asRole('keel_control', async (c) => {
    const check = await verifyRootSettlementSnapshotInTx(c, claim, precheckSnapshot)
    if (!check.ok) return check
    const anchorNode = nodes.at(-1) ?? firstNodeFallback
    const anchorEv =
      (anchorNode === undefined ? undefined : nodeEvidenceMap.get(anchorNode.node_key)) ??
      firstEvidenceFallback
    if (anchorNode !== undefined && anchorEv !== undefined) {
      await satisfyRootOnlyObligationsInTx(c, {
        workflowId: workflow.id,
        anchorNodeId: anchorNode.id,
        anchorNodeKey: anchorNode.node_key,
        stage: 'verify',
        commitSha: combinedVal.integratedCommit,
        evidenceDigest: anchorEv.verifyEv.evidence_digest,
        verifiedAt: now,
      })
    }
    await workflowEvent(c, workflow.id, 'ManagedWorkflowRootVerificationPassed', report)
    return ok(true)
  })
  if (!settled.ok) return settled
  return ok({ kind: 'passed', report, precheckSnapshot })
}

export interface PausedRootGateWakeResult {
  readonly workflowId: string
  readonly status: 'READY'
  readonly action: 'root_verify_backoff_resumed' | 'root_gate_auto_resumed'
  readonly detail: string
}

async function resumePausedRootGateToReadyInTx(
  c: PoolClient,
  lockedWf: ManagedWorkflow,
  input: {
    readonly now: string
    readonly action: PausedRootGateWakeResult['action']
    readonly autoResumedPayload: Record<string, unknown>
    readonly detail: string
  },
): Promise<PausedRootGateWakeResult> {
  assertManagedWorkflowStatusTransition('PAUSED', 'READY', 'WorkflowRetry')
  await c.query(
    `UPDATE managed_workflow
     SET status='READY', last_error=NULL, lease_token=NULL, lease_until=NULL, updated_at=$2
     WHERE id=$1`,
    [lockedWf.id, input.now],
  )
  await workflowEvent(c, lockedWf.id, 'ManagedWorkflowRootGateAutoResumed', {
    graphVersion: lockedWf.current_graph_version,
    ...input.autoResumedPayload,
  })
  await workflowEvent(c, lockedWf.id, 'ManagedWorkflowStatusChanged', {
    from: 'PAUSED',
    to: 'READY',
    action: input.action,
    error: null,
  })
  return {
    workflowId: lockedWf.id,
    status: 'READY',
    action: input.action,
    detail: input.detail,
  }
}

/**
 * 在天问监督 Step A2 中恢复全归档但因暂态基础设施退避（到期）或旧版固定上限滞留的 PAUSED 工作流。
 *
 * SQL 下推过滤未到期退避、非高自治旧上限与已自动恢复图版本，避免冷却中的前 16 条工作流饿死后续已到期候选。
 */
export async function reconcilePausedRootVerificationWorkflowsInTx(
  c: PoolClient,
  now: string,
  options: { readonly workflowId?: string; readonly repoId?: string } = {},
): Promise<PausedRootGateWakeResult | null> {
  const candidates = await c.query<{
    id: string
    repo_id: string
    current_graph_version: number
    last_error: string | null
    autonomy_preset: string
  }>(
    `SELECT w.id, w.repo_id, w.current_graph_version, w.last_error, r.autonomy_preset
     FROM managed_workflow w
     JOIN repo r ON r.id = w.repo_id
     LEFT JOIN LATERAL (
       SELECT CASE
                WHEN e.payload->>'next_retry_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
                THEN (e.payload->>'next_retry_at')::timestamptz
                ELSE NULL
              END AS retry_at
       FROM managed_workflow_event e
       WHERE e.workflow_id = w.id
         AND e.type = 'ManagedWorkflowRootVerificationDeferred'
       ORDER BY e.seq DESC
       LIMIT 1
     ) deferred ON true
     WHERE w.status='PAUSED'
       AND w.lease_token IS NULL
       AND w.current_graph_version > 0
       AND ($1::uuid IS NULL OR w.id=$1)
       AND ($2::uuid IS NULL OR w.repo_id=$2)
       AND (
         (
           starts_with(COALESCE(w.last_error, ''), $3)
           AND (deferred.retry_at IS NULL OR deferred.retry_at <= $5::timestamptz)
         )
         OR (
           starts_with(COALESCE(w.last_error, ''), $4)
           AND r.autonomy_preset = 'high_autonomy'
           AND NOT EXISTS (
             SELECT 1 FROM managed_workflow_event e
             WHERE e.workflow_id = w.id
               AND e.type = 'ManagedWorkflowRootGateAutoResumed'
               AND (e.payload->>'graphVersion')::int = w.current_graph_version
               AND e.payload->>'reason' = 'legacy_root_delta_repair_limit_resumed'
           )
         )
       )
       AND EXISTS (
         SELECT 1 FROM managed_workflow_node n
         WHERE n.workflow_id=w.id AND n.graph_version=w.current_graph_version
       )
       AND NOT EXISTS (
         SELECT 1 FROM managed_workflow_node n
         WHERE n.workflow_id=w.id AND n.graph_version=w.current_graph_version
           AND n.status <> 'ARCHIVED'
       )
     ORDER BY GREATEST(w.updated_at, COALESCE(deferred.retry_at, w.updated_at)) ASC, w.id ASC
     LIMIT 16`,
    [
      options.workflowId ?? null,
      options.repoId ?? null,
      ROOT_VERIFY_TRANSIENT_PREFIX,
      ROOT_DELTA_REPAIR_LIMIT_PREFIX,
      now,
    ],
  )

  for (const wf of candidates.rows) {
    if (wf.last_error === null || isManualPauseError(wf.last_error)) continue

    const isTransient = wf.last_error.startsWith(ROOT_VERIFY_TRANSIENT_PREFIX)
    const isHighAutonomyLimit =
      resolveAutonomyRuntimeCapabilities(wf.autonomy_preset).autoReworkAndRootRecovery &&
      wf.last_error.startsWith(ROOT_DELTA_REPAIR_LIMIT_PREFIX)

    if (!isTransient && !isHighAutonomyLimit) continue

    const lockedWf = (
      await c.query<ManagedWorkflow>(
        'SELECT * FROM managed_workflow WHERE id=$1 FOR UPDATE SKIP LOCKED',
        [wf.id],
      )
    ).rows[0]
    if (
      lockedWf === undefined ||
      lockedWf.status !== 'PAUSED' ||
      lockedWf.lease_token !== null ||
      lockedWf.last_error === null ||
      isManualPauseError(lockedWf.last_error)
    ) {
      continue
    }

    const policies = await readRepoDelegationPoliciesInTx(c, lockedWf.repo_id)
    const usage = await readRootWorkflowBudgetUsageInTx(c, { workflowId: lockedWf.id, now })
    const caps = deriveRepoOwnerBudgetCaps(policies, now, {
      hardDeadlineAt: usage.ownerHardDeadlineAt,
    })
    if (isAnyPolicyRevocationBlocked(caps)) {
      continue
    }
    if (evaluateOwnerBudgetGate(caps, usage, now).exhausted) continue

    if (isTransient) {
      const deferredEv = (
        await c.query<{ payload: Record<string, unknown> }>(
          `SELECT payload FROM managed_workflow_event
           WHERE workflow_id=$1 AND type='ManagedWorkflowRootVerificationDeferred'
           ORDER BY seq DESC LIMIT 1`,
          [lockedWf.id],
        )
      ).rows[0]
      const retryAtRaw =
        typeof deferredEv?.payload.next_retry_at === 'string'
          ? deferredEv.payload.next_retry_at
          : null
      if (retryAtRaw !== null) {
        const retryAtMs = Date.parse(retryAtRaw)
        const nowMs = Date.parse(now)
        if (Number.isFinite(retryAtMs) && Number.isFinite(nowMs) && retryAtMs > nowMs) {
          continue
        }
      }
      return resumePausedRootGateToReadyInTx(c, lockedWf, {
        now,
        action: 'root_verify_backoff_resumed',
        autoResumedPayload: {
          reason: 'root_verify_transient_backoff_elapsed',
        },
        detail: `根验证基础设施暂障退避到期，自动恢复 READY 等待重观测`,
      })
    }

    const alreadyAutoResumed = (
      await c.query(
        `SELECT 1 FROM managed_workflow_event
         WHERE workflow_id=$1
           AND type='ManagedWorkflowRootGateAutoResumed'
           AND (payload->>'graphVersion')::int = $2
           AND payload->>'reason' = 'legacy_root_delta_repair_limit_resumed'
         LIMIT 1`,
        [lockedWf.id, lockedWf.current_graph_version],
      )
    ).rowCount
    if ((alreadyAutoResumed ?? 0) > 0) continue

    return resumePausedRootGateToReadyInTx(c, lockedWf, {
      now,
      action: 'root_gate_auto_resumed',
      autoResumedPayload: {
        reason: 'legacy_root_delta_repair_limit_resumed',
        previousError: lockedWf.last_error,
      },
      detail: `全归档存量暂停工作流自动解除旧固定轮次滞留并恢复根门重验`,
    })
  }

  return null
}

const ROOT_DIAGNOSIS_DEFERRED_EVENT = 'ManagedWorkflowRootDiagnosisDeferred'

interface StalledRootPause {
  readonly pause_epoch: string
  readonly pause_seq: string | null
  readonly cooling: boolean
}

// 根验证再次暂停会在同一事务写入事件；时钟相同也不是同一次暂停。
function latestRootPauseSql(): string {
  return `SELECT seq FROM managed_workflow_event
    WHERE workflow_id = w.id AND type = 'ManagedWorkflowStatusChanged' AND payload->>'to' = 'PAUSED'
    ORDER BY seq DESC LIMIT 1`
}

// 旧图或上一次暂停的回执不改变这一次的候选顺序。
function rootDiagnosisRetryAtSql(): string {
  return `SELECT (e.payload->>'next_retry_at')::timestamptz AS retry_at
    FROM managed_workflow_event e
    WHERE e.workflow_id = w.id
      AND e.type = '${ROOT_DIAGNOSIS_DEFERRED_EVENT}'
      AND e.payload->>'graphVersion' = w.current_graph_version::text
      AND e.payload->>'pause_epoch' = EXTRACT(EPOCH FROM w.updated_at)::text
      AND e.seq > COALESCE(current_pause.seq, 0)
    ORDER BY e.seq DESC LIMIT 1`
}

async function readStalledRootPauseInTx(c: PoolClient, workflowId: string, now: string) {
  const row = await c.query<StalledRootPause>(
    `SELECT EXTRACT(EPOCH FROM w.updated_at)::text AS pause_epoch,
            current_pause.seq::text AS pause_seq,
            (diagnosis.retry_at > $2::timestamptz) IS TRUE AS cooling
     FROM managed_workflow w
     LEFT JOIN LATERAL (${latestRootPauseSql()}) current_pause ON true
     LEFT JOIN LATERAL (${rootDiagnosisRetryAtSql()}) diagnosis ON true
     WHERE w.id=$1`,
    [workflowId, now],
  )
  return row.rows[0]
}

function isSameStalledRootPause(current: StalledRootPause | undefined, before: StalledRootPause) {
  return current?.pause_epoch === before.pause_epoch && current.pause_seq === before.pause_seq
}

async function lockStalledRootForDiagnosis(c: PoolClient, workflowId: string) {
  const row = await c.query<ManagedWorkflow>(
    'SELECT * FROM managed_workflow WHERE id=$1 FOR UPDATE SKIP LOCKED',
    [workflowId],
  )
  return row.rows[0]
}

/** 只有不要求等待的明确技术重验能读现行根门；模型的措辞不是授权，也不是根审批。 */
export function canReobserveDeferredRootWithoutNewAuthority(
  decision: TianwenDecision,
  lockedPauseReason: string | null,
): boolean {
  const plan = decision.supervision_plan
  return (
    lockedPauseReason?.startsWith(ROOT_VERIFY_NO_PROGRESS_PREFIX) === true &&
    decision.recommendation === 'defer' &&
    decision.answer_option_id === undefined &&
    decision.missing_authority.length === 0 &&
    decision.unresolved_conflicts.length === 0 &&
    plan !== undefined &&
    plan.owner_escalation === undefined &&
    plan.expand_scope_paths === undefined &&
    plan.replan_spec === undefined &&
    plan.dependency_wait === undefined &&
    plan.diagnostic_profile === undefined &&
    (plan.cooldown_ms ?? 0) === 0 &&
    (plan.fault_class === 'repeated_ci_failure' || plan.fault_class === 'model_or_harness_fault') &&
    (plan.recommended_action === 'reobserve_checks' ||
      plan.recommended_action === 'reverify' ||
      (plan.fault_class === 'repeated_ci_failure' && plan.recommended_action === 'escalate_human'))
  )
}

export interface StalledRootSupervisorResult {
  readonly kind: 'rescued' | 'escalated' | 'cooldown'
  readonly workflowId: string
  readonly status: 'READY' | 'PAUSED' | 'WAITING_HUMAN' | 'FAILED'
  readonly action: string
  readonly detail: string
}

/**
 * 在 `high_autonomy` 下由天问监督对重复无进展或连续暂障耗尽的根验证暂停单进行策略切换或干净终止。
 */
export async function reconcileStalledRootVerificationWithTianwen(
  deps: {
    readonly decide?: ManagedTicketDecisionRunner
    readonly allowedProfiles?: readonly string[]
  },
  nowFn: () => string,
  options: { readonly repoId?: string } = {},
): Promise<StalledRootSupervisorResult | null> {
  if (deps.decide === undefined) return null
  const decideFn = deps.decide
  const now = nowFn()

  const candidate = await asRole('keel_control', async (c) => {
    const rows = (
      await c.query<{
        id: string
        repo_id: string
        current_graph_version: number
        last_error: string | null
        request: string
        local_path: string | null
      }>(
        `SELECT w.id, w.repo_id, w.current_graph_version, w.last_error, w.request, r.local_path
         FROM managed_workflow w
         JOIN repo r ON r.id = w.repo_id
         LEFT JOIN LATERAL (${latestRootPauseSql()}) current_pause ON true
         LEFT JOIN LATERAL (${rootDiagnosisRetryAtSql()}) diagnosis ON true
         WHERE w.status='PAUSED'
           AND w.lease_token IS NULL
           AND w.current_graph_version > 0
           AND r.autonomy_preset='high_autonomy'
           AND ($1::uuid IS NULL OR w.repo_id=$1)
           AND (
             starts_with(COALESCE(w.last_error, ''), $2)
             OR starts_with(COALESCE(w.last_error, ''), $3)
             OR starts_with(COALESCE(w.last_error, ''), $4)
           )
           AND EXISTS (
             SELECT 1 FROM managed_workflow_node n
             WHERE n.workflow_id=w.id AND n.graph_version=w.current_graph_version
           )
           AND NOT EXISTS (
             SELECT 1 FROM managed_workflow_node n
             WHERE n.workflow_id=w.id AND n.graph_version=w.current_graph_version
               AND n.status <> 'ARCHIVED'
           )
           AND (diagnosis.retry_at IS NULL OR diagnosis.retry_at <= $5::timestamptz)
         ORDER BY GREATEST(w.updated_at, COALESCE(diagnosis.retry_at, w.updated_at)) ASC, w.id ASC
         LIMIT 8`,
        [
          options.repoId ?? null,
          ROOT_VERIFY_NO_PROGRESS_PREFIX,
          'INTEGRATION_CONFLICT_NO_PROGRESS:',
          ROOT_VERIFY_INFRA_EXHAUSTED_PREFIX,
          now,
        ],
      )
    ).rows

    for (const row of rows) {
      if (row.last_error === null || isManualPauseError(row.last_error)) continue
      const locked = await lockStalledRootForDiagnosis(c, row.id)
      if (
        locked === undefined ||
        locked.status !== 'PAUSED' ||
        locked.lease_token !== null ||
        locked.current_graph_version !== row.current_graph_version ||
        locked.last_error !== row.last_error
      ) {
        continue
      }
      const pause = await readStalledRootPauseInTx(c, locked.id, now)
      if (pause === undefined || pause.cooling) continue

      const policies = await readRepoDelegationPoliciesInTx(c, locked.repo_id)
      const usage = await readRootWorkflowBudgetUsageInTx(c, { workflowId: locked.id, now })
      const caps = deriveRepoOwnerBudgetCaps(policies, now, {
        hardDeadlineAt: usage.ownerHardDeadlineAt,
      })
      if (isAnyPolicyRevocationBlocked(caps)) {
        continue
      }
      if (evaluateOwnerBudgetGate(caps, usage, now).exhausted) continue

      const switchRows = (
        await c.query<{ seq: number; payload: Record<string, unknown> }>(
          `SELECT seq, payload FROM managed_workflow_event
           WHERE workflow_id=$1 AND type='ManagedWorkflowRootStrategySwitched'
           ORDER BY seq ASC`,
          [locked.id],
        )
      ).rows
      if (switchRows.length >= MAX_ROOT_STRATEGY_SWITCHES) {
        const exhaustedReason = `ROOT_VERIFY_STALLED_EXHAUSTED: 已达根验证策略切换上限（${switchRows.length}/${MAX_ROOT_STRATEGY_SWITCHES}），无法继续自动切换`
        assertManagedWorkflowStatusTransition('PAUSED', 'FAILED', 'SupervisorWorkflowFailed')
        await c.query(
          `UPDATE managed_workflow
           SET status='FAILED', last_error=$2, lease_token=NULL, lease_until=NULL, updated_at=$3
           WHERE id=$1`,
          [locked.id, exhaustedReason, now],
        )
        const nodesForFail =
          locked.current_graph_version > 0
            ? await listWorkflowNodesInTx(c, locked.id, locked.current_graph_version)
            : []
        await releaseWorkflowAndUnarchivedClaimsInTx(c, locked.id, nodesForFail, now)
        await workflowEvent(c, locked.id, 'ManagedWorkflowStatusChanged', {
          from: 'PAUSED',
          to: 'FAILED',
          action: 'root_strategy_exhausted',
          error: exhaustedReason,
        })
        await enqueueManagedWorkflowWriteback(c, {
          workflowId: locked.id,
          event: 'failed',
          state: 'FAILED',
          now,
          reason: exhaustedReason,
        })
        return { kind: 'exhausted' as const, workflowId: locked.id, detail: exhaustedReason }
      }

      const recentEvents = (
        await c.query<{ seq: number; type: string; payload: Record<string, unknown> }>(
          `SELECT seq, type, payload FROM managed_workflow_event
           WHERE workflow_id=$1
             AND type IN ('ManagedWorkflowRootVerificationFailed','ManagedWorkflowRootVerificationDeferred','ManagedWorkflowDeltaRepairSpawned','ManagedWorkflowRootStrategySwitched')
           ORDER BY seq DESC LIMIT 12`,
          [locked.id],
        )
      ).rows

      return {
        kind: 'ready_for_decide' as const,
        workflow: locked,
        pause,
        localPath: row.local_path ?? '',
        recentEvents,
      }
    }
    return null
  })

  if (candidate === null) return null
  if (candidate.kind === 'exhausted') {
    return {
      kind: 'escalated',
      workflowId: candidate.workflowId,
      status: 'FAILED',
      action: 'root_strategy_exhausted',
      detail: candidate.detail,
    }
  }

  const wf = candidate.workflow
  const summaryText = canonicalJson({
    workflow_id: wf.id,
    graph_version: wf.current_graph_version,
    status: wf.status,
    last_error: wf.last_error,
    request_excerpt: wf.request.slice(0, 600),
    recent_root_events: candidate.recentEvents.map((e) => ({ type: e.type, payload: e.payload })),
  })
  const roleContent = `${MANAGED_SKIP_PROJECT_JSTACK_DIRECTIVE} 你是天问根级验证监督者，只输出符合给定 JSON Schema 的 TianwenDecision 对象。`
  const roleSection: ContextSection = {
    id: 'role',
    source_ref: 'fixed:managed/root-verification-supervisor-v1',
    source_kind: 'fixed',
    priority: 'required',
    content: roleContent,
    tokens: Math.ceil(roleContent.length / 4),
  }
  const section: ContextSection = {
    id: 'root_verification_stall',
    source_ref: `artifact:workflow:${wf.id}`,
    source_kind: 'artifact',
    priority: 'required',
    content: summaryText,
    tokens: Math.ceil(summaryText.length / 4),
  }
  const context: Context = {
    context_id: `root-stall:${wf.id}:${wf.current_graph_version}`,
    recipe_id: 'root-verification-supervisor',
    recipe_version: '1.0',
    sections: [roleSection, section],
    total_tokens: roleSection.tokens + section.tokens,
    dropped: [],
  }

  const runResult = await runTianwenDecisionWithFailover({
    decide: decideFn,
    attemptId: randomUUID(),
    taskId: wf.id,
    repoId: wf.repo_id,
    workspacePath: candidate.localPath,
    context,
    nowIso: now,
    allowedProfiles: deps.allowedProfiles ?? [],
    failoverPolicy: DEFAULT_TIANWEN_FAILOVER_POLICY,
    enableLeaseRenewal: false,
    feedbackSourceRef: 'control:root-verification:validation-feedback',
  })

  if (!runResult.outcome.ok || runResult.decision === null) {
    // 失败后开始计时，而不是让耗时的诊断吃掉整个冷却。用现有退避基数，不创建新配置。
    const failedAt = nowFn()
    const nextRetryAt = new Date(
      Date.parse(failedAt) + DEFAULT_TIANWEN_FAILOVER_POLICY.baseBackoffMs,
    ).toISOString()
    const errorKind = runResult.outcome.ok ? 'SCHEMA_VIOLATION' : runResult.outcome.error.kind
    const deferred = await asRole('keel_control', async (c) => {
      const locked = await lockStalledRootForDiagnosis(c, wf.id)
      if (
        locked === undefined ||
        locked.status !== 'PAUSED' ||
        locked.lease_token !== null ||
        locked.current_graph_version !== wf.current_graph_version ||
        locked.last_error !== wf.last_error
      ) {
        return false
      }
      const pause = await readStalledRootPauseInTx(c, locked.id, failedAt)
      if (!isSameStalledRootPause(pause, candidate.pause) || pause?.cooling === true) return false
      await workflowEvent(c, locked.id, ROOT_DIAGNOSIS_DEFERRED_EVENT, {
        graphVersion: locked.current_graph_version,
        pause_epoch: candidate.pause.pause_epoch,
        error_kind: errorKind,
        next_retry_at: nextRetryAt,
      })
      return true
    })
    if (!deferred) return null
    return {
      kind: 'cooldown',
      workflowId: wf.id,
      status: 'PAUSED',
      action: 'root_strategy_decide_failed',
      detail: runResult.validationErrorDetail ?? '天问根验证监督诊断调用失败',
    }
  }

  const decision = runResult.decision
  const plan = decision.supervision_plan
  const recAction = plan?.recommended_action
  const guidance = (plan?.guidance ?? decision.rationale).slice(0, 2000)

  return asRole('keel_control', async (c) => {
    const locked = (
      await c.query<ManagedWorkflow>('SELECT * FROM managed_workflow WHERE id=$1 FOR UPDATE', [
        wf.id,
      ])
    ).rows[0]
    if (
      locked === undefined ||
      locked.status !== 'PAUSED' ||
      locked.lease_token !== null ||
      locked.current_graph_version !== wf.current_graph_version ||
      locked.last_error !== wf.last_error
    ) {
      return null
    }
    const pause = await readStalledRootPauseInTx(c, locked.id, nowFn())
    if (!isSameStalledRootPause(pause, candidate.pause)) return null
    const autonomyCaps = await readRepoAutonomyCapabilitiesInTx(c, locked.repo_id)
    if (!autonomyCaps.autoReworkAndRootRecovery) {
      return null
    }
    const policies2 = await readRepoDelegationPoliciesInTx(c, locked.repo_id)
    const usage2 = await readRootWorkflowBudgetUsageInTx(c, { workflowId: locked.id, now: nowFn() })
    const switchCount2 = (
      await c.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM managed_workflow_event
         WHERE workflow_id=$1 AND type='ManagedWorkflowRootStrategySwitched'`,
        [locked.id],
      )
    ).rows[0]?.cnt
    // 诊断与重新获锁都可能跨过所有者截止；写入使用最终接纳时刻，而非派发时刻。
    const acceptedAt = nowFn()
    const caps2 = deriveRepoOwnerBudgetCaps(policies2, acceptedAt, {
      hardDeadlineAt: usage2.ownerHardDeadlineAt,
    })
    if (
      isAnyPolicyRevocationBlocked(caps2) ||
      evaluateOwnerBudgetGate(caps2, usage2, acceptedAt).exhausted ||
      (switchCount2 ?? 0) >= MAX_ROOT_STRATEGY_SWITCHES
    ) {
      return null
    }

    // 无本人事项的重复 CI 故障即使误标升人工，也只能走已存在的重验，不能解除冷却。
    const mechanicalDefer = canReobserveDeferredRootWithoutNewAuthority(decision, locked.last_error)
    if (mechanicalDefer && pause?.cooling === true) return null
    if (
      ((recAction === 'escalate_human' || decision.recommendation === 'defer') &&
        !mechanicalDefer) ||
      plan?.fault_class === 'business_or_redline_stop'
    ) {
      const reason = `ROOT_VERIFY_ESCALATED: ${guidance}`
      const decisionKey = `root-verify.${sha256CanonicalJson({
        workflowId: locked.id,
        graphVersion: locked.current_graph_version,
        rootCauseCode: plan?.root_cause_code ?? 'root.verify.escalated',
      })}`
      const cleanQuestion = (
        plan?.owner_escalation?.question ??
        decision.operator_summary ??
        guidance
      ).slice(0, 15000)
      const rawOptions = plan?.owner_escalation?.options ?? []
      const optionSpecs: DecisionOptionLike[] =
        rawOptions.length >= 2
          ? [
              ...rawOptions.slice(0, 14).map((text) => ({
                text,
                control_effect: isStopDecisionOption(text)
                  ? ('stop_and_wait' as const)
                  : ('business_choice' as const),
              })),
              ...(rawOptions.some((text) => isStopDecisionOption(text))
                ? []
                : [{ text: '停止并等待人工处理', control_effect: 'stop_and_wait' as const }]),
            ]
          : [
              { text: '批准并重新验证根交付', control_effect: 'approve_once' as const },
              { text: '停止并等待人工处理', control_effect: 'stop_and_wait' as const },
            ]
      const openedRoot = await openDecisionRequestForWorkflowRootInTx(
        c,
        {
          workflowId: locked.id,
          repoId: locked.repo_id,
          graphVersion: locked.current_graph_version,
          workflowDigest: locked.package_digest,
          decisionKey,
          kind: plan?.owner_escalation?.kind === 'business_tradeoff' ? 'preference' : 'recovery',
          question: cleanQuestion,
          options: optionSpecs.map((o) => o.text),
          option_specs: optionSpecs,
          actionCategory: 'workflow.root.verification',
          impact: {
            environment: locked.completion_target === 'pr_ready' ? 'production' : 'local',
            reversibility: 'reversible',
            affected_resources: [`workflow:${locked.id}`],
          },
          rationale: reason,
        },
        acceptedAt,
      )
      if (!openedRoot.ok) return null
      assertManagedWorkflowStatusTransition('PAUSED', 'WAITING_HUMAN', 'AggregateWaitingHuman')
      await c.query(
        `UPDATE managed_workflow
         SET status='WAITING_HUMAN', last_error=$2, lease_token=NULL, lease_until=NULL, updated_at=$3
         WHERE id=$1`,
        [locked.id, reason, acceptedAt],
      )
      await workflowEvent(c, locked.id, 'ManagedWorkflowRootStrategySwitched', {
        graphVersion: locked.current_graph_version,
        strategy: 'escalate_human',
        recommendedAction: recAction ?? 'escalate_human',
        repairGuidance: guidance,
        requestId: openedRoot.value.id,
        revision: openedRoot.value.revision,
      })
      await workflowEvent(c, locked.id, 'ManagedWorkflowStatusChanged', {
        from: 'PAUSED',
        to: 'WAITING_HUMAN',
        action: 'root_strategy_escalate_human',
        error: reason,
        requestId: openedRoot.value.id,
        revision: openedRoot.value.revision,
      })
      return {
        kind: 'escalated' as const,
        workflowId: locked.id,
        status: 'WAITING_HUMAN' as const,
        action: 'root_strategy_escalate_human',
        detail: reason,
      }
    }

    if (
      recAction === 'terminate_failed' ||
      recAction === 'isolate_cancel' ||
      decision.recommendation === 'reject'
    ) {
      const reason = `ROOT_VERIFY_UNRECOVERABLE: ${guidance}`
      assertManagedWorkflowStatusTransition('PAUSED', 'FAILED', 'SupervisorWorkflowFailed')
      await c.query(
        `UPDATE managed_workflow
         SET status='FAILED', last_error=$2, lease_token=NULL, lease_until=NULL, updated_at=$3
         WHERE id=$1`,
        [locked.id, reason, acceptedAt],
      )
      const nodesForFail =
        locked.current_graph_version > 0
          ? await listWorkflowNodesInTx(c, locked.id, locked.current_graph_version)
          : []
      await releaseWorkflowAndUnarchivedClaimsInTx(c, locked.id, nodesForFail, acceptedAt)
      await workflowEvent(c, locked.id, 'ManagedWorkflowRootStrategySwitched', {
        graphVersion: locked.current_graph_version,
        strategy: 'terminate_failed',
        recommendedAction: recAction ?? 'terminate_failed',
        repairGuidance: guidance,
      })
      await workflowEvent(c, locked.id, 'ManagedWorkflowStatusChanged', {
        from: 'PAUSED',
        to: 'FAILED',
        action: 'root_strategy_terminate_failed',
        error: reason,
      })
      await enqueueManagedWorkflowWriteback(c, {
        workflowId: locked.id,
        event: 'failed',
        state: 'FAILED',
        now: acceptedAt,
        reason,
      })
      return {
        kind: 'escalated' as const,
        workflowId: locked.id,
        status: 'FAILED' as const,
        action: 'root_strategy_terminate_failed',
        detail: reason,
      }
    }

    const isReobserve =
      mechanicalDefer ||
      recAction === 'reobserve_checks' ||
      recAction === 'reverify' ||
      (recAction === undefined && decision.recommendation === 'approve')
    const strategy = isReobserve ? 'reobserve_root_gate' : 'guided_repair'
    const actionName = isReobserve ? 'root_strategy_reobserve' : 'root_strategy_guided_repair'

    assertManagedWorkflowStatusTransition('PAUSED', 'READY', 'WorkflowRetry')
    await c.query(
      `UPDATE managed_workflow
       SET status='READY', last_error=NULL, lease_token=NULL, lease_until=NULL, updated_at=$2
       WHERE id=$1`,
      [locked.id, acceptedAt],
    )
    await workflowEvent(c, locked.id, 'ManagedWorkflowRootStrategySwitched', {
      graphVersion: locked.current_graph_version,
      strategy,
      recommendedAction: recAction ?? (isReobserve ? 'reobserve_checks' : 'rework'),
      repairGuidance: guidance,
    })
    await workflowEvent(c, locked.id, 'ManagedWorkflowStatusChanged', {
      from: 'PAUSED',
      to: 'READY',
      action: actionName,
      error: null,
      strategy,
    })
    return {
      kind: 'rescued' as const,
      workflowId: locked.id,
      status: 'READY' as const,
      action: actionName,
      detail: guidance,
    }
  })
}
