import type {
  ConsoleMeta,
  DecisionOption,
  TicketDetailResponse,
  WorkflowDetailResponse,
} from '../types.js'
import { extractIssueRefNumber, fmtCost, shortId, shortSha } from './format.js'
import type { StageReceipt } from './stageReceipt.js'
import {
  humanizeStatusPrefix,
  humanStatusLabel,
  type StatusTone,
  statusToneOf,
} from './statusText.js'
import type { TeamChatMessage } from './teamChat.js'
import type { TimelineCheck, TimelineFact, TimelineTechnicalField } from './timelineFacts.js'
import { parseWorkflowRequest, workflowDisplayTitle } from './workflowRequest.js'
import { completionTargetLabel, evaluateWorkflowRetry, workflowStageLabel } from './workflowView.js'

export interface StepperNode {
  readonly key: string
  readonly label: string
  readonly status: 'done' | 'active' | 'pending' | 'failed' | 'waiting' | 'cancelled' | 'paused'
}

export interface TimelineRunSummary {
  readonly stageId: string
  readonly stage: string
  readonly attempt: number | null
  readonly count: number
  readonly firstIso: string
  readonly lastIso: string
  readonly kindCounts: Readonly<Record<string, number>>
  readonly readableMessages: readonly TimelineEntry[]
  readonly messages: readonly TimelineEntry[]
}

export interface TimelineEntry {
  readonly id: string
  readonly timeIso: string
  readonly actorName: string
  readonly actorKind: 'dev' | 'verify' | 'review' | 'tianwen' | 'tool' | 'human' | 'system'
  readonly tagLabel: string
  readonly summary: string
  readonly isToolEvent: boolean
  readonly rawType: string
  readonly payload?: Record<string, unknown>
  readonly run?: TimelineRunSummary
  readonly facts?: readonly TimelineFact[]
  readonly checks?: readonly TimelineCheck[]
  readonly findings?: readonly string[]
  readonly files?: readonly string[]
  readonly techFields?: readonly TimelineTechnicalField[]
  readonly techRaw?: Record<string, unknown>
  readonly stageReceipt?: StageReceipt | null
}

export interface TimelineDayGroup {
  readonly key: string
  readonly label: string
  readonly entries: readonly TimelineEntry[]
}

export interface DialogueMessage {
  readonly id: string
  readonly sender: 'human' | 'agent' | 'tianwen'
  readonly senderLabel: string
  readonly timeIso: string
  readonly text: string
  readonly badge?: string
}

export interface RelationPill {
  readonly id: string
  readonly label: string
  readonly targetTaskId: string | null
  readonly kind: 'depends' | 'related'
}

export interface AssociatedPrItem {
  readonly id: string
  readonly title: string
  readonly statusText: string
  readonly url: string | null
  readonly tone: 'pending' | 'checking' | 'ready' | 'failed'
  readonly headSha?: string | null
}

export interface ScopeDecisionGuidance {
  readonly tone: 'info' | 'warning'
  readonly title: string
  readonly detail: string
  readonly commands: readonly string[]
}

export interface RedlineEvidenceModel {
  readonly tier: 'redline' | 'elevated_review' | 'commit_policy' | 'review_limit'
  readonly label: string
  readonly reasons: readonly string[]
  readonly matchedFiles: readonly string[]
  readonly fileCount: number | null
  readonly prNumber: number | null
  readonly headSha: string | null
}

export interface PrCheckRunItem {
  readonly name: string
  readonly required: boolean
  readonly status: 'passed' | 'failed' | 'pending'
  readonly conclusionLabel: string
  readonly sourceLabel: string
  readonly detailsUrl: string | null
  readonly observedAt: string | null
}

export interface PrGovernanceModel {
  readonly prNumber: number | null
  readonly prUrl: string | null
  readonly headBranch: string | null
  readonly baseBranch: string | null
  readonly headSha: string | null
  readonly mergeMethodLabel: string | null
  readonly deleteBranchOnMerge: boolean | null
  readonly checkStatus: 'PENDING' | 'CHECKING' | 'READY' | 'FAILED' | 'NONE'
  readonly checkSummaryLabel: string
  readonly failureKindLabel: string | null
  readonly checks: readonly PrCheckRunItem[]
  readonly outboxActionLabel: string | null
  readonly outboxStatus: string | null
  readonly outboxStatusLabel: string | null
  readonly outboxAlert: string | null
  readonly mergeSyncLabel: string | null
  readonly elevatedReview: {
    readonly profile: string | null
    readonly completedPasses: number
    readonly requiredPasses: number
  } | null
  readonly externalRevisions: readonly {
    readonly round: number
    readonly reviewer: string
    readonly outcomeLabel: string
    readonly summary: string
  }[]
  readonly deliverySteps: readonly StepperNode[]
}

export interface SpecSupplementItem {
  readonly id: string
  readonly authorLogin: string
  readonly sourceLabel: string
  readonly phaseLabel: string
  readonly body: string
  readonly appliedAt: string
}

export interface DecisionGateOutreach {
  readonly status:
    | 'delivered'
    | 'pending'
    | 'undelivered'
    | 'local_only'
    | 'unknown_needs_reconcile'
  readonly label: string
  readonly commentId?: string | null
  readonly attempts?: number
}

export interface DecisionGateImpactView {
  readonly environment?: string | null
  readonly environmentLabel?: string | null
  readonly reversibility?: string | null
  readonly reversibilityLabel?: string | null
  readonly affectedResources: readonly string[]
}

export interface ActiveDecisionGate {
  readonly kind: 'managed_decision' | 'managed_pr_decision' | 'managed_override'
  readonly requestId?: string
  readonly revision?: number
  readonly decisionKey?: string | null
  readonly decisionKind?: string | null
  readonly decisionKindLabel?: string | null
  readonly actionCategory?: string | null
  readonly actionCategoryLabel?: string | null
  readonly impact?: DecisionGateImpactView | null
  readonly isDestructive?: boolean
  readonly impactWarning?: string | null
  readonly promotable?: boolean
  readonly unpromotableReason?: string | null
  readonly outreach?: DecisionGateOutreach | null
  readonly headSha?: string | null
  readonly observedHeadSha?: string | null
  readonly prNumber?: number | null
  readonly question?: string
  readonly suggestedOptionId?: string | null
  readonly options: readonly DecisionOption[]
  readonly tianwenNote?: string | null
  readonly tianwenDetail?: string | null
  readonly scopeGuidance?: ScopeDecisionGuidance | null
  readonly redlineEvidence?: RedlineEvidenceModel | null
  readonly cliCommands: readonly string[]
}

export interface LatestResolutionSummary {
  readonly requestId: string
  readonly revision: number
  readonly conclusionLabel: string
  readonly disposition: string
  readonly chosenOptionText: string | null
  readonly rationale: string | null
  readonly actorLabel: string
  readonly resolvedAt: string
  readonly downstreamStatusText: string
}

export interface NextStepInlineAction {
  readonly kind: 'reconcile_pr' | 'reobserve_checks' | 'retry_workflow' | 'adopt_pr_head'
  readonly label: string
  readonly targetId: string
  readonly checkTargetId?: string
  readonly headSha?: string
}

export interface NextStepModel {
  readonly kind:
    | 'done_no_pr'
    | 'done_with_pr'
    | 'done'
    | 'waiting_human'
    | 'running'
    | 'paused'
    | 'failed'
    | 'cancelled'
    | 'archived'
    | 'none'
  readonly title: string
  readonly detail: string | null
  readonly href: string | null
  readonly linkLabel: string | null
  readonly inlineAction?: NextStepInlineAction | null
}

export interface TicketLivenessView {
  readonly status: string
  readonly liveness_state: 'active' | 'valid_wait' | 'expired_wait' | 'anomalous' | 'terminal'
  readonly owner: string
  readonly owner_label?: string
  readonly waiting_reason: string
  readonly waiting_reason_label?: string
  readonly last_meaningful_progress_at: string | null
  readonly last_heartbeat_at: string | null
  readonly deadline_at: string | null
  readonly next_eligible_action: string
  readonly next_action_label?: string
  readonly next_eligible_at: string | null
  readonly anomaly: string | null
}

export interface InspectorModel {
  readonly headerTitle: string
  readonly bannerTone: StatusTone
  readonly bannerTitle: string
  readonly currentActionText: string
  readonly nextStep: NextStepModel
  readonly liveness?: TicketLivenessView | null
  readonly summaryText: string
  readonly candidateCommit: string | null
  readonly latestToolEvent: string | null
  readonly latestEventId: string | null
  readonly workBranch: string | null
  readonly worktreePath?: string | null
  readonly costSummary: string | null
  readonly prGovernance?: PrGovernanceModel | null
  readonly redlineEvidence?: RedlineEvidenceModel | null
  readonly dialogueTitle: string
  readonly dialogueHint: string
  readonly dialogueMessages: readonly DialogueMessage[]
  readonly gate: ActiveDecisionGate | null
  readonly latestResolutionSummary?: LatestResolutionSummary | null
  readonly canPause: boolean
  readonly canResume: boolean
  readonly canCancel: boolean
  readonly controlMode?: string | null
  readonly logsPayload: unknown
}

export interface WorkspaceDetailModel {
  readonly kind: 'ticket' | 'workflow'
  readonly title: string
  readonly subtitle: string
  readonly statusLabel: string
  readonly statusTone: StatusTone
  readonly phaseLabel: string | null
  readonly attemptLabel: string | null
  readonly reworkLabel: string | null
  readonly modeLabel: string | null
  readonly steps: readonly StepperNode[]
  readonly objectiveText: string
  readonly objectiveMarkdown?: string | null
  readonly issueBodyMarkdown?: string | null
  readonly specSupplements?: readonly SpecSupplementItem[]
  readonly sourceUrl?: string | null
  readonly sourceIssueLabel?: string | null
  readonly timeline: readonly TimelineEntry[]
  readonly chatMessages: readonly TeamChatMessage[]
  readonly inspector: InspectorModel
  readonly relations: readonly RelationPill[]
  readonly prs: readonly AssociatedPrItem[]
  readonly diffPatches: readonly { label: string; patch: string }[]
}

export function groupTimelineByDay(entries: readonly TimelineEntry[]): TimelineDayGroup[] {
  const groups: TimelineDayGroup[] = []
  const map = new Map<string, { key: string; label: string; entries: TimelineEntry[] }>()
  for (const entry of entries) {
    const date = new Date(entry.timeIso)
    const key = Number.isNaN(date.getTime())
      ? 'unknown'
      : `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    let bucket = map.get(key)
    if (!bucket) {
      const label = Number.isNaN(date.getTime())
        ? '日期未知'
        : `${date.getMonth() + 1}月${date.getDate()}日 · ${['周日', '周一', '周二', '周三', '周四', '周五', '周六'][date.getDay()]}`
      bucket = { key, label, entries: [] }
      map.set(key, bucket)
    }
    bucket.entries.push(entry)
  }
  for (const bucket of map.values()) groups.push(bucket)
  return groups
}

function defaultSteps(currentStage?: string, statusTone?: StatusTone): StepperNode[] {
  const stages = [
    { key: 'plan', label: '计划' },
    { key: 'execute', label: '开发' },
    { key: 'verify', label: '验证' },
    { key: 'review', label: '评审' },
    { key: 'land', label: '交付' },
  ]
  const curIdx = stages.findIndex((s) => s.key === currentStage)
  return stages.map((st, idx) => ({
    key: st.key,
    label: st.label,
    status:
      statusTone === 'done'
        ? 'done'
        : idx < curIdx
          ? 'done'
          : idx === curIdx
            ? statusTone === 'cancelled' || statusTone === 'paused' || statusTone === 'failed'
              ? statusTone
              : statusTone === 'waiting'
                ? 'waiting'
                : 'active'
            : 'pending',
  }))
}

export function buildTicketViewModel(
  detail: TicketDetailResponse,
  meta: ConsoleMeta | null = null,
): WorkspaceDetailModel {
  if (detail.view_model) return detail.view_model

  // 测试/离线夹具的轻量兜底投影；生产响应始终直接携带服务端 `view_model`
  const t = detail.ticket
  const openDecision = detail.decisions.find((d) => d.status === 'WAITING_HUMAN')
  const tone = statusToneOf(t.status, {
    decisionStatus: openDecision?.status ?? null,
    completionTarget: t.completion_target,
  })
  const label = humanStatusLabel(t.status, meta, {
    completionTarget: t.completion_target,
    decisionStatus: openDecision?.status ?? null,
  })
  const issueRef = extractIssueRefNumber(detail.node?.external_issue) ?? t.ticket_id
  const latestStage = detail.stages[detail.stages.length - 1]
  const totalCost = detail.stages.reduce((acc, s) => {
    const val = Number((s.usage as Record<string, unknown> | null)?.cost_usd ?? 0)
    return Number.isFinite(val) ? acc + val : acc
  }, 0)
  const cost = totalCost > 0 ? fmtCost(totalCost) : null
  const pr = detail.checkTargets[0]
  return {
    kind: 'ticket',
    title: t.ticket_title || issueRef,
    subtitle: `${issueRef} · 工作项 ${shortId(t.id)}`,
    statusLabel: label,
    statusTone: tone,
    phaseLabel: `当前阶段：${workflowStageLabel(t.current_stage)}`,
    attemptLabel: `尝试 ${t.attempts}/${t.max_attempts} 次`,
    reworkLabel: t.rework_count > 0 ? `返工 ${t.rework_count} 次` : null,
    modeLabel: `目标：${completionTargetLabel(t.completion_target)}`,
    steps: defaultSteps(t.current_stage, tone),
    objectiveText: detail.node?.acceptance?.join('；') || t.ticket_title || '执行托管任务',
    timeline: [],
    chatMessages: [],
    inspector: {
      headerTitle: `${label} · ${workflowStageLabel(t.current_stage)}`,
      bannerTone: tone,
      bannerTitle: label,
      currentActionText: t.last_error
        ? humanizeStatusPrefix(t.last_error)
        : `${workflowStageLabel(t.current_stage)}阶段 · ${label}`,
      nextStep: {
        kind: tone === 'done' ? 'done' : 'none',
        title: label,
        detail: null,
        href: null,
        linkLabel: null,
      },
      summaryText: t.last_error
        ? humanizeStatusPrefix(t.last_error)
        : latestStage?.status
          ? humanStatusLabel(latestStage.status, meta)
          : label,
      candidateCommit: shortSha(latestStage?.output_commit ?? t.baseline_commit),
      latestToolEvent: null,
      latestEventId: null,
      workBranch: pr ? `${pr.head_branch} → ${pr.base_branch}` : null,
      worktreePath: t.worktree_path || null,
      costSummary: cost,
      dialogueTitle: openDecision ? '当前需要你的决定' : '决策与协作记录',
      dialogueHint: openDecision?.question ?? '当前无需人工介入。',
      dialogueMessages: [],
      gate: openDecision
        ? {
            kind: 'managed_decision',
            requestId: openDecision.id,
            revision: openDecision.revision,
            actionCategory: openDecision.action_category,
            question: openDecision.question,
            options: openDecision.options ?? [],
            cliCommands: [
              `keel managed ticket-answer ${openDecision.id} --revision ${openDecision.revision} --option <option_id>`,
            ],
          }
        : null,
      canPause: t.status === 'RUNNING' || t.status === 'READY' || t.status === 'WAITING_HUMAN',
      canResume: t.status === 'PAUSED' && !pr,
      canCancel: tone !== 'done' && t.status !== 'CANCELLED',
      logsPayload: { ticket: t, stages: detail.stages, events: detail.events },
    },
    relations: [],
    prs: pr
      ? [
          {
            id: pr.id,
            title: `PR #${pr.pr_number}`,
            statusText: humanStatusLabel(pr.status, meta),
            url: pr.pr_url,
            tone: pr.status === 'READY' ? 'ready' : pr.status === 'FAILED' ? 'failed' : 'checking',
            headSha: pr.head_sha,
          },
        ]
      : [],
    diffPatches: [],
  }
}

export function buildWorkflowFallbackViewModel(
  detail: WorkflowDetailResponse,
  meta: ConsoleMeta | null = null,
): WorkspaceDetailModel {
  if (detail.view_model) return detail.view_model

  const wf = detail.workflow
  const tone = statusToneOf(wf.status)
  const label = humanStatusLabel(wf.status, meta)
  const parsed = parseWorkflowRequest(wf.request)
  const retry = evaluateWorkflowRetry(wf, detail.nodes)
  return {
    kind: 'workflow',
    title: workflowDisplayTitle(wf.request, `工作流 ${shortId(wf.id)}`),
    subtitle: `${extractIssueRefNumber(wf.external_issue) ?? `WF-${shortId(wf.id)}`}`,
    statusLabel: label,
    statusTone: tone,
    phaseLabel:
      wf.current_graph_version && wf.current_graph_version > 0
        ? `计划 v${wf.current_graph_version}`
        : '规划中',
    attemptLabel: null,
    reworkLabel: null,
    modeLabel: wf.completion_target ? `目标：${completionTargetLabel(wf.completion_target)}` : null,
    steps: defaultSteps('plan', tone),
    objectiveText: parsed.body || parsed.title || '等待生成执行计划',
    objectiveMarkdown: parsed.body ?? null,
    issueBodyMarkdown: parsed.body ?? null,
    timeline: [],
    chatMessages: [],
    inspector: {
      headerTitle: `工作流 · ${label}`,
      bannerTone: tone,
      bannerTitle: label,
      currentActionText: wf.last_error ? humanizeStatusPrefix(wf.last_error) : label,
      nextStep: {
        kind: retry.canRetry ? 'paused' : tone === 'done' ? 'done' : 'none',
        title: retry.canRetry ? '可恢复工作流执行' : label,
        detail: retry.blockReason,
        href: null,
        linkLabel: null,
        ...(retry.canRetry
          ? { inlineAction: { kind: 'retry_workflow', label: '重试工作流', targetId: wf.id } }
          : {}),
      },
      summaryText: wf.last_error ? humanizeStatusPrefix(wf.last_error) : label,
      candidateCommit: null,
      latestToolEvent: null,
      latestEventId: null,
      workBranch: null,
      costSummary: null,
      dialogueTitle: '工作流规划概览',
      dialogueHint: retry.blockReason ?? label,
      dialogueMessages: [],
      gate: null,
      canPause: false,
      canResume: false,
      canCancel: false,
      logsPayload: detail,
    },
    relations: [],
    prs: [],
    diffPatches: [],
  }
}
