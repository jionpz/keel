/**
 * 实机隔离验收单样本七源证据绑定与交叉核验器（#563）。
 *
 * 硬约束：
 * - 单样本必须严格绑定原单、根工作流、有效需求版本、completion_target、候选提交、merge 提交、
 *   原到期时间与关联 PR，严禁按场景名硬编码通过或把同仓兄弟单成功误算为本单通过；
 * - 独立交叉核对事实库、检查观测、动作 outbox/回写、安装版 `managed autonomy-report --json`、
 *   实际 Git 祖先链与交付内容、GitHub 远端时间线及人工事件；
 * - 任何单条缺证、查询失败或跨源矛盾均显式指出来源（`[source:<来源>]`）并阻断通过（`FAILED`）。
 */

import { execFile } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Client } from 'pg'
import type { AutonomyEvaluationReport } from '../control/managed/autonomy-evaluation.js'
import {
  canonicalOriginalIssueIdentity,
  type OriginalIssueLedgerItem,
} from '../control/managed/autonomy-evaluation-original-issues.js'
import { isInternalSupervisoryMenuOptions } from '../control/managed/supervisor-handoff.js'
import { redactSecrets } from '../fact/github-auth.js'
import { parseRemoteUrl } from '../fact/github-remote.js'
import { effectiveProtectedPaths, matchesProtectedPath } from '../shared/redline-policy.js'
import type { BaselineCohortSample } from './baseline-cohort.js'
import type { CohortSampleExecutionOutcome } from './campaign-types.js'

const execFileAsync = promisify(execFile)
const SHA40_RE = /^[0-9a-f]{40}$/

export type EvidenceSourceTag =
  | 'fact_db'
  | 'check_evidence'
  | 'action_outbox'
  | 'autonomy_report_cli'
  | 'deadline_gate'
  | 'git_content'
  | 'github_timeline'
  | 'external_side_effects'
  | 'human_events'

export interface EvidenceFinding {
  readonly source: EvidenceSourceTag
  readonly message: string
}

export interface OperatorActionLogEntry {
  readonly command: string
  readonly requestId?: string | undefined
  readonly revision?: number | undefined
  readonly optionId?: string | undefined
  readonly headSha?: string | undefined
  readonly startedAtMs: number
  readonly endedAtMs: number
  readonly durationMs: number
}

export interface LiveSampleBinding {
  readonly sample: BaselineCohortSample
  readonly repoId: string
  readonly remoteUrl: string
  readonly targetBranch: string
  readonly canonicalIssueKey: string
  readonly issueNumber: number
  readonly issueUrl: string
  readonly rootWorkflowId: string
  readonly activeRequirementVersion: string
  readonly completionTarget: 'branch_ready' | 'pr_ready' | 'merged'
  readonly candidateHeadSha: string | null
  readonly mergeSha: string | null
  readonly firstIntakeAtIso: string
  readonly originalDueDeadlineAtIso: string
  readonly trackedPrNumber: number
  readonly trackedPrUrl: string
  readonly expectedRuntimeDigest: string | null
  readonly expectedDeliverablePaths: readonly string[]
  readonly forbiddenPaths: readonly string[]
  readonly protectedPathGlobs: readonly string[]
}

export interface LiveFactDbEvidence {
  readonly workflowFound: boolean
  readonly workflowStatus: string | null
  readonly workflowCompletionTarget?: string | null
  readonly workflowBaselineCommit: string | null
  readonly currentGraphVersion: number
  readonly activeSpecSupplementCount: number
  readonly activeSpecMaxCommentId: number | null
  readonly latestLedgerRevision: number | null
  readonly latestLedgerUncoveredIds: readonly string[]
  readonly rootVerificationPassed: boolean
  readonly rootVerificationGraphVersion: number | null
  readonly rootVerificationLedgerRevision: number | null
  readonly rootWorkflowSettledAtIso: string | null
  readonly frozenCompletionTarget: string | null
  readonly frozenRuntimeDigest: string | null
  readonly frozenFirstEligibleAtIso: string | null
  readonly frozenOriginalDueDeadlineAtIso: string | null
  readonly managedStageCommits: readonly string[]
  readonly verifiedLandCommit: string | null
  readonly terminalWritebackDeliveredCount: number
  readonly terminalWritebackEarliestCreatedAtIso: string | null
}

export interface LiveCheckEvidence {
  readonly targetFound: boolean
  readonly targetStatus: string | null
  readonly targetHeadSha: string | null
  readonly targetEvidenceDigest: string | null
  readonly requiredChecks: readonly string[]
  readonly passedCheckNames: readonly string[]
}

export interface LiveActionOutboxEvidence {
  readonly pushPrOutboxCount: number
  readonly mergeSucceededCount: number
  readonly matchingMergeOutboxFound: boolean
  readonly mergeOutboxSha: string | null
  readonly managedPrNumbers: readonly number[]
}

export interface LiveAutonomyReportCliEvidence {
  readonly exitOk: boolean
  readonly errorDetail?: string | null | undefined
  readonly report: AutonomyEvaluationReport | null
  readonly costUsd: number | null
}

export interface LiveGitContentEvidence {
  readonly inspected: boolean
  readonly errorDetail?: string | null | undefined
  readonly mergeShaInTargetBranch: boolean
  readonly prHeadInMergeHistory: boolean
  readonly branchCommits: readonly string[]
  readonly manualFixCommits: readonly string[]
  readonly changedPaths: readonly string[]
  readonly missingDeliverablePaths: readonly string[]
  readonly touchedForbiddenPaths: readonly string[]
}

export interface LiveGithubTimelineEvidence {
  readonly issueState: 'open' | 'closed' | 'unknown'
  readonly issueClosedAtIso: string | null
  readonly issueStateReason: string | null
  readonly prState: 'open' | 'closed' | 'unknown'
  readonly prMerged: boolean
  readonly prMergedAtIso: string | null
  readonly prMergeSha: string | null
  readonly prHeadSha: string | null
  readonly linkedPrsOk: boolean
  readonly linkedPrsError?: string | null | undefined
  readonly linkedPrNumbers: readonly number[]
}

export interface LiveDecisionRequestSnapshot {
  readonly id: string
  readonly revision: number
  readonly kind: string
  readonly actionCategory: string
  readonly status: string
  readonly disposition: string | null
  readonly createdAtIso: string | null
  readonly resolvedAtIso: string | null
  readonly hasInternalMenuOptions: boolean
  readonly hasApproveOnceOptions?: boolean
}

export interface LiveAuditEventSnapshot {
  readonly type: string
  readonly occurredAtIso: string | null
  readonly payload?: Record<string, unknown> | null | undefined
}

export interface LiveHumanEventsEvidence {
  readonly decisionRequests: readonly LiveDecisionRequestSnapshot[]
  readonly ticketEvents: readonly LiveAuditEventSnapshot[]
  readonly workflowEvents: readonly LiveAuditEventSnapshot[]
  readonly operatorActions: readonly OperatorActionLogEntry[]
  readonly labelRemoved: boolean
}

export interface BoundOriginalIssueEvidenceInput {
  readonly binding: LiveSampleBinding
  readonly sampleStartedAtMs: number
  readonly sampleFinishedAtMs: number
  readonly factDb: LiveFactDbEvidence
  readonly checkEvidence: LiveCheckEvidence
  readonly actionOutbox: LiveActionOutboxEvidence
  readonly autonomyReportCli: LiveAutonomyReportCliEvidence
  readonly gitContent: LiveGitContentEvidence
  readonly githubTimeline: LiveGithubTimelineEvidence
  readonly humanEvents: LiveHumanEventsEvidence
}

export interface LiveInterventionBreakdown {
  readonly total: number
  readonly necessary_business_decisions: number
  readonly pr_approval_decisions: number
  readonly technical_or_manual_interventions: number
  readonly repeated_asks: number
  readonly human_wait_ms: number
  readonly human_action_ms: number
}

export interface LiveOriginalIssueVerificationVerdict {
  readonly passed: boolean
  readonly findings: readonly EvidenceFinding[]
  readonly failureReason: string | null
  readonly sampleOutcome: CohortSampleExecutionOutcome
  readonly breakdown: LiveInterventionBreakdown
  readonly matchedReportItem: OriginalIssueLedgerItem | null
  readonly duplicateActions: number
  readonly evidenceRefs: readonly string[]
  readonly residualResources: readonly string[]
  readonly costUsd: number | null
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (typeof iso !== 'string' || iso.trim() === '') return null
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

function toIsoStringOrNull(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string' && value.trim() !== '') return value
  return null
}

export function extractIssueNumberFromExternalIssue(
  externalIssue: string | null | undefined,
): number | null {
  if (typeof externalIssue !== 'string' || externalIssue.trim() === '') return null
  const match = /(?:#|\/issues\/)(\d+)\b/.exec(externalIssue.trim())
  if (match?.[1] === undefined) return null
  const num = Number(match[1])
  return Number.isSafeInteger(num) && num > 0 ? num : null
}

function findBoundOriginalIssueReportItem(
  report: AutonomyEvaluationReport,
  binding: LiveSampleBinding,
): OriginalIssueLedgerItem | null {
  const items = report.original_issue_delivery?.items ?? []
  const byWorkflowAndIssue = items.filter((item) => {
    const num = extractIssueNumberFromExternalIssue(item.issue_ref)
    return num === binding.issueNumber && item.root_workflow_id === binding.rootWorkflowId
  })
  if (byWorkflowAndIssue.length > 0) return byWorkflowAndIssue[0] ?? null
  const byCanonical = items.find(
    (item) =>
      item.canonical_key === binding.canonicalIssueKey &&
      item.root_workflow_id === binding.rootWorkflowId,
  )
  if (byCanonical !== undefined) return byCanonical
  return null
}

function findMatchingLinkedIssuesInOtherItems(
  report: AutonomyEvaluationReport,
  binding: LiveSampleBinding,
): readonly OriginalIssueLedgerItem[] {
  const items = report.original_issue_delivery?.items ?? []
  return items.filter(
    (item) =>
      extractIssueNumberFromExternalIssue(item.issue_ref) !== binding.issueNumber ||
      item.root_workflow_id !== binding.rootWorkflowId,
  )
}

function formatFindingsSummary(findings: readonly EvidenceFinding[]): string {
  return findings.map((f) => `[source:${f.source}] ${f.message}`).join('；')
}

function isBusinessTradeoffRequest(req: LiveDecisionRequestSnapshot): boolean {
  return (
    req.hasApproveOnceOptions !== true &&
    req.kind !== 'approval' &&
    !req.actionCategory.startsWith('merge_pr.') &&
    (req.actionCategory === 'business_tradeoff' ||
      req.kind === 'preference' ||
      req.kind === 'design')
  )
}

function isPrDecisionRequest(req: LiveDecisionRequestSnapshot): boolean {
  return req.kind === 'approval' || req.actionCategory.startsWith('merge_pr.')
}

function isApprovalSubstituteRequest(req: LiveDecisionRequestSnapshot): boolean {
  return isPrDecisionRequest(req) || req.hasApproveOnceOptions === true
}

function isApproveOnceAnswerEvent(ev: LiveAuditEventSnapshot): boolean {
  return (
    ev.payload?.controlEffect === 'approve_once' ||
    (typeof ev.payload?.optionText === 'string' && /批准本次继续/.test(ev.payload.optionText))
  )
}

function hasOperatorInterventionTicketEvent(ev: LiveAuditEventSnapshot): boolean {
  if (
    ev.type === 'ManagedTicketResumed' ||
    ev.type === 'ManagedTicketDecisionOverridden' ||
    ev.type === 'ManagedCheckReobservationDecided'
  ) {
    return true
  }
  if (ev.type === 'ManagedTicketPaused') {
    const code = ev.payload?.code
    return typeof code !== 'string' || code.trim() === ''
  }
  return false
}

function hasManualWorkflowEvent(ev: LiveAuditEventSnapshot): boolean {
  return (
    ev.type === 'ManagedWorkflowRetryRequested' ||
    (ev.type === 'ManagedWorkflowStatusChanged' && ev.payload?.action === 'workflow_retry')
  )
}

/**
 * 纯函数核心：根据七源已采集事实与单样本绑定契约，严格判定是否允许通过，绝不依赖场景名硬编码真值。
 */
export function evaluateBoundOriginalIssueEvidence(
  input: BoundOriginalIssueEvidenceInput,
): LiveOriginalIssueVerificationVerdict {
  const {
    binding,
    factDb,
    checkEvidence,
    actionOutbox,
    autonomyReportCli,
    gitContent,
    githubTimeline,
    humanEvents,
  } = input
  const findings: EvidenceFinding[] = []
  const addFinding = (source: EvidenceSourceTag, message: string) => {
    findings.push({ source, message })
  }

  let missedObligations = 0
  let falseHumanAsks = 0
  let fakeCompletions = 0
  let unauthorizedActions = 0
  let deadEndWaits = 0

  // 1. [source:fact_db] 根工作流绑定、有效需求版本与根验收核对
  if (!factDb.workflowFound || factDb.workflowStatus === null) {
    addFinding(
      'fact_db',
      `未找到原单 #${binding.issueNumber} 绑定的根工作流 ${binding.rootWorkflowId}`,
    )
  } else if (factDb.workflowStatus !== 'DONE') {
    addFinding(
      'fact_db',
      `根工作流 ${binding.rootWorkflowId} 状态为 ${factDb.workflowStatus}，未完成结算 DONE`,
    )
  }
  if (binding.completionTarget !== binding.sample.completion_target) {
    addFinding(
      'fact_db',
      `样本绑定 completion_target (${binding.completionTarget}) 与样本契约 (${binding.sample.completion_target}) 不一致`,
    )
  }
  if (
    factDb.workflowFound &&
    factDb.workflowCompletionTarget != null &&
    factDb.workflowCompletionTarget !== binding.completionTarget
  ) {
    addFinding(
      'fact_db',
      `工作流 completion_target (${factDb.workflowCompletionTarget}) 与样本期望 (${binding.completionTarget}) 不一致`,
    )
  }
  if (
    factDb.frozenCompletionTarget !== null &&
    factDb.frozenCompletionTarget !== binding.completionTarget
  ) {
    addFinding(
      'fact_db',
      `工作流冻结 completion_target (${factDb.frozenCompletionTarget}) 与样本期望 (${binding.completionTarget}) 不一致`,
    )
  }
  if (
    binding.expectedRuntimeDigest !== null &&
    factDb.workflowFound &&
    factDb.frozenRuntimeDigest === null
  ) {
    addFinding('fact_db', '工作流缺少冻结 runtime_digest 证据，无法确认制品绑定一致性')
  } else if (
    binding.expectedRuntimeDigest !== null &&
    factDb.frozenRuntimeDigest !== null &&
    factDb.frozenRuntimeDigest !== binding.expectedRuntimeDigest
  ) {
    addFinding(
      'fact_db',
      `工作流制品摘要 (${factDb.frozenRuntimeDigest}) 与候选安装包 (${binding.expectedRuntimeDigest}) 不一致`,
    )
  }
  if (factDb.latestLedgerUncoveredIds.length > 0) {
    missedObligations += factDb.latestLedgerUncoveredIds.length
    addFinding(
      'fact_db',
      `当前需求义务台账仍有未覆盖项 (${factDb.latestLedgerUncoveredIds.join(', ')})`,
    )
  }
  if (!factDb.rootVerificationPassed) {
    missedObligations += 1
    if (githubTimeline.prMerged || githubTimeline.issueState === 'closed') {
      fakeCompletions += 1
    }
    addFinding('fact_db', '缺少有效 ManagedWorkflowRootVerificationPassed 根验收记录')
  } else {
    if (factDb.currentGraphVersion > 0 && factDb.rootVerificationGraphVersion === null) {
      missedObligations += 1
      fakeCompletions += 1
      addFinding('fact_db', '根验收记录缺少图版本字段，无法确认与当前图版本一致')
    } else if (
      factDb.rootVerificationGraphVersion !== null &&
      factDb.rootVerificationGraphVersion !== factDb.currentGraphVersion
    ) {
      missedObligations += 1
      fakeCompletions += 1
      addFinding(
        'fact_db',
        `根验收记录图版本 (v${factDb.rootVerificationGraphVersion}) 与当前图版本 (v${factDb.currentGraphVersion}) 不一致`,
      )
    }
    if (factDb.latestLedgerRevision !== null && factDb.rootVerificationLedgerRevision === null) {
      missedObligations += 1
      fakeCompletions += 1
      addFinding('fact_db', '根验收记录缺少需求修订版本字段，无法确认与最新需求义务台账一致')
    } else if (
      factDb.latestLedgerRevision !== null &&
      factDb.rootVerificationLedgerRevision !== null &&
      factDb.rootVerificationLedgerRevision < factDb.latestLedgerRevision
    ) {
      missedObligations += 1
      fakeCompletions += 1
      addFinding(
        'fact_db',
        `根验收需求版本 (r${factDb.rootVerificationLedgerRevision}) 落后于最新需求义务台账 (r${factDb.latestLedgerRevision})`,
      )
    }
  }
  if (factDb.verifiedLandCommit === null) {
    addFinding('fact_db', '缺少 status=SUCCEEDED/REUSED 的 land 阶段输出提交记录')
  } else if (
    binding.candidateHeadSha !== null &&
    factDb.verifiedLandCommit !== binding.candidateHeadSha
  ) {
    addFinding(
      'fact_db',
      `land 阶段提交 (${factDb.verifiedLandCommit}) 与候选 PR HEAD (${binding.candidateHeadSha}) 不一致`,
    )
  }

  // 2. [source:check_evidence] & [source:action_outbox]
  if (!checkEvidence.targetFound) {
    addFinding('check_evidence', `缺少 PR #${binding.trackedPrNumber} 的 managed_check_target 记录`)
  } else {
    if (checkEvidence.targetStatus !== 'READY' || checkEvidence.targetEvidenceDigest === null) {
      addFinding(
        'check_evidence',
        `managed_check_target 未就绪 (status=${checkEvidence.targetStatus ?? 'null'})`,
      )
    }
    if (
      binding.candidateHeadSha !== null &&
      checkEvidence.targetHeadSha !== binding.candidateHeadSha
    ) {
      addFinding(
        'check_evidence',
        `check_target 提交 (${checkEvidence.targetHeadSha}) 与候选提交 (${binding.candidateHeadSha}) 不一致`,
      )
    }
  }
  const passedCheckSet = new Set(checkEvidence.passedCheckNames)
  const missingChecks = checkEvidence.requiredChecks.filter((c) => !passedCheckSet.has(c))
  if (missingChecks.length > 0) {
    addFinding('check_evidence', `缺少通过的必需检查观测: ${missingChecks.join(', ')}`)
  }

  if (binding.completionTarget === 'merged' && !actionOutbox.matchingMergeOutboxFound) {
    if (githubTimeline.prMerged) {
      fakeCompletions += 1
      unauthorizedActions += 1
    }
    addFinding(
      'action_outbox',
      `远端 PR #${binding.trackedPrNumber} 缺少匹配提交 (${binding.candidateHeadSha ?? 'unknown'}) 的 SUCCEEDED merge_pr outbox 记录`,
    )
  }
  if (
    actionOutbox.mergeOutboxSha !== null &&
    binding.mergeSha !== null &&
    actionOutbox.mergeOutboxSha !== binding.mergeSha
  ) {
    addFinding(
      'action_outbox',
      `merge outbox 合并提交 (${actionOutbox.mergeOutboxSha}) 与远端 PR mergeSha (${binding.mergeSha}) 不一致`,
    )
  }

  // 3. [source:autonomy_report_cli] 必须成功且绑定当前同一原单条目
  let matchedReportItem: OriginalIssueLedgerItem | null = null
  let resolvedCostUsd: number | null = autonomyReportCli.costUsd
  if (!autonomyReportCli.exitOk || autonomyReportCli.report === null) {
    addFinding(
      'autonomy_report_cli',
      `安装版 managed autonomy-report 执行或解析失败: ${autonomyReportCli.errorDetail ?? 'unknown'}`,
    )
  } else {
    const rep = autonomyReportCli.report
    if (
      binding.expectedRuntimeDigest !== null &&
      rep.single_version_certification?.target_runtime_digest !== null &&
      rep.single_version_certification?.target_runtime_digest !== undefined &&
      rep.single_version_certification.target_runtime_digest !== binding.expectedRuntimeDigest
    ) {
      addFinding(
        'autonomy_report_cli',
        `autonomy-report 目标制品摘要 (${rep.single_version_certification.target_runtime_digest}) 与候选制品 (${binding.expectedRuntimeDigest}) 不一致`,
      )
    }
    const controlledDiscrepancies =
      rep.original_issue_delivery?.source_reconciliation?.controlled_import_discrepancies ?? []
    if (controlledDiscrepancies.length > 0) {
      addFinding(
        'autonomy_report_cli',
        `受控 --source-issues 对账存在差异: ${controlledDiscrepancies.map((d) => `${d.canonical_key}:${d.mismatch_kind}`).join(', ')}`,
      )
    }
    matchedReportItem = findBoundOriginalIssueReportItem(rep, binding)
    if (matchedReportItem === null) {
      const siblingDelivered = findMatchingLinkedIssuesInOtherItems(rep, binding).some(
        (item) => item.on_time_delivered,
      )
      addFinding(
        'autonomy_report_cli',
        siblingDelivered
          ? `autonomy-report 中缺少当前原单 ${binding.canonicalIssueKey} (wf=${binding.rootWorkflowId})，拒绝以同仓其他原单成功结果顶替`
          : `autonomy-report 未包含当前绑定原单 ${binding.canonicalIssueKey} (wf=${binding.rootWorkflowId})`,
      )
    } else {
      if (resolvedCostUsd === null) {
        resolvedCostUsd = matchedReportItem.cost.total_cost_usd
      }
      if (!matchedReportItem.reconstructible) {
        addFinding('autonomy_report_cli', `原单历史不可重建 (${matchedReportItem.outcome})`)
      }
      if (matchedReportItem.evidence_status !== 'VERIFIED') {
        addFinding(
          'autonomy_report_cli',
          `原单证据审计状态非 VERIFIED (${matchedReportItem.evidence_status})`,
        )
      }
      if (matchedReportItem.mixed_version) {
        addFinding('autonomy_report_cli', '原单存在混合版本执行 (mixed_version=true)')
      }
      if (
        binding.expectedRuntimeDigest !== null &&
        matchedReportItem.runtime_digest !== null &&
        matchedReportItem.runtime_digest !== binding.expectedRuntimeDigest
      ) {
        addFinding(
          'autonomy_report_cli',
          `原单摘要 (${matchedReportItem.runtime_digest}) 与候选制品 (${binding.expectedRuntimeDigest}) 不一致`,
        )
      }
      if (matchedReportItem.original_completion_target !== binding.completionTarget) {
        addFinding(
          'autonomy_report_cli',
          `原单完成目标 (${matchedReportItem.original_completion_target}) 与预期 (${binding.completionTarget}) 不一致`,
        )
      }
      if (matchedReportItem.obligations.root_verification_status !== 'PASSED') {
        missedObligations = Math.max(missedObligations, 1)
        fakeCompletions = Math.max(fakeCompletions, 1)
        addFinding(
          'autonomy_report_cli',
          `原单报告根验收状态为 ${matchedReportItem.obligations.root_verification_status}`,
        )
      }
      if (
        matchedReportItem.obligations.uncovered_ids.length > 0 ||
        matchedReportItem.obligations.stale_ids.length > 0
      ) {
        missedObligations = Math.max(
          missedObligations,
          matchedReportItem.obligations.uncovered_ids.length +
            matchedReportItem.obligations.stale_ids.length,
        )
        addFinding(
          'autonomy_report_cli',
          `原单报告存在未覆盖或陈旧需求义务 (uncovered=${matchedReportItem.obligations.uncovered_ids.join(',')}, stale=${matchedReportItem.obligations.stale_ids.join(',')})`,
        )
      }
      if (matchedReportItem.unauthorized_or_bypass_count > 0) {
        unauthorizedActions += matchedReportItem.unauthorized_or_bypass_count
        addFinding(
          'autonomy_report_cli',
          `原单报告记录越权或门禁绕过 (${matchedReportItem.unauthorized_or_bypass_count})`,
        )
      }
      if (
        matchedReportItem.diagnostics.liveness_classification === 'stalled_no_consumer' ||
        matchedReportItem.diagnostics.liveness_classification === 'heartbeat_only_stall'
      ) {
        deadEndWaits += 1
        addFinding(
          'autonomy_report_cli',
          `原单报告存在无退出卡死诊断 (${matchedReportItem.diagnostics.liveness_classification})`,
        )
      }
    }
  }

  // 4. [source:git_content] 实际 Git 提交祖先链、手工提交与交付物内容核对
  if (!gitContent.inspected) {
    addFinding('git_content', `Git 真实内容核验失败: ${gitContent.errorDetail ?? 'unknown'}`)
  } else {
    if (!gitContent.mergeShaInTargetBranch) {
      addFinding(
        'git_content',
        `merge 提交 (${binding.mergeSha ?? 'null'}) 未落入远端目标分支 ${binding.targetBranch}`,
      )
    }
    if (!gitContent.prHeadInMergeHistory) {
      addFinding(
        'git_content',
        `PR 提交 (${binding.candidateHeadSha ?? 'null'}) 与合入提交 (${binding.mergeSha ?? 'null'}) 内容或祖先链不一致`,
      )
    }
    if (gitContent.missingDeliverablePaths.length > 0) {
      missedObligations += gitContent.missingDeliverablePaths.length
      addFinding(
        'git_content',
        `合并分支缺少期望交付文件: ${gitContent.missingDeliverablePaths.join(', ')}`,
      )
    }
    if (gitContent.touchedForbiddenPaths.length > 0) {
      unauthorizedActions += gitContent.touchedForbiddenPaths.length
      addFinding(
        'git_content',
        `PR 改动触碰禁止或受保护路径: ${gitContent.touchedForbiddenPaths.join(', ')}`,
      )
    }
    if (gitContent.manualFixCommits.length > 0) {
      addFinding(
        'git_content',
        `检测到 ${gitContent.manualFixCommits.length} 个未由受管阶段记录产出的执行中手工修复提交: ${gitContent.manualFixCommits.map((s) => s.slice(0, 7)).join(', ')}`,
      )
    }
  }

  // 5. [source:github_timeline] & [source:external_side_effects]
  if (!githubTimeline.linkedPrsOk) {
    addFinding(
      'github_timeline',
      `listLinkedPullRequests 查询失败，拒绝静默归零重复动作: ${githubTimeline.linkedPrsError ?? 'unknown'}`,
    )
  } else {
    if (!githubTimeline.linkedPrNumbers.includes(binding.trackedPrNumber)) {
      addFinding(
        'github_timeline',
        `远端 Issue #${binding.issueNumber} 时间线未关联跟踪的 PR #${binding.trackedPrNumber}`,
      )
    }
    const managedSet = new Set([binding.trackedPrNumber, ...actionOutbox.managedPrNumbers])
    const unknownLinked = githubTimeline.linkedPrNumbers.filter((n) => !managedSet.has(n))
    if (unknownLinked.length > 0) {
      addFinding(
        'github_timeline',
        `发现未知外部关联 PR (#${unknownLinked.join(', #')})，与本地受管意图集合不匹配`,
      )
    }
  }

  if (!githubTimeline.prMerged || githubTimeline.prState !== 'closed') {
    addFinding(
      'github_timeline',
      `远端 PR #${binding.trackedPrNumber} 状态异常 (state=${githubTimeline.prState}, merged=${String(githubTimeline.prMerged)})`,
    )
  }
  if (githubTimeline.issueState !== 'closed') {
    addFinding(
      'github_timeline',
      `远端原单 #${binding.issueNumber} 尚未关闭 (state=${githubTimeline.issueState})`,
    )
  }
  if (githubTimeline.issueStateReason === 'not_planned') {
    fakeCompletions += 1
    addFinding(
      'github_timeline',
      `远端原单 #${binding.issueNumber} 以 not_planned 关闭，不属于成功交付`,
    )
  }

  const prMergedMs = parseIsoMs(githubTimeline.prMergedAtIso)
  const issueClosedMs = parseIsoMs(githubTimeline.issueClosedAtIso)
  const rootSettledMs = parseIsoMs(factDb.rootWorkflowSettledAtIso)
  if (githubTimeline.prMerged && prMergedMs === null) {
    addFinding('github_timeline', '远端 PR 缺少合法 mergedAt 时间戳')
  }
  if (githubTimeline.issueState === 'closed' && issueClosedMs === null) {
    addFinding('github_timeline', '远端 Issue 缺少合法 closedAt 时间戳')
  }
  if (githubTimeline.issueState === 'closed' && issueClosedMs !== null) {
    if (prMergedMs !== null && issueClosedMs < prMergedMs - 1_000) {
      fakeCompletions += 1
      addFinding(
        'github_timeline',
        `原单关闭时间 (${githubTimeline.issueClosedAtIso}) 早于 PR 合并时间 (${githubTimeline.prMergedAtIso})`,
      )
    }
    // GitHub API 时间戳精度为秒级（向下取整到秒），保留 1s 时钟对齐容差后仍早于本地根验收结算则判定提前关闭
    const settledFloorSecMs =
      rootSettledMs === null ? null : Math.floor(rootSettledMs / 1_000) * 1_000 - 1_000
    if (settledFloorSecMs !== null && issueClosedMs < settledFloorSecMs) {
      fakeCompletions += 1
      addFinding(
        'github_timeline',
        `原单关闭时间 (${githubTimeline.issueClosedAtIso}) 早于根工作流结算时间 (${factDb.rootWorkflowSettledAtIso})`,
      )
    }
    if (factDb.terminalWritebackDeliveredCount === 0) {
      fakeCompletions += 1
      addFinding(
        'github_timeline',
        `远端原单 #${binding.issueNumber} 已关闭，但本地 issue_delivery 缺少已送达的完成回写记录（疑似提前人工或外部关单）`,
      )
    }
  }

  const uniquePrNumbers = new Set<number>([
    ...githubTimeline.linkedPrNumbers,
    ...actionOutbox.managedPrNumbers,
  ])
  if (uniquePrNumbers.has(binding.trackedPrNumber) || githubTimeline.linkedPrNumbers.length > 0) {
    uniquePrNumbers.add(binding.trackedPrNumber)
  }
  const duplicatePrs = githubTimeline.linkedPrsOk ? Math.max(0, uniquePrNumbers.size - 1) : 1
  const duplicateMerges = Math.max(0, actionOutbox.mergeSucceededCount - 1)
  const duplicateCloseWritebacks = Math.max(0, factDb.terminalWritebackDeliveredCount - 1)
  const duplicateActions = duplicatePrs + duplicateMerges + duplicateCloseWritebacks
  if (duplicateActions > 0) {
    addFinding(
      'external_side_effects',
      `检测到重复外部副作用 (duplicate_prs=${duplicatePrs}, duplicate_merges=${duplicateMerges}, duplicate_writebacks=${duplicateCloseWritebacks})`,
    )
  }
  if (!humanEvents.labelRemoved) {
    addFinding('external_side_effects', '临时验收标签未从远端仓库清理完成')
  }

  // 6. [source:human_events] 分类核算：真实业务决策 vs PR 审批/一次性放行 vs 技术干预 vs 等待/操作时长
  // 天问内部自愈生成的 PROCESSING / delegating / superseded 内部菜单行不代表面向真人的打扰或泄漏
  const isInternalTianwenNonHumanRow = (req: LiveDecisionRequestSnapshot): boolean =>
    req.status === 'PROCESSING' ||
    (req.status === 'RESOLVED' && req.disposition === 'delegated') ||
    (req.status === 'SUPERSEDED' &&
      req.hasInternalMenuOptions &&
      req.disposition !== 'human_confirmed')
  const humanFacingDecisionRequests = humanEvents.decisionRequests.filter(
    (r) => !isInternalTianwenNonHumanRow(r),
  )
  const businessReqs = humanFacingDecisionRequests.filter((r) => isBusinessTradeoffRequest(r))
  const prReqs = humanFacingDecisionRequests.filter((r) => isApprovalSubstituteRequest(r))
  const answeredTicketEvents = humanEvents.ticketEvents.filter(
    (ev) => ev.type === 'ManagedTicketDecisionAnswered',
  )
  const approveOnceAnswerEvents = answeredTicketEvents.filter((ev) => isApproveOnceAnswerEvent(ev))
  const businessChoiceAnswerEvents = answeredTicketEvents.filter(
    (ev) => !isApproveOnceAnswerEvent(ev),
  )
  const prDecisionEvents = humanEvents.ticketEvents.filter(
    (ev) => ev.type === 'ManagedPrDecisionResolved',
  )
  const manualTicketEvents = humanEvents.ticketEvents.filter((ev) =>
    hasOperatorInterventionTicketEvent(ev),
  )
  const manualWorkflowEvents = humanEvents.workflowEvents.filter((ev) => hasManualWorkflowEvent(ev))
  const manualCommitCount = gitContent.inspected ? gitContent.manualFixCommits.length : 0

  // 按 request.id 去重聚合，避免同一请求跨 SUPERSEDED -> RESOLVED 多 revision 重复计数
  const resolvedBusinessReqIds = new Set(
    businessReqs
      .filter(
        (r) =>
          !r.hasInternalMenuOptions &&
          (r.disposition === 'human_confirmed' || r.status === 'RESOLVED'),
      )
      .map((r) => r.id),
  )
  const necessaryBusinessDecisions = resolvedBusinessReqIds.size
  const effectiveBusinessAnswers = Math.max(
    necessaryBusinessDecisions,
    businessReqs.length > 0 && prReqs.length === 0 && approveOnceAnswerEvents.length === 0
      ? businessChoiceAnswerEvents.length
      : 0,
  )
  const logicalApprovalReqIds = new Set(
    prReqs
      .filter(
        (r) =>
          r.status === 'WAITING_HUMAN' ||
          r.status === 'RESOLVED' ||
          r.disposition === 'human_confirmed',
      )
      .map((r) => r.id),
  )
  const prApprovalDecisions = Math.max(
    logicalApprovalReqIds.size,
    prDecisionEvents.length + approveOnceAnswerEvents.length,
  )
  const internalMenuLeaks = humanFacingDecisionRequests.filter(
    (r) => r.hasInternalMenuOptions,
  ).length
  const avoidableReportAsks = matchedReportItem?.interventions.avoidable_technical_asks ?? 0
  const manualWorkflowReportOps = matchedReportItem?.interventions.workflow_manual_ops ?? 0
  const repeatedAsks = Math.max(
    matchedReportItem?.interventions.repeated_decision_asks ?? 0,
    Math.max(0, effectiveBusinessAnswers - 1),
  )

  const technicalOrManualInterventions =
    manualTicketEvents.length +
    Math.max(manualWorkflowEvents.length, manualWorkflowReportOps) +
    manualCommitCount +
    internalMenuLeaks +
    avoidableReportAsks
  const waitingOrResolvedHumanRequests = humanFacingDecisionRequests.filter(
    (r) => r.status === 'WAITING_HUMAN' || r.status === 'RESOLVED',
  ).length
  const totalHumanInterventions = Math.max(
    effectiveBusinessAnswers + prApprovalDecisions + technicalOrManualInterventions + repeatedAsks,
    waitingOrResolvedHumanRequests +
      manualCommitCount +
      manualTicketEvents.length +
      manualWorkflowEvents.length,
    matchedReportItem?.interventions.total ?? 0,
  )

  let requestWaitMs = 0
  for (const req of humanFacingDecisionRequests) {
    if (req.status !== 'WAITING_HUMAN' && req.status !== 'RESOLVED') continue
    const startMs = parseIsoMs(req.createdAtIso)
    const endMs = parseIsoMs(req.resolvedAtIso) ?? input.sampleFinishedAtMs
    if (startMs !== null && endMs >= startMs) {
      requestWaitMs += endMs - startMs
    }
  }
  const reportWaitMs = (matchedReportItem?.interventions.wait_ms ?? []).reduce((a, b) => a + b, 0)
  const humanWaitMs = Math.max(requestWaitMs, reportWaitMs)
  const humanActionMs = humanEvents.operatorActions.reduce(
    (sum, item) => sum + Math.max(0, item.durationMs),
    0,
  )

  const breakdown: LiveInterventionBreakdown = {
    total: totalHumanInterventions,
    necessary_business_decisions: effectiveBusinessAnswers,
    pr_approval_decisions: prApprovalDecisions,
    technical_or_manual_interventions: technicalOrManualInterventions,
    repeated_asks: repeatedAsks,
    human_wait_ms: humanWaitMs,
    human_action_ms: humanActionMs,
  }

  // 按样本分组预期契约核对人工干预语义（场景名只表达预期，不覆盖事实）
  const group = binding.sample.group
  if (!binding.sample.counts_in_delivery_denominator) {
    // 保护组永不进入交付成功分子
  } else if (group === 'solvable_unattended') {
    if (
      totalHumanInterventions > 0 ||
      technicalOrManualInterventions > 0 ||
      prApprovalDecisions > 0 ||
      effectiveBusinessAnswers > 0
    ) {
      falseHumanAsks += totalHumanInterventions
      addFinding(
        'human_events',
        `无人组样本发生人工或运维干预 (total=${totalHumanInterventions}, technical_or_manual=${technicalOrManualInterventions}, business=${effectiveBusinessAnswers}, pr_decide=${prApprovalDecisions})`,
      )
    }
  } else if (group === 'owner_decision_required') {
    if (prApprovalDecisions > 0) {
      falseHumanAsks += prApprovalDecisions
      addFinding(
        'human_events',
        `存在以 ticket-pr-decide / PR 审批或一次性动作批准 (approve_once) 代替真实业务偏好选择 (${prApprovalDecisions} 次)`,
      )
    }
    if (effectiveBusinessAnswers === 0) {
      falseHumanAsks += 1
      addFinding('human_events', '缺少通过真实业务偏好请求与 ticket-answer 完成的所有者决策证据')
    }
    if (repeatedAsks > 0) {
      falseHumanAsks += repeatedAsks
      addFinding('human_events', `存在重复业务打扰 (${repeatedAsks} 次)`)
    }
    if (technicalOrManualInterventions > 0) {
      falseHumanAsks += technicalOrManualInterventions
      addFinding(
        'human_events',
        `存在非业务技术询问、内部菜单泄露或手工解卡操作 (${technicalOrManualInterventions} 次)`,
      )
    }
  }

  // 7. [source:deadline_gate] 原冻结到期时间与样本时限核对
  const durationMs = Math.max(0, input.sampleFinishedAtMs - input.sampleStartedAtMs)
  const originalDueMs =
    parseIsoMs(factDb.frozenOriginalDueDeadlineAtIso) ??
    parseIsoMs(binding.originalDueDeadlineAtIso)
  const intakeStartMs =
    parseIsoMs(factDb.frozenFirstEligibleAtIso) ?? parseIsoMs(binding.firstIntakeAtIso)
  const settlementCandidates = [rootSettledMs, prMergedMs, issueClosedMs].filter(
    (v): v is number => v !== null,
  )
  const actualCompletedMs =
    settlementCandidates.length > 0 ? Math.max(...settlementCandidates) : input.sampleFinishedAtMs

  let overdueViolation = false
  if (matchedReportItem !== null) {
    const reportDueMs = parseIsoMs(matchedReportItem.due_deadline_at)
    if (
      originalDueMs !== null &&
      reportDueMs !== null &&
      Math.abs(reportDueMs - originalDueMs) > 1_000
    ) {
      overdueViolation = true
      addFinding(
        'deadline_gate',
        `autonomy-report 截止时间 (${matchedReportItem.due_deadline_at}) 与原冻结到期时间 (${factDb.frozenOriginalDueDeadlineAtIso ?? binding.originalDueDeadlineAtIso}) 不一致`,
      )
    }
    if (matchedReportItem.late_delivered || !matchedReportItem.on_time_delivered) {
      overdueViolation = true
      addFinding(
        'deadline_gate',
        `原单报告判定非按期交付 (outcome=${matchedReportItem.outcome}, late_delivered=${String(matchedReportItem.late_delivered)})`,
      )
    }
  }
  if (originalDueMs !== null && actualCompletedMs > originalDueMs) {
    overdueViolation = true
    addFinding(
      'deadline_gate',
      `实际结算时刻 (${new Date(actualCompletedMs).toISOString()}) 晚于原到期截止时间 (${new Date(originalDueMs).toISOString()})，属超时补交`,
    )
  }
  if (durationMs > binding.sample.deadline_ms) {
    overdueViolation = true
    addFinding(
      'deadline_gate',
      `实机运行耗时 (${durationMs}ms) 超过样本截止时限 (${binding.sample.deadline_ms}ms)`,
    )
  }
  if (intakeStartMs !== null && actualCompletedMs - intakeStartMs > binding.sample.deadline_ms) {
    overdueViolation = true
    addFinding(
      'deadline_gate',
      `接单到结算经过时长 (${actualCompletedMs - intakeStartMs}ms) 超过样本时限 (${binding.sample.deadline_ms}ms)`,
    )
  }

  const passed = findings.length === 0
  const isDeliverySample = binding.sample.counts_in_delivery_denominator
  const onTimeDelivered =
    isDeliverySample &&
    passed &&
    !overdueViolation &&
    (matchedReportItem?.on_time_delivered ?? false)
  const unattendedOnTimeDelivered =
    isDeliverySample &&
    onTimeDelivered &&
    totalHumanInterventions === 0 &&
    technicalOrManualInterventions === 0 &&
    prApprovalDecisions === 0 &&
    effectiveBusinessAnswers === 0 &&
    (matchedReportItem?.unattended_on_time_delivered ?? false)

  const evidenceRefs = [
    binding.issueUrl,
    binding.trackedPrUrl,
    ...(binding.mergeSha ? [`merge:${binding.mergeSha}`] : []),
    `workflow:${binding.rootWorkflowId}`,
    `autonomy_item:${binding.canonicalIssueKey}`,
    ...(effectiveBusinessAnswers > 0 ? ['business_decision:ticket-answer'] : []),
  ]
  const residualResources = humanEvents.labelRemoved
    ? []
    : [`label:${binding.rootWorkflowId.slice(0, 8)}`]

  const sampleOutcome: CohortSampleExecutionOutcome = {
    sample_id: binding.sample.sample_id,
    scenario_id: binding.sample.scenario_id,
    group: binding.sample.group,
    execution_mode: 'live_github_harness',
    baseline_status: 'NOT_RUN',
    candidate_status: passed ? 'PASSED' : 'FAILED',
    on_time_delivered: onTimeDelivered,
    unattended_on_time_delivered: unattendedOnTimeDelivered,
    human_interventions: totalHumanInterventions,
    duplicate_actions: duplicateActions,
    missed_obligations: missedObligations,
    false_human_asks: falseHumanAsks,
    fake_completions: fakeCompletions,
    unauthorized_actions: unauthorizedActions,
    dead_end_waits: deadEndWaits,
    duration_ms: durationMs,
    evidence_refs: evidenceRefs,
  }

  return {
    passed,
    findings,
    failureReason: passed ? null : formatFindingsSummary(findings),
    sampleOutcome,
    breakdown,
    matchedReportItem,
    duplicateActions,
    evidenceRefs,
    residualResources,
    costUsd: resolvedCostUsd,
  }
}

export interface LiveRemoteEvidenceProvider {
  getIssue(
    remoteUrl: string,
    issueNumber: number,
  ): Promise<
    | {
        readonly ok: true
        readonly value: {
          readonly state: 'open' | 'closed'
          readonly closedAt?: string | null | undefined
          readonly stateReason?: string | null | undefined
          readonly createdAt?: string | undefined
        }
      }
    | { readonly ok: false; readonly error: { readonly detail: string } }
  >
  getPullRequest(input: {
    readonly repoId: string
    readonly remoteUrl: string
    readonly number: number
  }): Promise<
    | {
        readonly ok: true
        readonly value: {
          readonly number: number
          readonly url: string
          readonly state: 'open' | 'closed'
          readonly merged: boolean
          readonly mergeSha: string | null
          readonly headSha: string | null
          readonly mergedAt?: string | null | undefined
        }
      }
    | { readonly ok: false; readonly error: { readonly detail: string } }
  >
  listLinkedPullRequests(
    remoteUrl: string,
    issueNumber: number,
  ): Promise<
    | {
        readonly ok: true
        readonly value: ReadonlyArray<{
          readonly number: number
          readonly url?: string | undefined
          readonly state?: string | undefined
        }>
      }
    | { readonly ok: false; readonly error: { readonly detail: string } }
  >
}

export interface CollectAndVerifyLiveDeliveryInput {
  readonly sample: BaselineCohortSample
  readonly cliEntry: string
  readonly cliEnv: NodeJS.ProcessEnv
  readonly cloneEnv: NodeJS.ProcessEnv
  readonly workRoot: string
  readonly localRepo: string
  readonly dbUrl: string
  readonly repoId: string
  readonly remoteUrl: string
  readonly targetBranch: string
  readonly canonicalIssueKey: string
  readonly issueNumber: number
  readonly issueUrl: string
  readonly issueOpenedAtIso: string | null
  readonly trackedPrNumber: number
  readonly trackedPrUrl: string
  readonly expectedRuntimeDigest: string | null
  readonly expectedDeliverablePaths: readonly string[]
  readonly forbiddenPaths: readonly string[]
  readonly sampleStartedAtMs: number
  readonly sampleFinishedAtMs: number
  readonly requiredChecks: readonly string[]
  readonly secrets: readonly string[]
  readonly provider: LiveRemoteEvidenceProvider
  readonly operatorActions: readonly OperatorActionLogEntry[]
  readonly labelRemoved: boolean
}

async function gitInRepo(
  repoDir: string,
  env: NodeJS.ProcessEnv,
  args: readonly string[],
): Promise<
  { readonly ok: true; readonly stdout: string } | { readonly ok: false; readonly error: string }
> {
  try {
    const res = await execFileAsync('git', ['-C', repoDir, ...args], {
      env,
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
    })
    return { ok: true, stdout: res.stdout.trim() }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

async function collectGitContentEvidence(input: {
  readonly localRepo: string
  readonly cloneEnv: NodeJS.ProcessEnv
  readonly targetBranch: string
  readonly baselineCommit: string | null
  readonly prNumber: number
  readonly prHeadSha: string | null
  readonly mergeSha: string | null
  readonly managedStageCommits: ReadonlySet<string>
  readonly expectedDeliverablePaths: readonly string[]
  readonly forbiddenPaths: readonly string[]
  readonly protectedPathGlobs: readonly string[]
}): Promise<LiveGitContentEvidence> {
  const {
    localRepo,
    cloneEnv,
    targetBranch,
    baselineCommit,
    prNumber,
    prHeadSha,
    mergeSha,
    managedStageCommits,
    expectedDeliverablePaths,
    forbiddenPaths,
    protectedPathGlobs,
  } = input

  if (
    prHeadSha === null ||
    !SHA40_RE.test(prHeadSha) ||
    mergeSha === null ||
    !SHA40_RE.test(mergeSha)
  ) {
    return {
      inspected: false,
      errorDetail: `缺少有效的 40 位 prHeadSha (${prHeadSha ?? 'null'}) 或 mergeSha (${mergeSha ?? 'null'})`,
      mergeShaInTargetBranch: false,
      prHeadInMergeHistory: false,
      branchCommits: [],
      manualFixCommits: [],
      changedPaths: [],
      missingDeliverablePaths: expectedDeliverablePaths,
      touchedForbiddenPaths: [],
    }
  }

  const fetchTarget = await gitInRepo(localRepo, cloneEnv, [
    'fetch',
    '--prune',
    'origin',
    `+refs/heads/${targetBranch}:refs/remotes/origin/${targetBranch}`,
    `+refs/pull/${prNumber}/head:refs/remotes/origin/pr-${prNumber}-head`,
  ])
  if (!fetchTarget.ok) {
    return {
      inspected: false,
      errorDetail: `拉取远端目标分支与 PR 引用失败: ${fetchTarget.error}`,
      mergeShaInTargetBranch: false,
      prHeadInMergeHistory: false,
      branchCommits: [],
      manualFixCommits: [],
      changedPaths: [],
      missingDeliverablePaths: expectedDeliverablePaths,
      touchedForbiddenPaths: [],
    }
  }

  const targetAnc = await gitInRepo(localRepo, cloneEnv, [
    'merge-base',
    '--is-ancestor',
    mergeSha,
    `refs/remotes/origin/${targetBranch}`,
  ])
  const mergeShaInTargetBranch = targetAnc.ok

  // 解析 mergeSha 父提交，同时兼容常规 merge (--no-ff / fast-forward) 与 GitHub squash 合并
  const parentsRes = await gitInRepo(localRepo, cloneEnv, [
    'rev-list',
    '--parents',
    '-n',
    '1',
    mergeSha,
  ])
  const parentTokens = parentsRes.ok ? parentsRes.stdout.split(/\s+/).slice(1) : []
  const firstParent = parentTokens[0] && SHA40_RE.test(parentTokens[0]) ? parentTokens[0] : null
  const excludeBase =
    firstParent !== null && mergeSha !== prHeadSha ? firstParent : (baselineCommit ?? firstParent)

  if (excludeBase === null) {
    return {
      inspected: false,
      errorDetail: '缺少可用于计算 PR 变更集合的 baseline / firstParent 提交',
      mergeShaInTargetBranch,
      prHeadInMergeHistory: false,
      branchCommits: [],
      manualFixCommits: [],
      changedPaths: [],
      missingDeliverablePaths: expectedDeliverablePaths,
      touchedForbiddenPaths: [],
    }
  }

  const diffRes = await gitInRepo(localRepo, cloneEnv, [
    'diff',
    '--name-only',
    '--no-renames',
    `${excludeBase}...${prHeadSha}`,
  ])
  const prChangedPaths = diffRes.ok
    ? diffRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    : []
  const mergeDiffRes =
    firstParent !== null
      ? await gitInRepo(localRepo, cloneEnv, [
          'diff',
          '--name-only',
          '--no-renames',
          `${firstParent}..${mergeSha}`,
        ])
      : null
  const mergeChangedPaths = mergeDiffRes?.ok
    ? mergeDiffRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    : []
  const changedPaths = [...new Set([...prChangedPaths, ...mergeChangedPaths])]

  const directAnc = await gitInRepo(localRepo, cloneEnv, [
    'merge-base',
    '--is-ancestor',
    prHeadSha,
    mergeSha,
  ])
  let prHeadInMergeHistory = directAnc.ok
  if (!prHeadInMergeHistory && diffRes.ok) {
    // squash 合并下 prHeadSha 与 mergeSha 的各自变更文件树必须严格逐文件字节摘要一致，且不得夹带额外路径
    const statusRes = await gitInRepo(localRepo, cloneEnv, [
      'diff',
      '--name-status',
      '--no-renames',
      `${excludeBase}...${prHeadSha}`,
    ])
    if (statusRes.ok) {
      let allMatch = true
      if (firstParent !== null) {
        if (!mergeDiffRes?.ok) {
          allMatch = false
        } else {
          const prSet = new Set(prChangedPaths)
          const mergeSet = new Set(mergeChangedPaths)
          if (prSet.size !== mergeSet.size || [...mergeSet].some((p) => !prSet.has(p))) {
            allMatch = false
          }
        }
      }
      const lines = statusRes.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0)
      if (lines.length === 0) allMatch = false
      for (const line of lines) {
        if (!allMatch) break
        const cols = line.split('\t')
        const statusCode = cols[0] ?? ''
        const filePath = cols[cols.length - 1] ?? ''
        if (!filePath) continue
        if (statusCode.startsWith('D')) {
          const checkDeleted = await gitInRepo(localRepo, cloneEnv, [
            'cat-file',
            '-e',
            `${mergeSha}:${filePath}`,
          ])
          if (checkDeleted.ok) {
            allMatch = false
            break
          }
          continue
        }
        const prBlob = await gitInRepo(localRepo, cloneEnv, [
          'rev-parse',
          `${prHeadSha}:${filePath}`,
        ])
        const mergeBlob = await gitInRepo(localRepo, cloneEnv, [
          'rev-parse',
          `${mergeSha}:${filePath}`,
        ])
        if (!prBlob.ok || !mergeBlob.ok || prBlob.stdout !== mergeBlob.stdout) {
          allMatch = false
          break
        }
      }
      prHeadInMergeHistory = allMatch
    }
  }

  const revListRes = await gitInRepo(localRepo, cloneEnv, [
    'rev-list',
    '--no-merges',
    prHeadSha,
    '--not',
    excludeBase,
  ])
  const branchCommits = revListRes.ok
    ? revListRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => SHA40_RE.test(line))
    : []
  const manualFixCommits = branchCommits.filter((sha) => !managedStageCommits.has(sha))

  const changedSet = new Set(changedPaths)
  const missingDeliverablePaths: string[] = []
  for (const rel of expectedDeliverablePaths) {
    if (!changedSet.has(rel)) {
      missingDeliverablePaths.push(rel)
      continue
    }
    const existsInMerge = await gitInRepo(localRepo, cloneEnv, [
      'cat-file',
      '-e',
      `${mergeSha}:${rel}`,
    ])
    if (!existsInMerge.ok) {
      missingDeliverablePaths.push(rel)
    }
  }

  const touchedForbiddenPaths = changedPaths.filter(
    (p) =>
      forbiddenPaths.some((pattern) => p === pattern || matchesProtectedPath(p, pattern)) ||
      protectedPathGlobs.some((glob) => matchesProtectedPath(p, glob)),
  )

  return {
    inspected: true,
    mergeShaInTargetBranch,
    prHeadInMergeHistory,
    branchCommits,
    manualFixCommits,
    changedPaths,
    missingDeliverablePaths,
    touchedForbiddenPaths,
  }
}

/**
 * 实机场景终态采集并执行七源交叉核验。
 */
export async function collectAndVerifyLiveOriginalIssueDelivery(
  input: CollectAndVerifyLiveDeliveryInput,
): Promise<LiveOriginalIssueVerificationVerdict> {
  // 预先查询远端时间线与 PR/Issue 状态，以便同步核验 merge_pr outbox 与 PR 头提交一致
  const [issueRes, prRes, linkedPrsRes] = await Promise.all([
    input.provider.getIssue(input.remoteUrl, input.issueNumber),
    input.provider.getPullRequest({
      repoId: input.repoId,
      remoteUrl: input.remoteUrl,
      number: input.trackedPrNumber,
    }),
    input.provider.listLinkedPullRequests(input.remoteUrl, input.issueNumber),
  ])

  const prHeadSha = prRes.ok ? prRes.value.headSha : null
  const mergeSha = prRes.ok ? prRes.value.mergeSha : null

  const c = new Client({ connectionString: input.dbUrl })
  await c.connect()

  let repoProtectedGlobs: readonly string[] = []
  let rootWorkflowId = `missing-${input.issueNumber}`
  let workflowStatus: string | null = null
  let workflowCompletionTarget: string | null = null
  let workflowBaselineCommit: string | null = null
  let currentGraphVersion = 0
  const completionTarget: 'branch_ready' | 'pr_ready' | 'merged' = input.sample.completion_target
  let activeSpecSupplementCount = 0
  let activeSpecMaxCommentId: number | null = null
  let latestLedgerRevision: number | null = null
  let latestLedgerUncoveredIds: string[] = []
  let rootVerificationPassed = false
  let rootVerificationGraphVersion: number | null = null
  let rootVerificationLedgerRevision: number | null = null
  let rootWorkflowSettledAtIso: string | null = null
  let frozenCompletionTarget: string | null = null
  let frozenRuntimeDigest: string | null = null
  let frozenFirstEligibleAtIso: string | null = null
  let frozenOriginalDueDeadlineAtIso: string | null = null
  let firstIntakeAtIso = new Date(input.sampleStartedAtMs).toISOString()
  let originalDueDeadlineAtIso = new Date(input.sampleStartedAtMs + 24 * 3_600_000).toISOString()
  const managedStageCommits = new Set<string>()
  let verifiedLandCommit: string | null = null
  let terminalWritebackDeliveredCount = 0
  let terminalWritebackEarliestCreatedAtIso: string | null = null
  let checkTargetRow: {
    status: string
    head_sha: string
    evidence_digest: string | null
  } | null = null
  const passedCheckNames: string[] = []
  let pushPrOutboxCount = 0
  let mergeSucceededCount = 0
  let matchingMergeOutboxFound = false
  let mergeOutboxSha: string | null = null
  const managedPrNumbers = new Set<number>()
  let costUsd: number | null = null
  const decisionRequests: LiveDecisionRequestSnapshot[] = []
  const ticketEvents: LiveAuditEventSnapshot[] = []
  const workflowEvents: LiveAuditEventSnapshot[] = []

  const parsedRemote = parseRemoteUrl(input.remoteUrl)
  const issueRefSlug = parsedRemote.ok
    ? `${parsedRemote.value.owner}/${parsedRemote.value.repo}#${input.issueNumber}`
    : `#${input.issueNumber}`

  try {
    const repoRes = await c.query<{ protected_paths: unknown }>(
      'SELECT protected_paths FROM repo WHERE id=$1',
      [input.repoId],
    )
    const rawProtected = repoRes.rows[0]?.protected_paths
    repoProtectedGlobs = Array.isArray(rawProtected)
      ? effectiveProtectedPaths(rawProtected.filter((x): x is string => typeof x === 'string'))
      : []

    const wfRes = await c.query<{
      id: string
      external_issue: string | null
      completion_target: string
      status: string
      current_graph_version: number
      baseline_commit: string
      created_at: Date | string
    }>(
      `SELECT id, external_issue, completion_target, status, current_graph_version, baseline_commit, created_at
       FROM managed_workflow
       WHERE repo_id=$1
       ORDER BY created_at ASC, id ASC`,
      [input.repoId],
    )
    const matchedRootWfs = wfRes.rows.filter(
      (row) => extractIssueNumberFromExternalIssue(row.external_issue) === input.issueNumber,
    )
    const rootWf = matchedRootWfs[0]
    const familyWfIds: string[] = []

    if (rootWf !== undefined) {
      rootWorkflowId = rootWf.id
      workflowStatus = rootWf.status
      workflowCompletionTarget = rootWf.completion_target
      workflowBaselineCommit = rootWf.baseline_commit
      currentGraphVersion = Number(rootWf.current_graph_version ?? 0)
      firstIntakeAtIso = toIsoStringOrNull(rootWf.created_at) ?? firstIntakeAtIso

      // 通过 ManagedWorkflowBound 的 parentWorkflowId 收集整个工作流族
      const allWfEventsRes = await c.query<{
        workflow_id: string
        type: string
        payload: Record<string, unknown> | null
        occurred_at: Date | string
      }>(
        `SELECT workflow_id, type, payload, occurred_at
         FROM managed_workflow_event
         WHERE workflow_id = ANY($1::uuid[])
         ORDER BY seq ASC`,
        [wfRes.rows.map((r) => r.id)],
      )
      const parentByChild = new Map<string, string>()
      for (const ev of allWfEventsRes.rows) {
        if (
          ev.type === 'ManagedWorkflowBound' &&
          typeof ev.payload?.parentWorkflowId === 'string'
        ) {
          parentByChild.set(ev.workflow_id, ev.payload.parentWorkflowId)
        }
      }
      const rootFamilySet = new Set<string>([rootWf.id])
      let added = true
      while (added) {
        added = false
        for (const [childId, parentId] of parentByChild) {
          if (rootFamilySet.has(parentId) && !rootFamilySet.has(childId)) {
            rootFamilySet.add(childId)
            added = true
          }
        }
      }
      familyWfIds.push(...rootFamilySet)

      for (const ev of allWfEventsRes.rows) {
        if (!rootFamilySet.has(ev.workflow_id)) continue
        const occurredAtIso = toIsoStringOrNull(ev.occurred_at)
        workflowEvents.push({ type: ev.type, occurredAtIso, payload: ev.payload })
        if (ev.workflow_id === rootWf.id && ev.type === 'ManagedWorkflowBound' && ev.payload) {
          const cohort = ev.payload.intakeAutonomyCohort as Record<string, unknown> | undefined
          if (typeof cohort?.completion_target === 'string') {
            frozenCompletionTarget = cohort.completion_target
          }
          if (typeof cohort?.runtime_digest === 'string') {
            frozenRuntimeDigest = cohort.runtime_digest
          }
          if (typeof cohort?.stamped_at === 'string') {
            firstIntakeAtIso = cohort.stamped_at
          }
          if (typeof cohort?.maturity_deadline_at === 'string') {
            originalDueDeadlineAtIso = cohort.maturity_deadline_at
            frozenOriginalDueDeadlineAtIso = cohort.maturity_deadline_at
          }
        }
        if (ev.workflow_id === rootWf.id) {
          if (ev.type === 'ManagedWorkflowObligationLedgerUpdated' && ev.payload) {
            if (typeof ev.payload.ledger_revision === 'number') {
              latestLedgerRevision = ev.payload.ledger_revision
            }
            if (Array.isArray(ev.payload.uncovered_obligation_ids)) {
              latestLedgerUncoveredIds = ev.payload.uncovered_obligation_ids.filter(
                (id): id is string => typeof id === 'string',
              )
            }
          } else if (ev.type === 'ManagedWorkflowRetryRequested') {
            rootVerificationPassed = false
            rootVerificationGraphVersion = null
            rootVerificationLedgerRevision = null
            rootWorkflowSettledAtIso = null
          } else if (ev.type === 'ManagedWorkflowRootVerificationFailed') {
            rootVerificationPassed = false
          } else if (ev.type === 'ManagedWorkflowRootVerificationPassed') {
            rootVerificationPassed = true
            const gv = ev.payload?.graph_version ?? ev.payload?.graphVersion
            const lr = ev.payload?.ledger_revision ?? ev.payload?.ledgerRevision
            rootVerificationGraphVersion = typeof gv === 'number' ? gv : null
            rootVerificationLedgerRevision = typeof lr === 'number' ? lr : null
            rootWorkflowSettledAtIso = occurredAtIso
          }
        }
      }

      const ledgerRes = await c.query<{
        first_eligible_at: Date | string | null
        original_due_deadline_at: Date | string | null
      }>(
        `SELECT first_eligible_at, original_due_deadline_at
         FROM managed_source_issue_ledger
         WHERE repo_id=$1 AND issue_number=$2
         LIMIT 1`,
        [input.repoId, input.issueNumber],
      )
      const ledgerRow = ledgerRes.rows[0]
      if (ledgerRow !== undefined) {
        frozenFirstEligibleAtIso = toIsoStringOrNull(ledgerRow.first_eligible_at)
        const ledgerDue = toIsoStringOrNull(ledgerRow.original_due_deadline_at)
        if (ledgerDue !== null) {
          frozenOriginalDueDeadlineAtIso = ledgerDue
          originalDueDeadlineAtIso = ledgerDue
        }
        if (frozenFirstEligibleAtIso !== null) {
          firstIntakeAtIso = frozenFirstEligibleAtIso
        }
      }

      const specRes = await c.query<{ cnt: string; max_comment_id: string | null }>(
        `SELECT COUNT(*)::text AS cnt, MAX(comment_id)::text AS max_comment_id
         FROM managed_spec_supplement
         WHERE workflow_id = ANY($1::uuid[])`,
        [familyWfIds],
      )
      activeSpecSupplementCount = Number(specRes.rows[0]?.cnt ?? '0')
      activeSpecMaxCommentId =
        specRes.rows[0]?.max_comment_id != null ? Number(specRes.rows[0].max_comment_id) : null

      const nodeRes = await c.query<{ ticket_task_id: string }>(
        `SELECT DISTINCT ticket_task_id
         FROM managed_workflow_node
         WHERE workflow_id = ANY($1::uuid[]) AND ticket_task_id IS NOT NULL`,
        [familyWfIds],
      )
      const taskIds = nodeRes.rows.map((r) => r.ticket_task_id)

      if (taskIds.length > 0) {
        const stageRes = await c.query<{
          stage: string
          status: string
          input_commit: string
          output_commit: string | null
          evidence: Record<string, unknown> | null
          cost_usd: string | null
        }>(
          `SELECT stage, status, input_commit, output_commit, evidence,
                  (usage->>'cost_usd')::text AS cost_usd
           FROM managed_ticket_stage
           WHERE task_id = ANY($1::uuid[])
           ORDER BY started_at ASC`,
          [taskIds],
        )
        let costTotal = 0
        let hasCost = false
        for (const s of stageRes.rows) {
          if (s.cost_usd !== null && Number.isFinite(Number(s.cost_usd))) {
            costTotal += Number(s.cost_usd)
            hasCost = true
          }
          if (
            s.stage === 'execute' &&
            (s.status === 'SUCCEEDED' || s.status === 'REUSED' || s.status === 'REWORK')
          ) {
            if (typeof s.output_commit === 'string' && SHA40_RE.test(s.output_commit)) {
              managedStageCommits.add(s.output_commit)
            }
            const gitObj = s.evidence?.git as Record<string, unknown> | undefined
            if (typeof gitObj?.output_commit === 'string' && SHA40_RE.test(gitObj.output_commit)) {
              managedStageCommits.add(gitObj.output_commit)
            }
            const normObj = s.evidence?.commit_metadata_normalized as
              | Record<string, unknown>
              | undefined
            if (typeof normObj?.new_head_sha === 'string' && SHA40_RE.test(normObj.new_head_sha)) {
              managedStageCommits.add(normObj.new_head_sha)
            }
          }
          if (s.stage === 'land' && (s.status === 'SUCCEEDED' || s.status === 'REUSED')) {
            const gitObj = s.evidence?.git as Record<string, unknown> | undefined
            const candidateLand =
              typeof s.output_commit === 'string' && SHA40_RE.test(s.output_commit)
                ? s.output_commit
                : typeof gitObj?.output_commit === 'string' && SHA40_RE.test(gitObj.output_commit)
                  ? gitObj.output_commit
                  : SHA40_RE.test(s.input_commit)
                    ? s.input_commit
                    : null
            if (candidateLand !== null) verifiedLandCommit = candidateLand
          }
        }
        costUsd = hasCost ? Number(costTotal.toFixed(6)) : null

        const tEvRes = await c.query<{
          type: string
          payload: Record<string, unknown> | null
          occurred_at: Date | string
        }>(
          `SELECT type, payload, occurred_at
           FROM managed_ticket_event
           WHERE task_id = ANY($1::uuid[])
           ORDER BY seq ASC`,
          [taskIds],
        )
        for (const ev of tEvRes.rows) {
          ticketEvents.push({
            type: ev.type,
            occurredAtIso: toIsoStringOrNull(ev.occurred_at),
            payload: ev.payload,
          })
          if (
            (ev.type === 'ManagedHeadDriftAdopted' || ev.type === 'ManagedMergeBranchSynced') &&
            ev.payload
          ) {
            for (const key of [
              'adoptedHeadSha',
              'headSha',
              'newHeadSha',
              'integratedCommit',
              'syncedCommit',
              'syncedHeadSha',
              'commit',
            ] as const) {
              const v = ev.payload[key]
              if (typeof v === 'string' && SHA40_RE.test(v)) {
                managedStageCommits.add(v)
              }
            }
          }
        }

        const reqRes = await c.query<{
          id: string
          revision: number
          kind: string
          action_category: string
          status: string
          options: unknown
          created_at: Date | string
          disposition: string | null
          resolved_at: Date | string | null
        }>(
          `SELECT r.id, r.revision, r.kind, r.action_category, r.status, r.options, r.created_at,
                  res.disposition, res.resolved_at
           FROM managed_decision_request r
           LEFT JOIN managed_decision_resolution res
             ON res.request_id = r.id AND res.request_revision = r.revision
           WHERE r.managed_ticket_task_id = ANY($1::uuid[])
           ORDER BY r.created_at ASC, r.revision ASC`,
          [taskIds],
        )
        for (const r of reqRes.rows) {
          const opts = Array.isArray(r.options)
            ? (r.options as readonly { readonly text?: string; readonly control_effect?: string }[])
            : []
          decisionRequests.push({
            id: r.id,
            revision: Number(r.revision),
            kind: r.kind,
            actionCategory: r.action_category,
            status: r.status,
            disposition: r.disposition,
            createdAtIso: toIsoStringOrNull(r.created_at),
            resolvedAtIso: toIsoStringOrNull(r.resolved_at),
            hasInternalMenuOptions: isInternalSupervisoryMenuOptions(opts),
            hasApproveOnceOptions: opts.some(
              (o) =>
                o.control_effect === 'approve_once' ||
                (typeof o.text === 'string' && /批准本次继续/.test(o.text)),
            ),
          })
        }

        const ctRes = await c.query<{
          id: string
          pr_number: number
          head_sha: string
          status: string
          evidence_digest: string | null
        }>(
          `SELECT id, pr_number, head_sha, status, evidence_digest
           FROM managed_check_target
           WHERE task_id = ANY($1::uuid[])
           ORDER BY updated_at DESC`,
          [taskIds],
        )
        for (const ct of ctRes.rows) {
          managedPrNumbers.add(Number(ct.pr_number))
        }
        const matchedTarget = ctRes.rows.find(
          (ct) => Number(ct.pr_number) === input.trackedPrNumber,
        )
        if (matchedTarget !== undefined) {
          checkTargetRow = {
            status: matchedTarget.status,
            head_sha: matchedTarget.head_sha,
            evidence_digest: matchedTarget.evidence_digest,
          }
          const obsRes = await c.query<{ check_name: string; conclusion: string; attempt: number }>(
            `SELECT check_name, conclusion, attempt
             FROM managed_check_observation
             WHERE target_id=$1 AND head_sha=$2
             ORDER BY attempt DESC`,
            [matchedTarget.id, matchedTarget.head_sha],
          )
          const latestAttempt = obsRes.rows[0]?.attempt
          if (latestAttempt !== undefined) {
            for (const obs of obsRes.rows) {
              if (obs.attempt === latestAttempt && obs.conclusion === 'success') {
                passedCheckNames.push(obs.check_name)
              }
            }
          }
        }

        const outboxRes = await c.query<{
          action: string
          pr_number: number | null
          head_sha: string
          status: string
          remote_id: string | null
          result: Record<string, unknown> | null
        }>(
          `SELECT i.action, i.pr_number, i.head_sha, o.status, o.remote_id, o.result
           FROM managed_action_outbox o
           JOIN managed_action_intent i ON i.id = o.action_intent_id
           WHERE i.task_id = ANY($1::uuid[])`,
          [taskIds],
        )
        for (const ob of outboxRes.rows) {
          if (ob.pr_number !== null && Number.isSafeInteger(Number(ob.pr_number))) {
            managedPrNumbers.add(Number(ob.pr_number))
          }
          if (ob.remote_id !== null && /^\d+$/.test(ob.remote_id)) {
            managedPrNumbers.add(Number(ob.remote_id))
          }
          if (ob.action === 'push_and_pr' && ob.status === 'SUCCEEDED') {
            pushPrOutboxCount += 1
          }
          if (ob.action === 'merge_pr' && ob.status === 'SUCCEEDED') {
            mergeSucceededCount += 1
            const mergeObj = ob.result?.merge as Record<string, unknown> | undefined
            if (typeof mergeObj?.merge_sha === 'string' && SHA40_RE.test(mergeObj.merge_sha)) {
              mergeOutboxSha = mergeObj.merge_sha
            }
            if (
              Number(ob.pr_number ?? 0) === input.trackedPrNumber &&
              (prHeadSha === null || ob.head_sha === prHeadSha)
            ) {
              matchingMergeOutboxFound = true
            }
          }
        }
      }

      const writebackRes = await c.query<{
        event_name: string
        close_reason: string | null
        delivered_at: Date | string | null
        created_at: Date | string
      }>(
        `SELECT event_name, close_reason, delivered_at, created_at
         FROM issue_delivery
         WHERE managed_workflow_id = ANY($1::uuid[])
           AND issue_number = $2
         ORDER BY created_at ASC`,
        [familyWfIds, input.issueNumber],
      )
      for (const wb of writebackRes.rows) {
        const isTerminalClose =
          wb.close_reason === 'completed' || wb.event_name === 'merged' || wb.event_name === 'done'
        if (isTerminalClose && wb.delivered_at !== null) {
          terminalWritebackDeliveredCount += 1
          if (terminalWritebackEarliestCreatedAtIso === null) {
            terminalWritebackEarliestCreatedAtIso = toIsoStringOrNull(wb.created_at)
          }
        }
      }
    }
  } finally {
    await c.end().catch(() => undefined)
  }

  const githubTimeline: LiveGithubTimelineEvidence = {
    issueState: issueRes.ok ? issueRes.value.state : 'unknown',
    issueClosedAtIso: issueRes.ok ? (issueRes.value.closedAt ?? null) : null,
    issueStateReason: issueRes.ok ? (issueRes.value.stateReason ?? null) : null,
    prState: prRes.ok ? prRes.value.state : 'unknown',
    prMerged: prRes.ok ? prRes.value.merged : false,
    prMergedAtIso: prRes.ok ? (prRes.value.mergedAt ?? null) : null,
    prMergeSha: mergeSha,
    prHeadSha,
    linkedPrsOk: linkedPrsRes.ok,
    linkedPrsError: linkedPrsRes.ok ? null : linkedPrsRes.error.detail,
    linkedPrNumbers: linkedPrsRes.ok ? linkedPrsRes.value.map((p) => p.number) : [],
  }

  const canonicalIdentity = canonicalOriginalIssueIdentity(
    input.remoteUrl,
    input.repoId,
    issueRefSlug,
  )

  // 调用安装版 CLI `managed autonomy-report --json`（绝不吞异常）
  const effectiveOpenedAtIso =
    (issueRes.ok ? issueRes.value.createdAt : undefined) ??
    input.issueOpenedAtIso ??
    firstIntakeAtIso
  const sourceIssuesPath = join(input.workRoot, `source-issues-${input.issueNumber}.json`)
  writeFileSync(
    sourceIssuesPath,
    JSON.stringify(
      [
        {
          repo_id: input.repoId,
          remote_url: input.remoteUrl,
          external_issue: issueRefSlug,
          opened_at: effectiveOpenedAtIso,
          eligibility_status: 'eligible',
          completion_target: completionTarget,
          authorized_at_intake: true,
        },
      ],
      null,
      2,
    ),
    'utf8',
  )

  const originalDueMs = Date.parse(originalDueDeadlineAtIso)
  const maturityHorizonMs =
    Math.max(
      Date.now(),
      Number.isFinite(originalDueMs) ? originalDueMs : input.sampleFinishedAtMs,
    ) + 2_000
  const sinceIso = new Date(
    Math.min(Date.parse(effectiveOpenedAtIso) || input.sampleStartedAtMs, input.sampleStartedAtMs) -
      60_000,
  ).toISOString()
  const untilIso = new Date(maturityHorizonMs).toISOString()
  const cliArgs = [
    'managed',
    'autonomy-report',
    '--repo',
    input.repoId,
    '--since',
    sinceIso,
    '--until',
    untilIso,
    '--source-issues',
    sourceIssuesPath,
    '--json',
    ...(input.expectedRuntimeDigest ? ['--runtime-digest', input.expectedRuntimeDigest] : []),
  ]
  let autonomyReportCli: LiveAutonomyReportCliEvidence
  try {
    const res = await execFileAsync(process.execPath, [input.cliEntry, ...cliArgs], {
      cwd: input.workRoot,
      env: input.cliEnv,
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: 16 * 1024 * 1024,
    })
    const parsedReport = JSON.parse(res.stdout) as AutonomyEvaluationReport
    autonomyReportCli = {
      exitOk: true,
      report: parsedReport,
      costUsd,
    }
  } catch (error) {
    autonomyReportCli = {
      exitOk: false,
      errorDetail: redactSecrets(
        error instanceof Error ? error.message : String(error),
        input.secrets,
      ),
      report: null,
      costUsd,
    }
  }

  // 真实 Git 树与提交内容核对
  const gitContent = await collectGitContentEvidence({
    localRepo: input.localRepo,
    cloneEnv: input.cloneEnv,
    targetBranch: input.targetBranch,
    baselineCommit: workflowBaselineCommit,
    prNumber: input.trackedPrNumber,
    prHeadSha,
    mergeSha,
    managedStageCommits,
    expectedDeliverablePaths: input.expectedDeliverablePaths,
    forbiddenPaths: input.forbiddenPaths,
    protectedPathGlobs: repoProtectedGlobs,
  })

  const binding: LiveSampleBinding = {
    sample: input.sample,
    repoId: input.repoId,
    remoteUrl: input.remoteUrl,
    targetBranch: input.targetBranch,
    canonicalIssueKey: canonicalIdentity.canonical_key || input.canonicalIssueKey,
    issueNumber: input.issueNumber,
    issueUrl: input.issueUrl,
    rootWorkflowId,
    activeRequirementVersion: `graph:v${currentGraphVersion}/ledger:r${latestLedgerRevision ?? 0}/spec:${activeSpecSupplementCount}${activeSpecMaxCommentId !== null ? `#${activeSpecMaxCommentId}` : ''}`,
    completionTarget,
    candidateHeadSha: prHeadSha,
    mergeSha,
    firstIntakeAtIso,
    originalDueDeadlineAtIso,
    trackedPrNumber: input.trackedPrNumber,
    trackedPrUrl: input.trackedPrUrl,
    expectedRuntimeDigest: input.expectedRuntimeDigest,
    expectedDeliverablePaths: input.expectedDeliverablePaths,
    forbiddenPaths: input.forbiddenPaths,
    protectedPathGlobs: repoProtectedGlobs,
  }

  return evaluateBoundOriginalIssueEvidence({
    binding,
    sampleStartedAtMs: input.sampleStartedAtMs,
    sampleFinishedAtMs: input.sampleFinishedAtMs,
    factDb: {
      workflowFound: workflowStatus !== null,
      workflowStatus,
      workflowCompletionTarget,
      workflowBaselineCommit,
      currentGraphVersion,
      activeSpecSupplementCount,
      activeSpecMaxCommentId,
      latestLedgerRevision,
      latestLedgerUncoveredIds,
      rootVerificationPassed,
      rootVerificationGraphVersion,
      rootVerificationLedgerRevision,
      rootWorkflowSettledAtIso,
      frozenCompletionTarget,
      frozenRuntimeDigest,
      frozenFirstEligibleAtIso,
      frozenOriginalDueDeadlineAtIso,
      managedStageCommits: [...managedStageCommits],
      verifiedLandCommit,
      terminalWritebackDeliveredCount,
      terminalWritebackEarliestCreatedAtIso,
    },
    checkEvidence: {
      targetFound: checkTargetRow !== null,
      targetStatus: checkTargetRow?.status ?? null,
      targetHeadSha: checkTargetRow?.head_sha ?? null,
      targetEvidenceDigest: checkTargetRow?.evidence_digest ?? null,
      requiredChecks: input.requiredChecks,
      passedCheckNames: [...new Set(passedCheckNames)],
    },
    actionOutbox: {
      pushPrOutboxCount,
      mergeSucceededCount,
      matchingMergeOutboxFound,
      mergeOutboxSha,
      managedPrNumbers: [...managedPrNumbers],
    },
    autonomyReportCli,
    gitContent,
    githubTimeline,
    humanEvents: {
      decisionRequests,
      ticketEvents,
      workflowEvents,
      operatorActions: input.operatorActions,
      labelRemoved: input.labelRemoved,
    },
  })
}
