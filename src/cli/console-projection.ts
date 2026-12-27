/**
 * 控制台服务端纯视图模型投影：直接从托管强类型事实计算列表工作项（ADR-0013）与详情页视图模型。
 */

import type { ManagedTicketStatus, ManagedWorkflowStatus } from '../contracts/managed.js'
import {
  effectiveOptionControlEffect,
  evaluateRequestPromotionEligibility,
  resolveValidatedRecommendedOption,
} from '../control/managed/decision-applicability.js'
import {
  computeMeaningfulProgressFromRecords,
  evaluateTicketLiveness,
  isManualPauseError,
  runningTicketLiveness,
} from '../control/managed/liveness-policy.js'
import {
  MANAGED_TICKET_STATUSES,
  MANAGED_WORKFLOW_STATUSES,
  projectManagedTicketLifecycle,
  projectManagedWorkflowLifecycle,
} from '../control/managed/state-machine.js'
import {
  alignOwnerQuestion,
  buildCleanOwnerEscalationSpec,
  isInternalSupervisoryMenuOptions,
  projectLegacySupervisoryOwnerOptions,
} from '../control/managed/supervisor-handoff.js'
import {
  actionCategoryLabel,
  decisionKindLabel,
  environmentLabel,
  humanizeErrorText,
  humanizeLivenessAction,
  humanizeLivenessOwner,
  humanizeLivenessReason,
  isRedlineCategory,
  reversibilityLabel,
} from '../shared/human-labels.js'
import { describeLivePrChecksStatus, readLivePrObservation } from '../shared/live-pr-observation.js'
import {
  ownerRecommendedChoiceLabel,
  ownerRecoveryChoiceCopy,
} from '../shared/rescue-causality-labels.js'
import {
  buildTicketChatMessages,
  buildWorkflowChatMessages,
  collapseTimelineProgress,
  completionTargetLabel,
  EVENT_LABELS,
  enrichTimelineDetails,
  evaluateWorkflowRetry,
  extractIssueRefNumber,
  fmtCost,
  humanizeStatusPrefix,
  humanStatusLabel,
  isoText,
  mergeAttemptStarts,
  parseWorkflowRequest,
  receiptFromStage,
  recordOf,
  safeHttpUrl,
  shortId,
  shortSha,
  stageActorLabel,
  stageDisplayName,
  stageRecoveryAction,
  statusToneOf,
  textOf,
  workflowDisplayTitle,
} from './console-projection-timeline.js'
import type {
  ActiveDecisionGate,
  AssociatedPrItem,
  CheckObservationRecord,
  CheckTargetRecord,
  ConsoleMeta,
  DecisionGateImpactView,
  DecisionGateOutreach,
  DecisionOption,
  DecisionRequestRecord,
  DialogueMessage,
  LatestResolutionSummary,
  NextStepModel,
  PrCheckRunItem,
  PrGovernanceModel,
  PrReviewRevisionRecord,
  RedlineEvidenceModel,
  RelationPill,
  ScopeDecisionGuidance,
  SpecSupplementItem,
  StageReceipt,
  StatusTone,
  StepperNode,
  TicketActionRecord,
  TicketDetailInput,
  TicketEventRecord,
  TicketStageRecord,
  TimelineEntry,
  WorkflowDetailInput,
  WorkflowNodeSummary,
  WorkflowRecord,
  WorkItem,
  WorkspaceDetailModel,
} from './console-projection-types.js'

function laterTimestamp(
  current: string | null | undefined,
  candidate: string | null | undefined,
): string | null {
  const cText = isoText(candidate)
  const curText = isoText(current)
  if (!cText) return curText
  if (!curText) return cText
  const currMs = Date.parse(curText)
  const candMs = Date.parse(cText)
  if (!Number.isFinite(currMs)) return cText
  if (!Number.isFinite(candMs)) return curText
  return candMs > currMs ? cText : curText
}

function ticketShortRef(node: WorkflowNodeSummary, fallbackId: string): string {
  const issueRef = extractIssueRefNumber(node.external_issue)
  if (issueRef) return issueRef
  if (node.ticket_id) return node.ticket_id
  if (node.node_key) return node.node_key
  return shortId(fallbackId)
}

function deriveExternalIssueUrl(
  repoRemote: string | null | undefined,
  externalIssue: string | null | undefined,
): { readonly sourceUrl: string | null; readonly sourceIssueLabel: string | null } {
  const trimmed = externalIssue?.trim() ?? ''
  if (!trimmed) return { sourceUrl: null, sourceIssueLabel: null }
  const match = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)#([1-9]\d*)$/.exec(trimmed)
  if (!match) {
    return { sourceUrl: null, sourceIssueLabel: extractIssueRefNumber(trimmed) }
  }
  const owner = match[1]
  const repo = match[2]
  const num = match[3]
  let host = 'github.com'
  const remote = repoRemote?.trim() ?? ''
  if (remote.startsWith('https://') || remote.startsWith('http://')) {
    try {
      host = new URL(remote).host || host
    } catch {
      // 保留默认 host
    }
  } else if (remote.startsWith('ssh://')) {
    try {
      host = new URL(remote).host || host
    } catch {
      // 保留默认 host
    }
  } else {
    const scpMatch = /^[^@]+@([^:]+):/.exec(remote)
    if (scpMatch?.[1]) host = scpMatch[1]
  }
  const scheme = remote.startsWith('http://') ? 'http' : 'https'
  return {
    sourceUrl: `${scheme}://${host}/${owner}/${repo}/issues/${num}`,
    sourceIssueLabel: `#${num}`,
  }
}

function buildGateImpactView(impact: Record<string, unknown> | undefined): DecisionGateImpactView {
  const resourcesRaw = impact?.affected_resources
  const affectedResources = Array.isArray(resourcesRaw)
    ? resourcesRaw.filter((item): item is string => typeof item === 'string')
    : []
  const env = textOf(impact?.environment)
  const rev = textOf(impact?.reversibility)
  return {
    environment: env,
    environmentLabel: env ? environmentLabel(env) : null,
    reversibility: rev,
    reversibilityLabel: rev ? reversibilityLabel(rev) : null,
    affectedResources,
  }
}

function enrichDecisionOptionsForGate(
  options: readonly DecisionOption[],
  mustStop: boolean,
  category: string,
): readonly DecisionOption[] {
  return options.map((opt) => {
    const labelOrText = opt.text ?? opt.label ?? opt.id
    const effect = effectiveOptionControlEffect({
      text: labelOrText,
      ...(opt.control_effect === undefined ? {} : { control_effect: opt.control_effect }),
    })
    return {
      ...opt,
      ...ownerRecoveryChoiceCopy(category, opt.label ?? labelOrText, effect),
      controlEffect: effect,
      promotable: effect === 'business_choice' && !mustStop,
    }
  })
}

function computeGateOutreach(
  data: TicketDetailInput,
  requestId: string,
  externalIssue: string | null | undefined,
): DecisionGateOutreach {
  const writebackMode = data.ticket.issue_writeback ?? 'comment'
  const hasExternalIssue = Boolean(externalIssue?.trim())
  if (writebackMode === 'off' || !hasExternalIssue) {
    return {
      status: 'local_only',
      label: '仅本地待办（外部回写已关闭）',
    }
  }
  const deliveries = data.issueDeliveries ?? []
  const reqRows = deliveries.filter((d) => d.dedupe_key.includes(`waiting_human:${requestId}:`))
  // 严格按当前 requestId 过滤外推记录，避免同工作流兄弟请求的评论回执串台到独立审批上。
  if (reqRows.length === 0) {
    const appliedShared = (data.writebackEvents ?? []).find(
      (ev) =>
        ev.type === 'ManagedWorkflowWritebackApplied' &&
        ev.payload?.suppressed_duplicate_logical_decision === true &&
        ev.payload?.request_id === requestId,
    )
    if (appliedShared) {
      return {
        status: 'delivered',
        label: '已并入同逻辑原单通知',
      }
    }
    return {
      status: 'pending',
      label: '待投递原单通知',
    }
  }
  const delivered = reqRows.find((d) => d.delivered_at !== null && d.comment_id !== null)
  if (delivered) {
    return {
      status: 'delivered',
      label: `已通知原单（评论 #${delivered.comment_id}）`,
      commentId: delivered.comment_id,
      attempts: delivered.attempts,
    }
  }
  const totalAttempts = reqRows.reduce((sum, d) => sum + Math.max(0, d.attempts), 0)
  const hasFailedEvent = (data.writebackEvents ?? []).some(
    (ev) =>
      ev.type === 'ManagedWorkflowWritebackFailed' &&
      ev.payload?.event_name === 'waiting_human' &&
      (ev.payload?.dedupe_key === undefined ||
        String(ev.payload.dedupe_key).includes(`waiting_human:${requestId}:`)),
  )
  if (totalAttempts > 0 || hasFailedEvent) {
    return {
      status: 'unknown_needs_reconcile',
      label: '外部通知回执未知或待重连对账',
      attempts: totalAttempts,
    }
  }
  return {
    status: 'pending',
    label: '待投递原单通知',
    attempts: totalAttempts,
  }
}

function evaluateDecisionGateEligibility(
  decision: DecisionRequestRecord,
  affectedResources: readonly string[],
  mustStop: boolean,
  protectedPaths: readonly string[] | null,
) {
  return evaluateRequestPromotionEligibility({
    kind: (decision.kind || 'clarification') as
      | 'clarification'
      | 'preference'
      | 'design'
      | 'approval'
      | 'recovery'
      | 'budget',
    decisionKey: decision.decision_key ?? '',
    actionCategory: decision.action_category ?? '',
    constraints: (decision.constraints ?? []).filter(
      (item): item is string => typeof item === 'string',
    ),
    affectedResources,
    mustStop,
    protectedPaths,
  })
}

function buildLatestResolutionSummary(
  data: TicketDetailInput,
  ticketStatusLabel: string,
  decisions: readonly DecisionRequestRecord[],
  resByReqRev: ReadonlyMap<string, TicketDetailInput['resolutions'][number]>,
): LatestResolutionSummary | null {
  const solvedReqs = decisions.filter((d) => {
    const res = resByReqRev.get(`${d.id}:${d.revision}`)
    return (
      res !== undefined &&
      (res.disposition === 'human_confirmed' ||
        res.disposition === 'delegated' ||
        res.disposition === 'denied')
    )
  })
  const latestSolvedReq = solvedReqs[solvedReqs.length - 1]
  if (latestSolvedReq !== undefined) {
    const res = resByReqRev.get(`${latestSolvedReq.id}:${latestSolvedReq.revision}`)
    if (res !== undefined) {
      const isHuman = res.disposition === 'human_confirmed' || res.actor?.type === 'human'
      const chosenOption =
        res.answer_option_id !== null
          ? latestSolvedReq.options.find((opt) => opt.id === res.answer_option_id)
          : undefined
      const chosenOptionText = res.answer ?? chosenOption?.text ?? chosenOption?.label ?? null
      const stopped = data.ticket.status === 'CANCELLED' || res.disposition === 'denied'
      const conclusionLabel =
        latestSolvedReq.status === 'SUPERSEDED'
          ? '旧版本决定已由新修订替代'
          : stopped
            ? '已按决定停止执行'
            : res.disposition === 'human_confirmed'
              ? '已采纳本人决定并自动续跑'
              : '已由项目决定自动兑现'
      const downstreamStatusText =
        data.ticket.status === 'DONE' || data.ticket.status === 'MERGED'
          ? '已完成交付'
          : data.ticket.status === 'PR_READY'
            ? data.ticket.completion_target === 'pr_ready'
              ? '已完成交付（PR 检查已通过）'
              : 'PR 检查已通过，待自动合并'
            : data.ticket.status === 'WAITING_GATEWAY'
              ? '正在推送并创建 PR'
              : data.ticket.status === 'CANCELLED'
                ? '已按决定终止任务，未续跑'
                : data.ticket.status === 'FAILED'
                  ? `执行失败（${data.ticket.last_error ? humanizeErrorText(data.ticket.last_error) : '详见日志'}）`
                  : `当前状态：${ticketStatusLabel}`
      return {
        requestId: latestSolvedReq.id,
        revision: latestSolvedReq.revision,
        conclusionLabel,
        disposition: res.disposition,
        chosenOptionText,
        rationale: res.rationale,
        actorLabel: isHuman ? '我' : '系统控制面 / 天问',
        resolvedAt: isoText(res.resolved_at) ?? '',
        downstreamStatusText,
      }
    }
  }
  const latestInactive = decisions
    .filter((d) => d.status === 'CANCELLED' || d.status === 'SUPERSEDED')
    .at(-1)
  if (latestInactive !== undefined && data.ticket.status !== 'WAITING_HUMAN') {
    return {
      requestId: latestInactive.id,
      revision: latestInactive.revision,
      conclusionLabel:
        latestInactive.status === 'SUPERSEDED' ? '已由新版请求替代' : '待决请求已失效或取消',
      disposition: latestInactive.status,
      chosenOptionText: null,
      rationale: null,
      actorLabel: '控制面',
      resolvedAt: isoText(latestInactive.updated_at) ?? '',
      downstreamStatusText: `当前状态：${ticketStatusLabel}`,
    }
  }
  return null
}

/** 按 ADR-0013 把工作流及节点投影为平铺强类型 WorkItem 列表。 */
export function projectWorkItems(
  workflows: readonly WorkflowRecord[],
  nowMs = Date.now(),
): WorkItem[] {
  const out: WorkItem[] = []

  for (const wf of workflows) {
    const wfTitle = wf.request
      ? workflowDisplayTitle(wf.request, `工作流 ${shortId(wf.id)}`)
      : `工作流 ${shortId(wf.id)}`
    const tickets = wf.tickets ?? []
    if (tickets.length === 0) {
      const wfUpdated = isoText(wf.updated_at) ?? isoText(wf.created_at)
      const wfLifecycle = (MANAGED_WORKFLOW_STATUSES as readonly string[]).includes(wf.status)
        ? projectManagedWorkflowLifecycle(wf.status as ManagedWorkflowStatus, wf.last_error)
        : null
      out.push({
        id: wf.id,
        item_type: 'workflow',
        title: wfTitle,
        shortRef: extractIssueRefNumber(wf.external_issue) ?? `WF-${shortId(wf.id)}`,
        status: wf.status,
        repo: wf.repo || '未关联仓库',
        repo_id: wf.repo_id ?? null,
        repo_provider: wf.repo_provider ?? null,
        workflow_id: wf.id,
        workflow_external_issue: wf.external_issue ?? null,
        workflow_title: wfTitle,
        workflow_status: wf.status,
        completion_target: wf.completion_target ?? null,
        external_issue: wf.external_issue ?? null,
        run_count: wf.run_count ?? null,
        updated_at: isoText(wf.activity_at) ?? wfUpdated,
        status_updated_at: isoText(wf.status_updated_at),
        last_status_event: wf.last_status_event ?? null,
        last_status_event_label: EVENT_LABELS[wf.last_status_event ?? ''] ?? null,
        ...(wfLifecycle === null
          ? {}
          : {
              lifecycle_state: wfLifecycle.lifecycle,
              responsible_party: wfLifecycle.responsibleParty,
              next_action_summary: wfLifecycle.nextAction,
            }),
        raw: wf,
      })
      continue
    }

    for (const node of tickets) {
      const effectiveStatus = node.ticket_status ?? node.status ?? wf.status
      const id = node.ticket_task_id ?? `${wf.id}:${node.ticket_id ?? node.node_key ?? 'node'}`
      const wfExtIssue = wf.external_issue ?? node.workflow_external_issue ?? null
      const nodeWfTitle = wf.request
        ? wfTitle
        : node.workflow_request
          ? workflowDisplayTitle(node.workflow_request, `工作流 ${shortId(wf.id)}`)
          : null
      const progressIso = isoText(node.last_progress_at)
      const controlTime = isoText(node.control_last_progress_at) ?? progressIso
      const running =
        effectiveStatus === 'RUNNING' &&
        node.control_has_lease !== undefined &&
        controlTime !== null &&
        !node.control_outbox_preempts &&
        !isManualPauseError(node.ticket_error ?? null)
          ? runningTicketLiveness(
              {
                currentStage: node.current_stage ?? '',
                hasLease: node.control_has_lease,
                leaseUntil: isoText(node.control_lease_until),
                lastHeartbeatAt: isoText(node.control_heartbeat_at),
                localVerificationDeadlineAt: isoText(node.control_local_verification_deadline_at),
                attempts: node.ticket_attempts ?? 0,
                maxAttempts: node.ticket_max_attempts ?? 5,
              },
              controlTime,
              new Date(nowMs).toISOString(),
            )
          : null
      const liveness = running === null ? 'none' : running.anomaly === null ? 'active' : 'stuck'
      const livenessReason =
        running !== null && running.anomaly !== null
          ? humanizeLivenessReason(running.waiting_reason)
          : null
      const manualPause = isManualPauseError(node.ticket_error ?? node.last_error ?? null)
      const hasBoundPr = node.has_bound_pr === true || Boolean(safeHttpUrl(node.pr_url))
      const uncertainOutbox = node.outbox_status === 'UNCERTAIN'
      const waitingHuman =
        node.decision_status === 'WAITING_HUMAN' ||
        (effectiveStatus === 'WAITING_HUMAN' &&
          node.decision_status !== 'PROCESSING' &&
          node.decision_status !== 'OPEN')
      const canReconcilePr =
        Boolean(node.ticket_task_id) &&
        hasBoundPr &&
        (uncertainOutbox ||
          effectiveStatus === 'PAUSED' ||
          (effectiveStatus === 'WAITING_HUMAN' && !node.pending_decision_id))
      const canReobserveChecks =
        Boolean(node.ticket_task_id) &&
        effectiveStatus === 'PR_CHECKS_FAILED' &&
        !waitingHuman &&
        node.check_reobserve_settled !== true &&
        !node.check_reobserve_deadline_at &&
        (node.check_target_id !== undefined
          ? Boolean(node.check_target_id) &&
            Boolean(node.check_head_sha) &&
            (node.check_failure_kind
              ? node.check_failure_kind === 'CHECK_RED' ||
                node.check_failure_kind === 'CHECK_TIMEOUT' ||
                node.check_failure_kind === 'CHECK_NOT_TRIGGERED'
              : !node.check_last_error ||
                node.check_last_error.startsWith('CHECK_TIMEOUT:') ||
                node.check_last_error.startsWith('CHECK_NOT_TRIGGERED:') ||
                node.check_last_error.startsWith('required check 未成功：'))
          : true)
      const canSupervise =
        Boolean(node.ticket_task_id) &&
        (liveness === 'stuck' ||
          uncertainOutbox ||
          effectiveStatus === 'PR_CHECKS_FAILED' ||
          (effectiveStatus === 'PAUSED' && !manualPause))
      const lastEventLabel = node.last_status_event
        ? (EVENT_LABELS[node.last_status_event] ?? null)
        : null
      const redline =
        waitingHuman &&
        (isRedlineCategory(node.decision_category) ||
          (typeof node.ticket_error === 'string' &&
            (node.ticket_error.startsWith('REDLINE_DOWNGRADE') ||
              node.ticket_error.startsWith('ELEVATED_DOWNGRADE') ||
              node.ticket_error.startsWith('COMMIT_POLICY_DOWNGRADE'))))
      const resolvedCompletionTarget = node.ticket_completion_target ?? wf.completion_target ?? null
      const resolvedTicketError = node.ticket_error ?? node.last_error ?? null
      const ticketLifecycle = (MANAGED_TICKET_STATUSES as readonly string[]).includes(
        effectiveStatus,
      )
        ? projectManagedTicketLifecycle({
            status: effectiveStatus as ManagedTicketStatus,
            ...(resolvedCompletionTarget === 'branch_ready' ||
            resolvedCompletionTarget === 'pr_ready' ||
            resolvedCompletionTarget === 'merged'
              ? { completionTarget: resolvedCompletionTarget }
              : {}),
            lastError: resolvedTicketError,
          })
        : (MANAGED_WORKFLOW_STATUSES as readonly string[]).includes(effectiveStatus)
          ? projectManagedWorkflowLifecycle(
              effectiveStatus as ManagedWorkflowStatus,
              resolvedTicketError,
            )
          : null
      out.push({
        id,
        item_type: 'ticket',
        title: node.ticket_title
          ? workflowDisplayTitle(node.ticket_title, node.ticket_title)
          : node.ticket_id || node.node_key || '未命名 Ticket',
        shortRef: ticketShortRef(node, id),
        status: effectiveStatus,
        repo: wf.repo || '未关联仓库',
        repo_id: wf.repo_id ?? null,
        repo_provider: wf.repo_provider ?? null,
        workflow_id: wf.id,
        workflow_external_issue: wfExtIssue,
        workflow_title: nodeWfTitle,
        workflow_status: wf.status ?? node.workflow_status ?? null,
        ticket_task_id: node.ticket_task_id ?? null,
        node_key: node.node_key ?? null,
        node_status: node.status ?? null,
        ...(node.depends_on ? { depends_on: node.depends_on } : {}),
        completion_target: resolvedCompletionTarget,
        ticket_id: node.ticket_id ?? null,
        external_issue: node.external_issue ?? null,
        current_stage: node.current_stage ?? node.latest_stage ?? null,
        decision_status: node.decision_status ?? null,
        decision_question: node.decision_question ?? null,
        decision_category: node.decision_category ?? null,
        is_redline: redline,
        pr_number: typeof node.pr_number === 'number' ? node.pr_number : null,
        pr_url: safeHttpUrl(node.pr_url),
        check_target_id: node.check_target_id ?? null,
        check_head_sha: node.check_head_sha ?? null,
        check_status: node.check_status ?? null,
        outbox_status: node.outbox_status ?? null,
        outbox_action: node.outbox_action ?? null,
        liveness_tone: liveness,
        liveness_reason: livenessReason,
        is_manual_pause: manualPause,
        can_reconcile_pr: canReconcilePr,
        can_reobserve_checks: canReobserveChecks,
        can_supervise: canSupervise,
        model_call_summary:
          effectiveStatus === 'RUNNING' ? modelCallSummary(node.control_model_event, nowMs) : null,
        ticket_error: resolvedTicketError,
        run_count: node.run_count ?? null,
        updated_at:
          laterTimestamp(isoText(node.activity_at) ?? isoText(node.updated_at), wf.updated_at) ??
          isoText(wf.created_at),
        status_updated_at: isoText(node.status_updated_at),
        reported_tokens: node.reported_tokens ?? null,
        token_usage_partial: node.token_usage_partial === true,
        last_status_event: node.last_status_event ?? null,
        last_status_event_label: lastEventLabel,
        last_progress_at: progressIso,
        ...(ticketLifecycle === null
          ? {}
          : {
              lifecycle_state: ticketLifecycle.lifecycle,
              responsible_party: ticketLifecycle.responsibleParty,
              next_action_summary: ticketLifecycle.nextAction,
            }),
        raw: node,
      })
    }
  }

  out.sort((a, b) => {
    const aMs = a.status_updated_at ? Date.parse(a.status_updated_at) : 0
    const bMs = b.status_updated_at ? Date.parse(b.status_updated_at) : 0
    return (
      (Number.isFinite(bMs) ? bMs : 0) - (Number.isFinite(aMs) ? aMs : 0) ||
      (a.workflow_id ?? a.id).localeCompare(b.workflow_id ?? b.id) ||
      a.id.localeCompare(b.id)
    )
  })
  return out
}

const DISPOSITION_LABELS: Readonly<Record<string, string>> = {
  human_confirmed: '人工确认',
  delegated: '天问代决',
  owner_required: '升级人工',
  denied: '已拒绝',
}

const DECISION_KIND_LABELS: Readonly<Record<string, string>> = {
  clarification: '需求澄清',
  design: '设计方案',
  budget: '预算确认',
  blocker: '阻塞裁决',
  preference: '方案偏好',
  must_stop: '安全门禁',
  recovery: '异常恢复',
  approval: '风险审批',
}

const PR_DOWNGRADE_HANDOFF_KEYS = {
  'merge_pr.redline': 'redline_downgrade',
  'merge_pr.elevated_review': 'elevated_review_downgrade',
  'merge_pr.commit_policy': 'commit_policy_downgrade',
  'merge_pr.review_rework_limit': 'pr_review_limit_downgrade',
} as const

const SCOPE_EXPANSION_CATEGORY_RE = /(?:^|[._:/-])scope[._:/-]?expan/i
const SCOPE_EXPANSION_OPTION_RE =
  /(?:扩展|扩大|放宽|追加|新增|扩圈)[^\n]{0,32}(?:scope_paths|scope|受管范围|工作流范围|节点范围|路径范围|目录范围|白名单)|扩圈|(?:expand|widen|extend)[^\n]{0,32}scope/i
const NON_EXPAND_OPTION_PREFIX_RE =
  /^(?:不|拒绝|停止|取消|放弃|保持当前|仅在当前|deny|refuse|stop|cancel)/i

function managedEventSummary(
  type: string,
  stage: string | null | undefined,
  meta: ConsoleMeta | null | undefined,
  message?: string | null,
): string {
  if (message && message !== type && !/^(Managed|SideEffect|Workflow)[A-Za-z]/.test(message)) {
    return humanizeStatusPrefix(message)
  }
  const label = meta?.managedEventLabels?.[type] ?? EVENT_LABELS[type]
  if (label && label !== type && !/^(Managed|SideEffect|Workflow)[A-Za-z]/.test(label)) {
    return label
  }
  const stageName = stageDisplayName(stage ?? 'execute')
  const map: Record<string, string> = {
    ManagedTicketBound: '执行环境已就绪',
    ManagedTicketStageStarted: `${stageName}阶段开始`,
    ManagedTicketStageFailed: `${stageName}阶段失败`,
    ManagedTicketCompleted: '任务已完成',
    ManagedTicketTimeoutRecovery: '超时后恢复执行',
    ManagedTicketPaused: '已暂停执行',
    ManagedTicketResumed: '已恢复执行',
    ManagedTicketCancelled: '已取消执行',
    ManagedTicketDecisionRequested: '已发起人工决策',
    ManagedTicketDecisionAnswered: '人工决策已答复',
    ManagedTicketDecisionOverridden: '人工覆盖已登记',
    ManagedTicketDecisionDelegated: '决策已委托天问',
    ManagedCheckAutoReobserved: 'CI 自动重新观测',
    ManagedHeadDriftAdopted: '分支头变更已重验采纳',
    ManagedPrHeadAdopted: '已人工采纳远端 PR 最新提交',
    ManagedWaitingHumanPrHeadObserved: '观测到远端 PR 新提交',
    ManagedTicketExternalMergeSettled: '远端 PR 已合并自动收口',
    ManagedHeadDriftRejected: '分支头变更升级人工确认',
    ManagedSupervisorStarted: '天问主动监督诊断开始',
    ManagedSupervisorDeterministicRecovery: '确定性自愈恢复',
    ManagedSupervisorDependencySyncFailed: '依赖唤醒基线同步失败',
    ManagedSupervisorDiagnosed: '天问监督根因诊断',
    ManagedSupervisorStrategySelected: '自适应救援策略选择',
    ManagedSupervisorActionExecuted: '受控监督救援已执行',
    ManagedSupervisorOutcomeTracked: '监督救援成效跟踪',
    ManagedSupervisorReplanCompleted: '受控重规划子工作流交付完成',
    ManagedSupervisorReplanFailed: '受控重规划子工作流失败退出',
    ManagedWorkflowReplanSpawned: '已生成受控重规划拆分子工作流',
    ManagedSupervisorProposalRejected: '监督提案被拒绝并升级',
    ManagedSupervisorBudgetExhausted: '监督救援预算已耗尽',
    ManagedSupervisorSystemicIssueLinked: '已关联系统性修复 Issue',
    ManagedSupervisorSystemicIssueReconciled: '系统性修复关闭已对账恢复',
    ManagedSupervisorSystemicInvestigating: '系统故障归属调查中',
    ManagedSupervisorSystemicRouteRejected: '系统修复跨仓路由未授权',
    ManagedSupervisorSystemicDeploymentPending: '等待修复版本部署验证',
    ManagedSupervisorSystemicUpgradeAttempted: '尝试执行预授权运行时升级',
    ManagedSupervisorSystemicRecoveryBlocked: '系统故障恢复证据未通过',
    ManagedSupervisorSystemicRescheduled: '系统故障重排下一轮核验',
    ManagedSupervisorSystemicIsolated: '系统故障超限已隔离等待',
    SideEffectApplied: '远端操作已完成',
  }
  if (type.startsWith('ManagedSupervisor')) return '天问自治监督'
  if (type.startsWith('ManagedChecks') || type.startsWith('ManagedCheck')) return 'CI 检查进展'
  if (type.startsWith('ManagedAction')) return '远端操作进展'
  return map[type] ?? '状态已更新'
}

function summarizeStageResult(result: Record<string, unknown> | null): string | null {
  if (!result) return null
  if (typeof result.summary === 'string' && result.summary.trim()) return result.summary.trim()
  if (typeof result.reason === 'string' && result.reason.trim()) return result.reason.trim()
  for (const key of ['verify', 'review', 'execute'] as const) {
    const sub = result[key] as Record<string, unknown> | undefined
    if (sub && typeof sub.summary === 'string' && sub.summary.trim()) return sub.summary.trim()
  }
  return null
}

function summarizeStagesCost(stages: readonly TicketStageRecord[]): string | null {
  let totalCost = 0
  let hasCost = false
  let hasUnobservableCost = false
  let totalTokens = 0
  let hasTokens = false
  for (const st of stages) {
    const usage = st.usage
    if (!usage) continue
    const rawCostValue = usage.cost_usd
    const rawCost =
      rawCostValue === null || rawCostValue === undefined || rawCostValue === ''
        ? Number.NaN
        : Number(rawCostValue)
    if (Number.isFinite(rawCost) && rawCost >= 0 && usage.cost_basis !== 'unavailable') {
      totalCost += rawCost
      if (rawCost > 0) hasCost = true
    } else if (
      usage.cost_basis === 'unavailable' ||
      rawCostValue === null ||
      st.status === 'SUCCEEDED'
    ) {
      hasUnobservableCost = true
    }
    const tokensIn = Number(usage.tokens_in)
    const tokensOut = Number(usage.tokens_out)
    const sum =
      (Number.isFinite(tokensIn) && tokensIn > 0 ? tokensIn : 0) +
      (Number.isFinite(tokensOut) && tokensOut > 0 ? tokensOut : 0)
    if (sum > 0) {
      totalTokens += sum
      hasTokens = true
    }
  }
  const parts: string[] = []
  if (hasCost) {
    parts.push(fmtCost(totalCost))
  } else if (hasUnobservableCost) {
    parts.push('成本未知')
  }
  if (hasTokens) {
    parts.push(
      totalTokens >= 10000
        ? `${(totalTokens / 10000).toFixed(1)} 万 tokens`
        : `${totalTokens.toLocaleString('zh-CN')} tokens`,
    )
  }
  return parts.length > 0 ? parts.join(' · ') : null
}

function latestCheckTarget(targets: readonly CheckTargetRecord[]): CheckTargetRecord | null {
  let best: CheckTargetRecord | null = null
  for (const candidate of targets) {
    if (!best) {
      best = candidate
      continue
    }
    const bestMs = Date.parse(isoText(best.updated_at) ?? '')
    const candMs = Date.parse(isoText(candidate.updated_at) ?? '')
    if (Number.isFinite(candMs) && (!Number.isFinite(bestMs) || candMs > bestMs)) {
      best = candidate
    }
  }
  return best
}

function resolvePrDecisionBinding(
  targets: readonly CheckTargetRecord[],
  handoff: TicketDetailInput['ticket']['handoff'],
  decision: DecisionRequestRecord,
): Pick<CheckTargetRecord, 'head_sha' | 'pr_number'> | null {
  const isFullSha = (sha: unknown): sha is string =>
    typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha)

  let bound: CheckTargetRecord | null = null
  for (const target of targets) {
    const tMs = Date.parse(isoText(target.created_at) ?? '')
    const bMs = bound ? Date.parse(isoText(bound.created_at) ?? '') : 0
    if (
      !bound ||
      (target.status === 'READY' && bound.status !== 'READY') ||
      ((target.status === 'READY') === (bound.status === 'READY') && tMs > bMs)
    ) {
      bound = target
    }
  }
  if (bound) return isFullSha(bound.head_sha) ? bound : null
  if (!handoff) return null

  for (const key of Object.values(PR_DOWNGRADE_HANDOFF_KEYS)) {
    const entry = handoff[key]
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const { head_sha, pr_number, decision_request_id } = entry as Record<string, unknown>
    if (!isFullSha(head_sha) || typeof pr_number !== 'number') continue
    if (decision_request_id === decision.id) return { head_sha, pr_number }
  }
  return null
}

function extractRedlineEvidence(
  handoff: TicketDetailInput['ticket']['handoff'],
  activeDecision: DecisionRequestRecord | null,
  events: readonly TicketEventRecord[],
): RedlineEvidenceModel | null {
  const candidates: readonly {
    readonly key: string
    readonly category: string
    readonly tier: RedlineEvidenceModel['tier']
    readonly label: string
  }[] = [
    {
      key: 'redline_downgrade',
      category: 'merge_pr.redline',
      tier: 'redline',
      label: '自动合并红线（受保护路径或改动规模超限）',
    },
    {
      key: 'elevated_review_downgrade',
      category: 'merge_pr.elevated_review',
      tier: 'elevated_review',
      label: '高危路径独立加审门禁',
    },
    {
      key: 'commit_policy_downgrade',
      category: 'merge_pr.commit_policy',
      tier: 'commit_policy',
      label: '合并提交规范门禁',
    },
    {
      key: 'pr_review_limit_downgrade',
      category: 'merge_pr.review_rework_limit',
      tier: 'review_limit',
      label: '外部 PR 评审返工达上限',
    },
  ]

  if (handoff) {
    const ordered = activeDecision?.action_category
      ? [
          ...candidates.filter((c) => c.category === activeDecision.action_category),
          ...candidates.filter((c) => c.category !== activeDecision.action_category),
        ]
      : candidates
    for (const item of ordered) {
      const entry = recordOf(handoff[item.key])
      if (!entry) continue
      const rawReasons = Array.isArray(entry.reasons)
        ? entry.reasons.filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
        : typeof entry.reason === 'string' && entry.reason.trim()
          ? [entry.reason.trim()]
          : []
      const matchedFiles = Array.isArray(entry.matched_files)
        ? entry.matched_files.filter(
            (f): f is string => typeof f === 'string' && f.trim().length > 0,
          )
        : []
      if (rawReasons.length === 0 && matchedFiles.length === 0 && entry.triggered !== true) {
        continue
      }
      return {
        tier: item.tier,
        label: item.label,
        reasons: rawReasons,
        matchedFiles,
        fileCount: typeof entry.file_count === 'number' ? entry.file_count : null,
        prNumber: typeof entry.pr_number === 'number' ? entry.pr_number : null,
        headSha: textOf(entry.head_sha),
      }
    }
  }

  const latestEv = [...events]
    .reverse()
    .find(
      (ev) =>
        ev.type === 'ManagedMergeRedlineDowngraded' ||
        ev.type === 'ManagedMergeElevatedReviewDowngraded',
    )
  if (latestEv) {
    const p = latestEv.payload ?? {}
    const reasons = Array.isArray(p.reasons)
      ? p.reasons.filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
      : []
    const matchedFiles = Array.isArray(p.matchedFiles)
      ? p.matchedFiles.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
      : []
    const isElevated = latestEv.type === 'ManagedMergeElevatedReviewDowngraded'
    return {
      tier: isElevated ? 'elevated_review' : 'redline',
      label: isElevated ? '高危路径独立加审门禁' : '自动合并红线（受保护路径或改动规模超限）',
      reasons,
      matchedFiles,
      fileCount: typeof p.fileCount === 'number' ? p.fileCount : null,
      prNumber: typeof p.prNumber === 'number' ? p.prNumber : null,
      headSha: textOf(p.headSha),
    }
  }

  return null
}

const CHECK_PASS_CONCLUSIONS = new Set(['success', 'neutral', 'skipped', 'passed'])
const CHECK_PENDING_CONCLUSIONS = new Set([
  'pending',
  'queued',
  'in_progress',
  'waiting',
  'requested',
  'expected',
])

function humanCheckConclusion(conclusion: string): {
  readonly status: PrCheckRunItem['status']
  readonly label: string
} {
  const norm = conclusion.trim().toLowerCase()
  if (CHECK_PASS_CONCLUSIONS.has(norm)) {
    return { status: 'passed', label: norm === 'skipped' ? '已跳过' : '已通过' }
  }
  if (!norm || CHECK_PENDING_CONCLUSIONS.has(norm)) {
    return { status: 'pending', label: norm === 'in_progress' ? '运行中' : '排队/运行中' }
  }
  if (norm === 'timed_out' || norm === 'timeout') return { status: 'failed', label: '执行超时' }
  if (norm === 'cancelled' || norm === 'canceled') return { status: 'failed', label: '已取消' }
  if (norm === 'action_required') return { status: 'failed', label: '需人工授权' }
  if (norm === 'missing' || norm === 'not_triggered') return { status: 'pending', label: '未触发' }
  return { status: 'failed', label: '未通过' }
}

function mergeMethodDisplay(method: string | null | undefined): string | null {
  if (!method) return null
  if (method === 'squash') return 'Squash 压缩合并'
  if (method === 'rebase') return 'Rebase 线性合并'
  if (method === 'merge') return 'Merge 合并提交'
  return method
}

function outboxStatusDisplay(status: string | null | undefined): {
  readonly label: string | null
  readonly alert: string | null
} {
  if (!status) return { label: null, alert: null }
  switch (status) {
    case 'SUCCEEDED':
      return { label: '远端同步已完成', alert: null }
    case 'PENDING':
      return { label: '排队等待同步到远端', alert: null }
    case 'LEASED':
    case 'EXECUTING':
      return { label: '正在同步到 GitHub / GitLab', alert: null }
    case 'UNCERTAIN':
      return {
        label: '远端状态待核对',
        alert:
          '同步远端仓库时发生超时或中断，操作可能已生效。请先点击「核对远端 PR 状态」确认，切勿重复操作。',
      }
    case 'BLOCKED':
      return { label: '已被安全策略拦截', alert: null }
    case 'FAILED':
      return { label: '远端同步失败', alert: null }
    default:
      return { label: status, alert: null }
  }
}

function buildPrGovernanceModel(
  data: TicketDetailInput,
  latestCt: CheckTargetRecord | null,
  effectiveTarget: string,
  isCompleted: boolean,
  redlineEvidence: RedlineEvidenceModel | null,
): PrGovernanceModel | null {
  const { ticket, stages, actions } = data
  const observations: readonly CheckObservationRecord[] = data.checkObservations ?? []
  const revisions: readonly PrReviewRevisionRecord[] = data.prReviewRevisions ?? []
  const latestAction: TicketActionRecord | null = actions[0] ?? null

  const hasPrSignal =
    latestCt !== null ||
    latestAction !== null ||
    ticket.status === 'WAITING_GATEWAY' ||
    ticket.status === 'PR_OPENED' ||
    ticket.status === 'CHECKING' ||
    ticket.status === 'PR_READY' ||
    ticket.status === 'PR_CHECKS_FAILED' ||
    ticket.status === 'MERGING' ||
    ticket.status === 'MERGED'
  if (!hasPrSignal) return null

  const prNumber =
    latestCt?.pr_number ??
    latestAction?.pr_number ??
    (latestAction?.remote_id && /^\d+$/.test(latestAction.remote_id)
      ? Number(latestAction.remote_id)
      : null) ??
    redlineEvidence?.prNumber ??
    null
  const prUrl = safeHttpUrl(latestCt?.pr_url ?? latestAction?.pr_url ?? null)
  const headBranch =
    latestCt?.head_branch ?? latestAction?.head_branch ?? textOf(ticket.handoff?.branch) ?? null
  const baseBranch =
    latestCt?.base_branch ?? latestAction?.base_branch ?? ticket.default_branch ?? null
  const headSha = latestCt?.head_sha ?? latestAction?.head_sha ?? redlineEvidence?.headSha ?? null

  const requiredNames: string[] = Array.isArray(latestCt?.required_checks)
    ? latestCt.required_checks.filter((c): c is string => typeof c === 'string' && c.trim() !== '')
    : []
  const requiredSet = new Set(requiredNames)

  // 取当前 check target 最新一次观测轮次的结果
  const targetObs = latestCt ? observations.filter((o) => o.target_id === latestCt.id) : []
  const maxAttempt = targetObs.reduce((max, o) => Math.max(max, o.attempt), 0)
  const latestAttemptObs =
    maxAttempt > 0 ? targetObs.filter((o) => o.attempt === maxAttempt) : targetObs
  const obsByName = new Map<string, CheckObservationRecord>()
  for (const obs of latestAttemptObs) {
    if (!obsByName.has(obs.check_name)) {
      obsByName.set(obs.check_name, obs)
    }
  }

  const handoffCheckGate = recordOf(ticket.handoff?.check_gate)
  const failedFromHandoff = new Set<string>(
    Array.isArray(handoffCheckGate?.failed_checks)
      ? handoffCheckGate.failed_checks.filter((c): c is string => typeof c === 'string')
      : [],
  )

  const checkItems: PrCheckRunItem[] = []
  const seenNames = new Set<string>()
  for (const name of requiredNames) {
    seenNames.add(name)
    const obs = obsByName.get(name)
    if (obs) {
      const mapped = humanCheckConclusion(obs.conclusion)
      checkItems.push({
        name,
        required: true,
        status: mapped.status,
        conclusionLabel: mapped.label,
        sourceLabel:
          obs.source === 'check_run'
            ? 'GitHub Actions'
            : obs.source === 'commit_status'
              ? '状态检查'
              : '门禁必需',
        detailsUrl: safeHttpUrl(obs.details_url),
        observedAt: isoText(obs.observed_at),
      })
    } else {
      const status: PrCheckRunItem['status'] =
        latestCt?.status === 'READY'
          ? 'passed'
          : failedFromHandoff.has(name) || latestCt?.status === 'FAILED'
            ? 'failed'
            : 'pending'
      checkItems.push({
        name,
        required: true,
        status,
        conclusionLabel:
          status === 'passed'
            ? '已通过'
            : status === 'failed'
              ? latestCt?.failure_kind === 'CHECK_NOT_TRIGGERED'
                ? '未触发'
                : '未通过'
              : '等待汇报',
        sourceLabel: '必检门禁',
        detailsUrl: null,
        observedAt: isoText(latestCt?.last_observed_at),
      })
    }
  }
  for (const obs of latestAttemptObs) {
    if (seenNames.has(obs.check_name)) continue
    seenNames.add(obs.check_name)
    const mapped = humanCheckConclusion(obs.conclusion)
    checkItems.push({
      name: obs.check_name,
      required: requiredSet.has(obs.check_name),
      status: mapped.status,
      conclusionLabel: mapped.label,
      sourceLabel: obs.source === 'check_run' ? 'GitHub Actions' : '状态检查',
      detailsUrl: safeHttpUrl(obs.details_url),
      observedAt: isoText(obs.observed_at),
    })
  }

  const checkStatus: PrGovernanceModel['checkStatus'] = latestCt?.status ?? 'NONE'
  const passedCount = checkItems.filter((c) => c.status === 'passed').length
  const failedCount = checkItems.filter((c) => c.status === 'failed').length
  const checkSummaryLabel =
    checkItems.length > 0
      ? failedCount > 0
        ? `${passedCount}/${checkItems.length} 项通过 · ${failedCount} 项异常`
        : `${passedCount}/${checkItems.length} 项必检通过`
      : checkStatus === 'READY'
        ? '远端必检已通过'
        : checkStatus === 'FAILED'
          ? '远端必检未通过'
          : checkStatus === 'CHECKING'
            ? '正在轮询远端 CI'
            : ticket.status === 'MERGED'
              ? '已随 PR 合并完成'
              : '等待远端 CI 结果'

  const failureKindLabel = latestCt?.failure_kind
    ? humanizeStatusPrefix(latestCt.failure_kind)
    : latestCt?.last_error
      ? humanizeStatusPrefix(latestCt.last_error)
      : null

  const outboxDisp = outboxStatusDisplay(latestAction?.outbox_status)
  const outboxActionLabel = latestAction
    ? latestAction.action === 'merge_pr'
      ? '合并 PR'
      : latestAction.action === 'push_and_pr'
        ? '推送并创建 PR'
        : latestAction.action
    : null

  const mergeSync = recordOf(ticket.handoff?.merge_sync)
  const mergeSyncConflict = recordOf(ticket.handoff?.merge_sync_conflict)
  const mergeSyncLabel = mergeSyncConflict
    ? '主干同步检测到冲突（已打回开发解冲突）'
    : mergeSync && textOf(mergeSync.base_sha)
      ? `已同步基线 ${shortSha(textOf(mergeSync.base_sha))}`
      : null

  let elevatedReview: PrGovernanceModel['elevatedReview'] = null
  for (const rs of [...stages].reverse()) {
    const gate = recordOf(rs.evidence?.elevated_review_gate)
    if (gate && typeof gate.required_passes === 'number') {
      elevatedReview = {
        profile: textOf(gate.profile) ?? ticket.elevated_review_profile ?? null,
        completedPasses: typeof gate.completed_passes === 'number' ? gate.completed_passes : 0,
        requiredPasses: gate.required_passes,
      }
      break
    }
  }
  if (!elevatedReview && ticket.elevated_review === 'on') {
    elevatedReview = {
      profile: ticket.elevated_review_profile ?? null,
      completedPasses: 0,
      requiredPasses: ticket.elevated_review_passes ?? 1,
    }
  }

  const externalRevisions = revisions.slice(0, 5).map((rev) => ({
    round: rev.revision_round,
    reviewer: rev.reviewer,
    outcomeLabel:
      rev.outcome === 'pushed'
        ? `已推送修复 ${shortSha(rev.pushed_sha)}`
        : rev.outcome === 'limit_reached'
          ? '达返工上限'
          : '正在修订',
    summary:
      rev.sanitized_body.length > 100
        ? `${rev.sanitized_body.slice(0, 97)}…`
        : rev.sanitized_body || '外部评审要求修改',
  }))

  // 交付后四步子流水线：PR 创建 → CI 必检 → 门禁拍板 → 合并入库
  const prCreated = Boolean(
    prNumber || prUrl || checkStatus !== 'NONE' || ticket.status === 'MERGED',
  )
  const ciDone = checkStatus === 'READY' || ticket.status === 'MERGED' || isCompleted
  const ciFailed = checkStatus === 'FAILED' || ticket.status === 'PR_CHECKS_FAILED'
  const waitingGate =
    ticket.status === 'WAITING_HUMAN' &&
    (redlineEvidence !== null || Boolean(prCreated && checkStatus === 'READY'))
  const mergedDone = ticket.status === 'MERGED'
  const deliverySteps: StepperNode[] = [
    {
      key: 'pr_open',
      label: prNumber ? `PR #${prNumber}` : '创建 PR',
      status: prCreated
        ? 'done'
        : ticket.status === 'WAITING_GATEWAY'
          ? 'active'
          : ticket.status === 'FAILED'
            ? 'failed'
            : 'pending',
    },
    {
      key: 'ci_checks',
      label: 'CI 必检',
      status: ciDone
        ? 'done'
        : ciFailed
          ? 'failed'
          : prCreated && (checkStatus === 'CHECKING' || checkStatus === 'PENDING')
            ? 'active'
            : 'pending',
    },
    ...(effectiveTarget === 'merged'
      ? ([
          {
            key: 'merge_gate',
            label: redlineEvidence ? '红线拍板' : '合并门禁',
            status:
              mergedDone || ticket.status === 'MERGING'
                ? 'done'
                : waitingGate
                  ? 'waiting'
                  : ciDone
                    ? 'active'
                    : 'pending',
          },
          {
            key: 'merged',
            label: '自动合并',
            status: mergedDone
              ? 'done'
              : ticket.status === 'MERGING'
                ? 'active'
                : latestAction?.action === 'merge_pr' && latestAction.outbox_status === 'FAILED'
                  ? 'failed'
                  : 'pending',
          },
        ] as StepperNode[])
      : []),
  ]

  return {
    prNumber,
    prUrl,
    headBranch,
    baseBranch,
    headSha,
    mergeMethodLabel: mergeMethodDisplay(latestAction?.merge_method ?? ticket.merge_method ?? null),
    deleteBranchOnMerge: latestAction?.delete_branch ?? ticket.delete_branch_on_merge ?? null,
    checkStatus,
    checkSummaryLabel,
    failureKindLabel,
    checks: checkItems,
    outboxActionLabel,
    outboxStatus: latestAction?.outbox_status ?? null,
    outboxStatusLabel: outboxDisp.label,
    outboxAlert: outboxDisp.alert,
    mergeSyncLabel,
    elevatedReview,
    externalRevisions,
    deliverySteps,
  }
}

function isScopeExpansionOptionLabel(text: string): boolean {
  const normalized = text.trim()
  if (NON_EXPAND_OPTION_PREFIX_RE.test(normalized)) return false
  return SCOPE_EXPANSION_OPTION_RE.test(normalized)
}

function scopeAllowsPath(scope: string, path: string): boolean {
  return scope === '*' || path === scope || path.startsWith(`${scope}/`)
}

function extractRelativeResources(resources: unknown, worktreePath: string): readonly string[] {
  if (!Array.isArray(resources)) return []
  const normalizedWorktree = worktreePath.trim().replace(/\/+$/, '')
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of resources) {
    if (typeof raw !== 'string') continue
    let value = raw.trim()
    if (!value) continue
    if (normalizedWorktree) {
      if (value === normalizedWorktree) continue
      if (value.startsWith(`${normalizedWorktree}/`)) {
        value = value.slice(normalizedWorktree.length + 1)
      }
    }
    value = value.replace(/^\.\//, '').replace(/\/+$/, '')
    if (!value || value === '*' || value.startsWith('/')) continue
    if (!seen.has(value)) {
      seen.add(value)
      out.push(value)
    }
  }
  return out
}

function extractTianwenPresentation(payload: Record<string, unknown> | null | undefined): {
  readonly summary: string | null
  readonly detail: string | null
} {
  if (!payload) return { summary: null, detail: null }
  const operatorSummary =
    typeof payload.operator_summary === 'string' && payload.operator_summary.trim() !== ''
      ? payload.operator_summary.trim()
      : null
  const rationale =
    typeof payload.rationale === 'string' && payload.rationale.trim() !== ''
      ? payload.rationale.trim()
      : null
  if (operatorSummary !== null) {
    return {
      summary: operatorSummary,
      detail: rationale && rationale !== operatorSummary ? rationale : null,
    }
  }
  if (rationale !== null) {
    const paragraphs = rationale
      .split(/\n\s*\n/)
      .map((item) => item.trim())
      .filter(Boolean)
    if (paragraphs.length >= 2 && (paragraphs[0]?.length ?? 0) <= 400) {
      return { summary: paragraphs[0] ?? rationale, detail: rationale }
    }
    return { summary: rationale, detail: null }
  }
  return { summary: null, detail: null }
}

function resolveScopeDecisionPresentation(
  decision: DecisionRequestRecord,
  ticket: TicketDetailInput['ticket'],
  node: TicketDetailInput['node'],
): {
  readonly options: readonly DecisionOption[]
  readonly guidance: ScopeDecisionGuidance | null
  readonly commands: readonly string[]
} {
  const constraints = Array.isArray(decision.constraints)
    ? decision.constraints.filter((item): item is string => typeof item === 'string')
    : []
  const optionLabels = (decision.options ?? []).map((opt) => opt.label ?? opt.text ?? opt.id)
  const isScopeDecision =
    constraints.some((item) => item.startsWith('scope_expansion:')) ||
    SCOPE_EXPANSION_CATEGORY_RE.test(decision.action_category) ||
    SCOPE_EXPANSION_CATEGORY_RE.test(decision.decision_key) ||
    optionLabels.some(isScopeExpansionOptionLabel)
  if (!isScopeDecision) {
    return { options: decision.options ?? [], guidance: null, commands: [] }
  }

  const workflowScopes = node?.workflow_scope_paths ?? []
  const candidateResources = extractRelativeResources(
    decision.impact?.affected_resources,
    ticket.worktree_path,
  )
  const inferredOutside =
    workflowScopes.length > 0 && candidateResources.length > 0
      ? candidateResources.filter((p) => !workflowScopes.some((ws) => scopeAllowsPath(ws, p)))
      : []
  const isBlockedByOuterScope =
    constraints.includes('scope_expansion:blocked_by_workflow') ||
    constraints.includes('scope_expansion:unresolvable_paths') ||
    inferredOutside.length > 0

  if (isBlockedByOuterScope) {
    const safeOptions = (decision.options ?? []).filter(
      (opt) => !isScopeExpansionOptionLabel(opt.label ?? opt.text ?? ''),
    )
    const desiredScopes = [
      ...(workflowScopes.length > 0 ? workflowScopes : (node?.scope_paths ?? [])),
      ...inferredOutside,
    ]
    const suggestedScopes = Array.from(new Set(desiredScopes)).filter(Boolean).join(',') || '*'
    const commands: string[] = [
      `pnpm keel register-repo ${ticket.repo} --default-scope ${suggestedScopes}`,
      ...(node?.workflow_id
        ? [
            `pnpm keel managed workflow-cancel --workflow ${node.workflow_id} --graph-version ${node.current_graph_version ?? node.graph_version ?? 1} --reason "扩宽 scope_paths 后重派"`,
          ]
        : []),
      ...(node?.workflow_external_issue
        ? [`pnpm keel managed issue-redrive --issue ${node.workflow_external_issue}`]
        : []),
    ]
    const currentWfText = workflowScopes.length > 0 ? `[${workflowScopes.join(', ')}]` : '外层约束'
    const outsideText =
      inferredOutside.length > 0
        ? `需要修改的路径 [${inferredOutside.join(', ')}] 超出了项目允许修改的范围 (${currentWfText})`
        : '本次需要修改的路径超出了项目允许的范围'
    return {
      options: safeOptions,
      guidance: {
        tone: 'warning',
        title: '超出项目允许修改的目录范围，无法直接放行',
        detail: `${outsideText}，因此已隐藏无法直接放行的选项。如需修改这些目录，请先停止当前任务、在命令行放宽仓库允许目录后再重新派发：`,
        commands,
      },
      commands,
    }
  }

  return {
    options: decision.options ?? [],
    guidance: {
      tone: 'info',
      title: '允许扩展本次任务的修改目录范围',
      detail: '选择批准扩展目录范围并提交后，系统将记录审批结果并自动继续执行。',
      commands: [],
    },
    commands: [],
  }
}

function canReobserveCheckTarget(
  target: CheckTargetRecord | null,
  decisions: readonly DecisionRequestRecord[] = [],
): boolean {
  if (target?.status !== 'FAILED') return false
  if (target.reobserve_deadline_at) return false
  const settledForTarget = decisions.some(
    (d) =>
      d.action_category === 'check_reobservation' &&
      ['RESOLVED', 'SUPERSEDED', 'CANCELLED'].includes(d.status) &&
      (Array.isArray(d.impact?.affected_resources)
        ? d.impact.affected_resources.some((r) => r === `check-target:${target.id}`)
        : true),
  )
  if (settledForTarget) return false
  if (target.failure_kind) {
    return (
      target.failure_kind === 'CHECK_RED' ||
      target.failure_kind === 'CHECK_TIMEOUT' ||
      target.failure_kind === 'CHECK_NOT_TRIGGERED'
    )
  }
  return (
    target.last_error?.startsWith('CHECK_TIMEOUT:') === true ||
    target.last_error?.startsWith('CHECK_NOT_TRIGGERED:') === true ||
    target.last_error?.startsWith('required check 未成功：') === true
  )
}

function managedStepStatus(
  stepIdx: number,
  currentIdx: number,
  ticketStatus: string,
  opts: {
    readonly isCompleted: boolean
    readonly latestStageStatus?: string | null
    readonly tianwenProcessing?: boolean
    readonly reverificationScheduled?: boolean
    readonly effectiveTarget: string
  },
): StepperNode['status'] {
  if (opts.isCompleted) return 'done'
  const isPostLandWaiting =
    ticketStatus === 'PR_OPENED' ||
    ticketStatus === 'CHECKING' ||
    ticketStatus === 'MERGING' ||
    ticketStatus === 'WAITING_GATEWAY' ||
    (ticketStatus === 'PR_READY' && opts.effectiveTarget === 'merged')
  if (isPostLandWaiting) {
    if (stepIdx < 3) return 'done'
    if (stepIdx === 3) return 'active'
  }
  if (stepIdx < currentIdx) return 'done'
  if (stepIdx > currentIdx) return 'pending'
  if (ticketStatus === 'CANCELLED') return 'cancelled'
  if (ticketStatus === 'PAUSED') return 'paused'
  if (opts.reverificationScheduled) return 'active'
  if (opts.tianwenProcessing) return 'active'
  if (
    ticketStatus === 'FAILED' ||
    ticketStatus === 'PR_CHECKS_FAILED' ||
    opts.latestStageStatus === 'FAILED'
  ) {
    return 'failed'
  }
  if (ticketStatus === 'WAITING_HUMAN') return 'waiting'
  return 'active'
}

/** 计算单个 Ticket 的完整控制台详情视图模型。 */
export function projectTicketViewModel(
  data: TicketDetailInput,
  meta?: ConsoleMeta | null,
  nowMs = Date.now(),
): WorkspaceDetailModel {
  const {
    ticket,
    node,
    siblings,
    stages,
    events,
    decisions,
    proposals,
    resolutions,
    actions,
    checkTargets,
  } = data

  const ref = extractIssueRefNumber(node?.external_issue ?? null) ?? ticket.ticket_id
  const cleanTicketTitle = workflowDisplayTitle(ticket.ticket_title, ticket.ticket_title)
  const title = `${ref} ${cleanTicketTitle}`.trim()

  const effectiveTarget =
    ticket.completion_target ?? node?.workflow_completion_target ?? 'branch_ready'
  const isCompleted =
    node?.status === 'ARCHIVED' ||
    ticket.status === 'DONE' ||
    ticket.status === 'MERGED' ||
    (ticket.status === 'PR_READY' && effectiveTarget !== 'merged')
  const isTerminal = isCompleted || ticket.status === 'FAILED' || ticket.status === 'CANCELLED'

  const activeDecision: DecisionRequestRecord | null =
    ticket.pending_decision_id !== null
      ? (decisions.find(
          (d) =>
            d.id === ticket.pending_decision_id && d.revision === ticket.pending_decision_revision,
        ) ?? null)
      : (decisions.find(
          (d) => d.status === 'WAITING_HUMAN' || d.status === 'PROCESSING' || d.status === 'OPEN',
        ) ??
        decisions[decisions.length - 1] ??
        null)
  const stageOrder = ['execute', 'verify', 'review', 'land'] as const
  const curStageIdx = stageOrder.indexOf(ticket.current_stage)
  const latestStage = stages[stages.length - 1] ?? null
  const tianwenProcessing =
    ticket.status === 'WAITING_HUMAN' && activeDecision?.status === 'PROCESSING'
  const decisionPreparing = ticket.status === 'WAITING_HUMAN' && activeDecision?.status === 'OPEN'
  const reverificationScheduled =
    ticket.status === 'READY' &&
    ticket.current_stage === 'verify' &&
    latestStage?.stage === 'verify' &&
    latestStage.status === 'FAILED' &&
    stageRecoveryAction(latestStage) === 'reverify'

  const steps: StepperNode[] = [
    { key: 'plan', label: '计划', status: 'done' },
    ...stageOrder.map((st, idx) => ({
      key: st,
      label: stageDisplayName(st),
      status: managedStepStatus(idx, curStageIdx >= 0 ? curStageIdx : 0, ticket.status, {
        isCompleted,
        latestStageStatus: latestStage?.stage === st ? latestStage.status : null,
        tianwenProcessing: tianwenProcessing || decisionPreparing,
        reverificationScheduled: reverificationScheduled && st === 'verify',
        effectiveTarget,
      }),
    })),
  ]

  const relations: RelationPill[] = []
  const byNodeKey = new Map<string, WorkflowNodeSummary>()
  for (const s of siblings) {
    if (s.node_key) byNodeKey.set(s.node_key, s)
  }
  if (node?.depends_on && node.depends_on.length > 0) {
    const depLabels = node.depends_on.map((depKey) => {
      const target = byNodeKey.get(depKey)
      return extractIssueRefNumber(target?.external_issue ?? null) ?? target?.ticket_id ?? depKey
    })
    relations.push({
      id: `deps-${node.node_key ?? 'self'}`,
      label: `${ref} 依赖 ${depLabels.join('、')}`,
      targetTaskId: byNodeKey.get(node.depends_on[0] ?? '')?.ticket_task_id ?? null,
      kind: 'depends',
    })
  }
  for (const s of siblings) {
    if (!s.node_key || s.node_key === node?.node_key) continue
    const sRef = extractIssueRefNumber(s.external_issue ?? null) ?? s.ticket_id ?? s.node_key
    if (Array.isArray(s.depends_on) && node?.node_key && s.depends_on.includes(node.node_key)) {
      relations.push({
        id: `blocks-${s.node_key}`,
        label: `${sRef} 依赖 ${ref}`,
        targetTaskId: s.ticket_task_id ?? null,
        kind: 'depends',
      })
    } else if (s.depends_on && s.depends_on.length > 0) {
      const depLabels = s.depends_on.map((dk) => {
        const t = byNodeKey.get(dk)
        return extractIssueRefNumber(t?.external_issue ?? null) ?? t?.ticket_id ?? dk
      })
      relations.push({
        id: `sib-dep-${s.node_key}`,
        label: `${sRef} 依赖 ${depLabels.join('、')}`,
        targetTaskId: s.ticket_task_id ?? null,
        kind: 'depends',
      })
    }
  }
  if (relations.length === 0 && siblings.length > 1) {
    const others = siblings
      .filter((s) => s.ticket_task_id !== ticket.id)
      .slice(0, 4)
      .map(
        (s) => extractIssueRefNumber(s.external_issue ?? null) ?? s.ticket_id ?? s.node_key ?? '',
      )
      .filter(Boolean)
    if (others.length > 0) {
      relations.push({
        id: 'related-siblings',
        label: `${ref} 关联 ${others.join('、')}`,
        targetTaskId:
          siblings.find((s) => s.ticket_task_id && s.ticket_task_id !== ticket.id)
            ?.ticket_task_id ?? null,
        kind: 'related',
      })
    }
  }

  const prs: AssociatedPrItem[] = []
  for (const ct of checkTargets) {
    prs.push({
      id: ct.id,
      title: `PR #${ct.pr_number}`,
      statusText:
        ticket.status === 'MERGED'
          ? '已合并'
          : ct.status === 'READY'
            ? 'CI 检查已通过'
            : ct.status === 'FAILED'
              ? 'CI 检查失败'
              : ct.status === 'CHECKING'
                ? '评审中 · CI 检查中'
                : '评审中 · CI 未完成',
      url: safeHttpUrl(ct.pr_url),
      tone:
        ct.status === 'READY' || ticket.status === 'MERGED'
          ? 'ready'
          : ct.status === 'FAILED'
            ? 'failed'
            : ct.status === 'CHECKING'
              ? 'checking'
              : 'pending',
      headSha: ct.head_sha,
    })
  }
  if (prs.length === 0) {
    for (const act of actions) {
      if (act.pr_url || act.remote_id) {
        prs.push({
          id: act.intent_id,
          title: act.pr_title || `PR ${act.remote_id ? `#${act.remote_id}` : ''}`,
          statusText:
            act.outbox_status === 'SUCCEEDED'
              ? 'PR 已创建'
              : act.outbox_status === 'UNCERTAIN'
                ? '远端结果待核实'
                : `动作状态：${humanStatusLabel(act.outbox_status ?? 'PENDING', meta)}`,
          url: safeHttpUrl(act.pr_url),
          tone:
            act.outbox_status === 'FAILED' || act.outbox_status === 'UNCERTAIN'
              ? 'failed'
              : act.outbox_status === 'SUCCEEDED'
                ? 'checking'
                : 'pending',
          headSha: act.head_sha,
        })
      }
    }
  }

  const stageAttemptById = new Map(stages.map((stage) => [stage.id, stage.attempt]))
  const timeline: TimelineEntry[] = events.map((ev) => {
    const p = ev.payload ?? {}
    const stageStr = typeof p.stage === 'string' ? p.stage : ticket.current_stage
    const actor = stageActorLabel(stageStr)
    const msg =
      typeof p.message === 'string'
        ? p.message
        : typeof p.summary === 'string'
          ? p.summary
          : typeof p.reason === 'string'
            ? p.reason
            : null
    const timeIso = isoText(ev.occurred_at) ?? ''

    if (ev.type === 'ManagedTicketProgress') {
      const kind = typeof p.kind === 'string' ? p.kind : 'progress'
      const kindLabel =
        kind === 'session'
          ? '会话已建立'
          : kind === 'message_update'
            ? '进度更新'
            : kind === 'heartbeat'
              ? '心跳'
              : '进展信号'
      const stageId = typeof p.stageId === 'string' ? p.stageId : null
      const attempt =
        stageId && stageAttemptById.has(stageId)
          ? stageAttemptById.get(stageId)
          : typeof p.attempt === 'number'
            ? p.attempt
            : null
      return {
        id: `ev-${ev.seq}`,
        timeIso,
        actorName: '后台记录',
        actorKind: 'tool',
        tagLabel: '记录',
        summary: msg ?? `${stageDisplayName(stageStr)}阶段${kindLabel}`,
        isToolEvent: true,
        rawType: ev.type,
        payload: attempt !== null ? { ...p, attempt } : p,
      }
    }
    if (ev.type === 'ManagedTicketAttemptStarted') {
      return {
        id: `ev-${ev.seq}`,
        timeIso,
        actorName: actor.name,
        actorKind: actor.kind,
        tagLabel: '发言',
        summary: `开始执行 ${stageDisplayName(stageStr)}（第 ${String(p.attempt ?? 1)} 次尝试）。`,
        isToolEvent: false,
        rawType: ev.type,
        payload: p,
      }
    }
    if (ev.type === 'ManagedTicketStageCompleted') {
      const next =
        typeof p.nextStage === 'string' ? `，进入 ${stageDisplayName(p.nextStage)} 阶段` : ''
      return {
        id: `ev-${ev.seq}`,
        timeIso,
        actorName: actor.name,
        actorKind: actor.kind,
        tagLabel: '发言',
        summary: `${stageDisplayName(stageStr)}阶段完成${next}。`,
        isToolEvent: false,
        rawType: ev.type,
        payload: p,
      }
    }
    if (ev.type === 'ManagedTicketReworkRequested') {
      const count = Array.isArray(p.findings) ? p.findings.length : 0
      return {
        id: `ev-${ev.seq}`,
        timeIso,
        actorName: '评审代理',
        actorKind: 'review',
        tagLabel: '发言',
        summary: `发现 ${count} 项待修复问题，打回开发返工（第 ${String(p.reworkCount ?? 1)} 次）。`,
        isToolEvent: false,
        rawType: ev.type,
        payload: p,
      }
    }
    if (ev.type.includes('Tianwen') || ev.type === 'ManagedTicketDecisionDelegated') {
      return {
        id: `ev-${ev.seq}`,
        timeIso,
        actorName: '天问',
        actorKind: 'tianwen',
        tagLabel: '裁决',
        summary: managedEventSummary(ev.type, stageStr, meta, msg),
        isToolEvent: false,
        rawType: ev.type,
        payload: p,
      }
    }
    if (
      ev.type === 'ManagedTicketDecisionAnswered' ||
      ev.type === 'ManagedTicketDecisionOverridden' ||
      ev.type === 'ManagedPrDecisionResolved' ||
      ev.type === 'ManagedTicketPaused' ||
      ev.type === 'ManagedTicketResumed' ||
      ev.type === 'ManagedTicketCancelled'
    ) {
      return {
        id: `ev-${ev.seq}`,
        timeIso,
        actorName: '维护者',
        actorKind: 'human',
        tagLabel: '发言',
        summary: managedEventSummary(ev.type, stageStr, meta, msg),
        isToolEvent: false,
        rawType: ev.type,
        payload: p,
      }
    }
    if (ev.type.startsWith('ManagedChecks') || ev.type.startsWith('ManagedAction')) {
      return {
        id: `ev-${ev.seq}`,
        timeIso,
        actorName: '后台记录',
        actorKind: 'tool',
        tagLabel: '记录',
        summary: managedEventSummary(ev.type, stageStr, meta, msg),
        isToolEvent: true,
        rawType: ev.type,
        payload: p,
      }
    }
    return {
      id: `ev-${ev.seq}`,
      timeIso,
      actorName: '系统调度',
      actorKind: 'system',
      tagLabel: '状态',
      summary: managedEventSummary(ev.type, stageStr, meta, msg),
      isToolEvent: false,
      rawType: ev.type,
      payload: p,
    }
  })

  if (timeline.length === 0 && stages.length > 0) {
    for (const st of stages) {
      const actor = stageActorLabel(st.stage)
      timeline.push({
        id: `st-${st.id}`,
        timeIso: isoText(st.started_at) ?? '',
        actorName: actor.name,
        actorKind: actor.kind,
        tagLabel: '状态',
        summary:
          summarizeStageResult(st.result) ??
          `${stageDisplayName(st.stage)} 第 ${st.attempt} 次尝试（${humanStatusLabel(st.status, meta)}）`,
        isToolEvent: false,
        rawType: `Stage:${st.status}`,
        payload: { ...(st.result ?? {}), stage: st.stage, attempt: st.attempt },
        stageReceipt: receiptFromStage(st),
      })
    }
  }

  const receiptByStageAttempt = new Map<string, StageReceipt>()
  const receiptByStage = new Map<string, StageReceipt>()
  for (const record of stages) {
    const receipt = receiptFromStage(record)
    receiptByStageAttempt.set(`${record.stage}:${record.attempt}`, receipt)
    receiptByStage.set(record.stage, receipt)
  }

  const receiptForEntry = (entry: TimelineEntry): StageReceipt | null => {
    if (entry.stageReceipt !== undefined) return entry.stageReceipt
    const payload = entry.payload ?? {}
    const stage = typeof payload.stage === 'string' ? payload.stage : null
    if (stage === null) return null
    const stageId = typeof payload.stageId === 'string' ? payload.stageId : null
    const attempt =
      typeof payload.attempt === 'number'
        ? payload.attempt
        : stageId !== null
          ? (stageAttemptById.get(stageId) ?? null)
          : null
    if (attempt !== null) {
      return receiptByStageAttempt.get(`${stage}:${attempt}`) ?? receiptByStage.get(stage) ?? null
    }
    return receiptByStage.get(stage) ?? null
  }

  const timelineWithReceipts = timeline.map((entry) => {
    const receipt = receiptForEntry(entry)
    return receipt === null ? entry : { ...entry, stageReceipt: receipt }
  })

  const groupedTimeline = collapseTimelineProgress(
    mergeAttemptStarts(enrichTimelineDetails(timelineWithReceipts, stages)),
  )

  const currentStageName = stageDisplayName(ticket.current_stage)
  const runningStageIds = new Set(stages.filter((s) => s.status === 'RUNNING').map((s) => s.id))
  const modelEv = [...events]
    .reverse()
    .find(
      (e) =>
        e.type === 'ManagedTicketProgress' &&
        typeof e.payload.stageId === 'string' &&
        runningStageIds.has(e.payload.stageId) &&
        e.payload.modelCall,
    )
  const modelStatus = modelCallSummary(
    ticket.control_model_event === undefined ? modelEv?.payload : ticket.control_model_event,
    nowMs,
  )
  const latestAction = actions[0] ?? null
  const latestCt = latestCheckTarget(checkTargets)
  const latestPauseEv = [...events]
    .reverse()
    .find((ev) =>
      [
        'ManagedTicketPaused',
        'ManagedTicketResumed',
        'ManagedTicketDecisionAnswered',
        'ManagedTicketDecisionOverridden',
        'ManagedTicketDecisionDelegated',
        'ManagedSupervisorActionExecuted',
        'ManagedSupervisorDeterministicRecovery',
        'ManagedSupervisorSystemicIssueLinked',
        'ManagedSupervisorSystemicIssueReconciled',
        'ManagedSupervisorSystemicDeploymentPending',
        'ManagedSupervisorSystemicUpgradeAttempted',
        'ManagedSupervisorSystemicRecoveryBlocked',
        'ManagedSupervisorSystemicRescheduled',
        'ManagedSupervisorSystemicIsolated',
      ].includes(ev.type),
    )
  const pausePayload = recordOf(latestPauseEv?.payload)
  const hasManualPauseEvent =
    latestPauseEv?.type === 'ManagedTicketPaused' &&
    (pausePayload === null || typeof pausePayload.code !== 'string')
  const progressFacts = computeMeaningfulProgressFromRecords({
    taskCreatedAt: isoText(ticket.created_at) ?? new Date(nowMs).toISOString(),
    stages: stages.map((st) => ({
      started_at: isoText(st.started_at),
      ended_at: isoText(st.ended_at),
    })),
    events: events.map((ev) => ({
      type: ev.type,
      payload: ev.payload,
      occurred_at: isoText(ev.occurred_at),
    })),
    outboxes: actions
      .filter((a) => a.outbox_status !== null)
      .map((a) => ({
        status: a.outbox_status ?? 'PENDING',
        updated_at: isoText(a.outbox_updated_at),
      })),
    checkTargets: checkTargets.map((ct) => ({
      last_observed_at: isoText(ct.last_observed_at),
    })),
  })
  const hasUncertainOutbox = actions.some((a) => a.outbox_status === 'UNCERTAIN')
  const hasExpiredExecutingOutbox = actions.some((a) => {
    if (a.outbox_status !== 'EXECUTING') return false
    const leaseMs = Date.parse(isoText(a.outbox_lease_until) ?? '')
    return Number.isFinite(leaseMs) && leaseMs <= nowMs
  })
  const hasInflightOutbox = actions.some((a) => {
    if (a.outbox_status === 'PENDING' || a.outbox_status === 'LEASED') return true
    if (a.outbox_status === 'EXECUTING') {
      const leaseMs = Date.parse(isoText(a.outbox_lease_until) ?? '')
      return Number.isFinite(leaseMs) && leaseMs > nowMs
    }
    return false
  })
  const ticketLiveness = evaluateTicketLiveness(
    {
      status: (ticket.status === 'ARCHIVED' ? 'DONE' : ticket.status) as ManagedTicketStatus,
      currentStage: ticket.current_stage,
      completionTarget: effectiveTarget as 'branch_ready' | 'pr_ready' | 'merged',
      attempts: Number(ticket.attempts ?? 0),
      maxAttempts: Number(ticket.max_attempts ?? 5),
      leaseToken: ticket.lease_token ?? null,
      leaseUntil: isoText(ticket.lease_until),
      pendingDecisionId: ticket.pending_decision_id ?? null,
      lastError: ticket.last_error ?? null,
      handoff: ticket.handoff ?? {},
      createdAt: isoText(ticket.created_at) ?? new Date(nowMs).toISOString(),
      updatedAt: isoText(ticket.updated_at) ?? new Date(nowMs).toISOString(),
      activeDecisionStatus: activeDecision?.status ?? null,
      activeDecisionCategory: activeDecision?.action_category ?? null,
      activeDecisionExpiresAt: isoText(activeDecision?.expires_at),
      activeDecisionCreatedAt: isoText(activeDecision?.created_at),
      hasUncertainOutbox,
      hasExpiredExecutingOutbox,
      hasInflightOutbox,
      latestOutboxStatus: latestAction?.outbox_status ?? null,
      latestOutboxAction: latestAction?.action ?? null,
      latestOutboxLeaseUntil: isoText(latestAction?.outbox_lease_until),
      latestOutboxNextAttemptAt: isoText(latestAction?.outbox_next_attempt_at),
      latestOutboxUpdatedAt: isoText(latestAction?.outbox_updated_at),
      latestOutboxCreatedAt: isoText(latestAction?.outbox_created_at),
      latestCheckTargetId: latestCt?.id ?? null,
      latestCheckStatus: latestCt?.status ?? null,
      latestCheckDeadlineAt:
        isoText(latestCt?.active_deadline_at) ?? isoText(latestCt?.deadline_at),
      latestCheckReobserveDeadlineAt: isoText(latestCt?.reobserve_deadline_at),
      latestCheckLeaseUntil: isoText(latestCt?.lease_until),
      latestCheckUpdatedAt: isoText(latestCt?.updated_at),
      lastMeaningfulProgressAt:
        isoText(ticket.control_last_progress_at) ?? progressFacts.lastMeaningfulProgressAt,
      lastHeartbeatAt: isoText(ticket.control_heartbeat_at) ?? progressFacts.lastHeartbeatAt,
      localVerificationDeadlineAt: isoText(ticket.control_local_verification_deadline_at),
      hasManualPauseEvent,
      worktreeAnomalyKind: null,
      recentFailedStageCount: stages.slice(-2).filter((s) => s.status === 'FAILED').length,
    },
    new Date(nowMs).toISOString(),
  )
  // 投影器只翻译控制面结论；没有观测不是「模型无响应」。
  const ticketLivenessWithLabels = {
    ...ticketLiveness,
    owner_label: humanizeLivenessOwner(ticketLiveness.owner),
    waiting_reason_label: humanizeLivenessReason(ticketLiveness.waiting_reason),
    next_action_label: humanizeLivenessAction(ticketLiveness.next_eligible_action),
  }
  const liveness = {
    tone:
      ticketLiveness.anomaly === 'heartbeat_only_stall' ||
      ticketLiveness.anomaly === 'expired_lease_stall'
        ? 'stuck'
        : 'none',
    label: ticketLivenessWithLabels.waiting_reason_label || ticketLiveness.waiting_reason,
  }
  const statusLabel = humanStatusLabel(ticket.status, meta, {
    completionTarget: effectiveTarget,
    decisionStatus: activeDecision?.status ?? null,
  })
  const phaseLabel = isTerminal
    ? `完成于「${currentStageName}」`
    : `当前阶段：${currentStageName}${tianwenProcessing ? ' · 天问分析中' : ''}`
  const attemptLabel = `尝试 ${ticket.attempts}/${ticket.max_attempts} 次`
  const prReworkCount = ticket.pr_rework_count ?? 0
  const reworkParts: string[] = []
  if (ticket.rework_count > 0) reworkParts.push(`返工 ${ticket.rework_count} 次`)
  if (prReworkCount > 0) reworkParts.push(`PR 返工 ${prReworkCount} 次`)
  const reworkLabel = reworkParts.length > 0 ? reworkParts.join(' · ') : null

  const redlineEvidence = extractRedlineEvidence(ticket.handoff, activeDecision, events)
  const prGovernance = buildPrGovernanceModel(
    data,
    latestCt,
    effectiveTarget,
    isCompleted,
    redlineEvidence,
  )

  const bannerTone: StatusTone =
    ticket.status === 'WAITING_HUMAN' &&
    activeDecision?.status === 'WAITING_HUMAN' &&
    redlineEvidence
      ? 'failed'
      : statusToneOf(ticket.status, {
          needsHuman:
            ticket.status === 'WAITING_HUMAN' && activeDecision?.status === 'WAITING_HUMAN',
          decisionStatus: activeDecision?.status ?? null,
          completionTarget: effectiveTarget,
        })
  const bannerTitle = tianwenProcessing
    ? '天问正在处理当前决定'
    : ticket.status === 'WAITING_HUMAN' && redlineEvidence
      ? '触发红线门禁 · 等待拍板'
      : ticket.status === 'RUNNING' && liveness.tone === 'stuck'
        ? `进行中 · ${liveness.label}`
        : statusLabel

  const latestToolEv = [...groupedTimeline].reverse().find((t) => t.isToolEvent)
  const latestBusinessEv =
    [...groupedTimeline].reverse().find((t) => !t.run) ??
    [...groupedTimeline].reverse().find((t) => !t.run || t.run.readableMessages.length > 0) ??
    null
  const latestSucceededOutput = [...stages]
    .reverse()
    .find(
      (s) => (s.status === 'SUCCEEDED' || s.status === 'REUSED') && Boolean(s.output_commit),
    )?.output_commit
  const candidateCommit =
    latestCt?.head_sha ??
    latestSucceededOutput ??
    node?.output_commit ??
    latestStage?.input_commit ??
    ticket.baseline_commit

  const firstPr = prs[0] ?? null
  const prAction = actions.find((action) => safeHttpUrl(action.pr_url))
  const prUrl = firstPr?.url ?? safeHttpUrl(prAction?.pr_url) ?? null
  const prStatusDetail = firstPr?.statusText ?? (prUrl ? 'PR 已创建，等待检查结果' : null)
  const hasBoundPr = checkTargets.length > 0

  let nextStep: NextStepModel
  if (isCompleted) {
    const mergedDone = ticket.status === 'MERGED' || effectiveTarget === 'merged'
    nextStep = prUrl
      ? {
          kind: 'done_with_pr',
          title: mergedDone ? '已完成，PR 已合并' : '已完成，PR 已创建',
          detail: prStatusDetail,
          href: prUrl,
          linkLabel: '打开 PR',
        }
      : ticket.status === 'MERGED'
        ? {
            kind: 'done_with_pr',
            title: '已完成，PR 已合并',
            detail: prStatusDetail ?? 'PR 已合并，正在完成后续归档与收尾。',
            href: null,
            linkLabel: null,
          }
        : {
            kind: 'done_no_pr',
            title: '已完成，尚未创建 PR',
            detail: '代码已保存在本地分支，暂未创建 PR；如需提审，可在命令行创建 PR。',
            href: null,
            linkLabel: null,
          }
  } else if (hasUncertainOutbox && hasBoundPr) {
    nextStep = {
      kind: 'paused',
      title: 'PR 远端状态待核对',
      detail: '同步远端仓库时发生超时或中断，请先核对远端 PR 状态后再决定后续动作。',
      href: prUrl,
      linkLabel: prUrl ? '查看 PR' : null,
      inlineAction: {
        kind: 'reconcile_pr',
        label: '核对远端 PR 状态',
        targetId: ticket.id,
      },
    }
  } else if (tianwenProcessing) {
    nextStep = {
      kind: 'running',
      title: 'AI 顾问（天问）正在分析',
      detail: '系统正在评估当前风险并生成建议；如需立即自行决定，可点击「人工覆盖」。',
      href: null,
      linkLabel: null,
    }
  } else if (decisionPreparing) {
    nextStep = {
      kind: 'running',
      title: '正在准备决策材料',
      detail: '系统尚未进入等待人工答复的阶段。',
      href: null,
      linkLabel: null,
    }
  } else if (ticket.status === 'WAITING_HUMAN' || activeDecision?.status === 'WAITING_HUMAN') {
    const livePr = readLivePrObservation(ticket.handoff)
    const currentBoundHeadSha = latestCt?.head_sha ?? textOf(ticket.handoff?.head_sha)
    const hasUpdatedPrHead =
      ticket.status === 'WAITING_HUMAN' &&
      livePr !== null &&
      livePr.head_changed &&
      livePr.observed_head_sha !== null &&
      currentBoundHeadSha !== null &&
      livePr.bound_head_sha === currentBoundHeadSha &&
      livePr.observed_head_sha !== currentBoundHeadSha
    const conflictTarget =
      ticket.last_error?.startsWith('CI_REWORK_LIMIT:') === true &&
      activeDecision?.action_category === 'ticket.ci.rework-limit' &&
      latestCt?.status === 'FAILED' &&
      latestCt.failure_kind === 'PR_CONFLICT' &&
      !latestCt.reobserve_deadline_at
        ? latestCt
        : null
    const updatedHeadDetail =
      hasUpdatedPrHead && livePr !== null && livePr.observed_head_sha !== null
        ? `远端 PR #${livePr.pr_number} 已推进至 ${livePr.observed_head_sha.slice(0, 8)}（原绑定 ${livePr.bound_head_sha.slice(0, 8)}），${
            livePr.checks_summary ?? describeLivePrChecksStatus(livePr.checks_status)
          }${
            livePr.auto_adopt_blocked_reason
              ? `；自动采纳已阻断（${livePr.auto_adopt_blocked_reason}）`
              : ''
          }。可采纳当前 PR head 同步工作树并重跑验证。`
        : null
    nextStep = {
      kind: 'waiting_human',
      title:
        hasUpdatedPrHead && livePr !== null && livePr.observed_head_sha !== null
          ? `远端 PR #${livePr.pr_number} 已更新至 ${livePr.observed_head_sha.slice(0, 8)}`
          : redlineEvidence
            ? '触发红线门禁，等待你拍板'
            : '等待你确认后继续',
      detail:
        updatedHeadDetail ??
        (conflictTarget !== null
          ? '如果 GitHub 上的冲突已修好，可以重读当前提交的必需检查。不必重跑开发，也不会批准合并。'
          : activeDecision
            ? redlineEvidence
              ? '命中受保护路径或高风险合并条件，请在下方核对改动并拍板。'
              : '请查看下方选项并确认下一步处理方案。'
            : hasBoundPr
              ? '没有可作答的请求。先核对 GitHub 上的 PR 状态，避免重复操作。'
              : '当前没有有效的待办选项。请查看任务详情中的阻塞原因。'),
      href: prUrl,
      linkLabel: prUrl ? '打开 PR' : null,
      ...(hasUpdatedPrHead && livePr !== null && livePr.observed_head_sha !== null
        ? {
            inlineAction: {
              kind: 'adopt_pr_head' as const,
              label: '采纳当前 PR head 继续',
              targetId: ticket.id,
              headSha: livePr.observed_head_sha,
            },
          }
        : conflictTarget !== null
          ? {
              inlineAction: {
                kind: 'reobserve_checks' as const,
                label: '冲突修复后复查',
                targetId: ticket.id,
                checkTargetId: conflictTarget.id,
                headSha: conflictTarget.head_sha,
              },
            }
          : hasBoundPr && (!activeDecision || hasUncertainOutbox)
            ? {
                inlineAction: {
                  kind: 'reconcile_pr' as const,
                  label: '核对远端 PR 状态',
                  targetId: ticket.id,
                },
              }
            : {}),
    }
  } else if (ticket.status === 'PAUSED') {
    nextStep = hasBoundPr
      ? {
          kind: 'paused',
          title: '已暂停（已绑定 PR）',
          detail: '该任务已关联 PR，需先核对远端 PR 状态后再继续后续动作。',
          href: prUrl,
          linkLabel: prUrl ? '打开 PR' : null,
          inlineAction: {
            kind: 'reconcile_pr',
            label: '核对远端 PR 状态',
            targetId: ticket.id,
          },
        }
      : {
          kind: 'paused',
          title: '已暂停，等待恢复',
          detail: '点击上方「恢复」即可让 AI 继续执行。',
          href: null,
          linkLabel: null,
        }
  } else if (ticket.status === 'RUNNING') {
    nextStep = {
      kind: 'running',
      title: `正在执行「${currentStageName}」`,
      detail:
        modelStatus ??
        (latestStage?.attempt != null
          ? `第 ${latestStage.attempt} 次尝试${liveness.tone === 'stuck' ? ` · ${liveness.label}` : ''}；AI 正在自动执行，如需干预可点击上方「暂停」。`
          : 'AI 正在自动执行，如需干预可点击上方「暂停」。'),
      href: null,
      linkLabel: null,
    }
  } else if (ticket.status === 'READY') {
    nextStep = reverificationScheduled
      ? {
          kind: 'running',
          title: '排队等待自动重验',
          detail: '首次验证未通过，已保留失败证据，系统将在同一提交上自动重验。',
          href: null,
          linkLabel: null,
        }
      : {
          kind: 'running',
          title: `排队等待执行 ${currentStageName}`,
          detail: '已就绪，等待系统自动接手执行。',
          href: null,
          linkLabel: null,
        }
  } else if (ticket.status === 'WAITING_GATEWAY') {
    nextStep = {
      kind: 'running',
      title: '正在推送并创建 PR',
      detail: '正在后台推送代码并创建 PR，完成后将自动检测 CI 状态。',
      href: null,
      linkLabel: null,
    }
  } else if (ticket.status === 'PR_OPENED') {
    nextStep = {
      kind: 'running',
      title: 'PR 已创建，等待 CI 启动',
      detail: '即将自动检测 PR 必需的 CI 检查项。',
      href: prUrl,
      linkLabel: prUrl ? '打开 PR' : null,
    }
  } else if (ticket.status === 'CHECKING') {
    nextStep = {
      kind: 'running',
      title: 'CI 检查中',
      detail: prGovernance?.checkSummaryLabel ?? '正在等待 GitHub 必需的 CI 检查全部通过。',
      href: prUrl,
      linkLabel: prUrl ? '打开 PR' : null,
    }
  } else if (ticket.status === 'PR_READY' && effectiveTarget === 'merged') {
    nextStep = {
      kind: 'running',
      title: 'CI 已通过，等待自动合并',
      detail: '全部必需 CI 检查已通过，正在评估红线门禁并执行自动合并。',
      href: prUrl,
      linkLabel: prUrl ? '打开 PR' : null,
    }
  } else if (ticket.status === 'MERGING') {
    nextStep = {
      kind: 'running',
      title: '正在自动合并 PR',
      detail: '已通过全部门禁并发起远端合并，正在等待完成。',
      href: prUrl,
      linkLabel: prUrl ? '打开 PR' : null,
    }
  } else if (ticket.status === 'PR_CHECKS_FAILED') {
    const canReobserve = canReobserveCheckTarget(latestCt, decisions)
    nextStep = {
      kind: 'failed',
      title: 'CI 检查未通过',
      detail:
        (ticket.last_error ? humanizeStatusPrefix(ticket.last_error) : null) ??
        '请查看下方 PR 检查矩阵定位失败项。',
      href: prUrl,
      linkLabel: prUrl ? '查看 PR' : null,
      ...(canReobserve && latestCt
        ? {
            inlineAction: {
              kind: 'reobserve_checks',
              label: '重新检查 CI',
              targetId: ticket.id,
              checkTargetId: latestCt.id,
              headSha: latestCt.head_sha,
            },
          }
        : {}),
    }
  } else if (ticket.status === 'FAILED' || ticket.status === 'CANCELLED') {
    nextStep = {
      kind: ticket.status === 'CANCELLED' ? 'cancelled' : 'failed',
      title: ticket.status === 'CANCELLED' ? '已取消，无后续自动动作' : '执行已失败',
      detail: ticket.last_error ? humanizeStatusPrefix(ticket.last_error) : null,
      href: null,
      linkLabel: null,
    }
  } else if (ticket.status === 'ARCHIVED') {
    nextStep = {
      kind: 'archived',
      title: '已归档',
      detail: '该工作项已归档，仅保留历史记录。',
      href: null,
      linkLabel: null,
    }
  } else {
    nextStep = {
      kind: 'none',
      title: '当前状态保持观测',
      detail: `当前处于 ${statusLabel}，暂无需人工操作。`,
      href: null,
      linkLabel: null,
    }
  }

  const currentActionText = tianwenProcessing
    ? '天问正在处理当前决定'
    : reverificationScheduled
      ? '首次验证未通过，系统已安排在同一提交自动重验'
      : activeDecision?.status === 'WAITING_HUMAN'
        ? activeDecision.question
        : latestStage?.status === 'RUNNING'
          ? `正在执行 ${currentStageName} 第 ${latestStage.attempt} 次尝试`
          : ticket.last_error
            ? humanizeStatusPrefix(ticket.last_error)
            : `当前处于 ${currentStageName} 阶段（${statusLabel}）`

  const lastProgressEv = [...events].reverse().find((e) => e.type === 'ManagedTicketProgress')
  const summaryText =
    summarizeStageResult(latestStage?.result ?? null) ??
    (activeDecision
      ? `${DECISION_KIND_LABELS[activeDecision.kind] ?? '决策请求'}：${activeDecision.question}`
      : null) ??
    (lastProgressEv && typeof lastProgressEv.payload?.message === 'string'
      ? lastProgressEv.payload.message
      : `已执行 ${stages.length} 个阶段尝试${ticket.rework_count > 0 ? `，返工 ${ticket.rework_count} 次` : ''}。`)

  const dialogueMessages: DialogueMessage[] = []
  const propByReqRev = new Map(proposals.map((p) => [`${p.request_id}:${p.request_revision}`, p]))
  const resByReqRev = new Map(resolutions.map((r) => [`${r.request_id}:${r.request_revision}`, r]))

  for (const dec of decisions) {
    const hasInternalMenu =
      dec.action_category === 'supervisor_recovery' &&
      isInternalSupervisoryMenuOptions(dec.options ?? [])
    if (!hasInternalMenu) {
      dialogueMessages.push({
        id: `dec-q-${dec.id}-${dec.revision}`,
        sender: 'agent',
        senderLabel: `${currentStageName}代理`,
        timeIso: isoText(dec.created_at) ?? '',
        text: dec.question,
        badge: `v${dec.revision}`,
      })
    }
    const prop = propByReqRev.get(`${dec.id}:${dec.revision}`)
    if (prop) {
      const pPayload = prop.payload ?? {}
      const presentation = extractTianwenPresentation(pPayload)
      const validatedDialogueRec = resolveValidatedRecommendedOption({
        sanitizedLegacy: isInternalSupervisoryMenuOptions(dec.options ?? []),
        options: dec.options ?? [],
        requestInputDigest: dec.input_digest,
        requestSuggestedOptionId: null,
        proposalRecommendation: textOf(pPayload.recommendation),
        proposalOptionId:
          textOf(pPayload.answer_option_id) ?? textOf(pPayload.recommended_option_id),
        proposalRationale: textOf(pPayload.rationale),
        proposalInputDigest: textOf(pPayload.input_digest) ?? textOf(prop.input_digest),
        fallbackSummary: presentation.summary,
      })
      const advisedLabel = ownerRecommendedChoiceLabel(
        dec.action_category,
        dec.options,
        validatedDialogueRec,
      )
      dialogueMessages.push({
        id: `prop-${prop.id}`,
        sender: 'tianwen',
        senderLabel: '天问',
        timeIso: isoText(prop.created_at) ?? '',
        text:
          presentation.summary ??
          (advisedLabel !== null ? `建议选择：${advisedLabel}` : '已提交天问分析提案'),
      })
    }
    const res = resByReqRev.get(`${dec.id}:${dec.revision}`)
    if (res) {
      const isHuman = res.disposition === 'human_confirmed' || res.actor?.type === 'human'
      dialogueMessages.push({
        id: `res-${res.id}`,
        sender: isHuman ? 'human' : 'tianwen',
        senderLabel: isHuman ? '我' : '天问（委托）',
        timeIso: isoText(res.resolved_at) ?? '',
        text: res.answer
          ? `${res.answer}${res.rationale ? ` — ${res.rationale}` : ''}`
          : res.rationale,
        badge: DISPOSITION_LABELS[res.disposition] ?? res.disposition,
      })
    }
  }

  let gate: ActiveDecisionGate | null = null
  if (activeDecision && activeDecision.status === 'WAITING_HUMAN') {
    const prop = propByReqRev.get(`${activeDecision.id}:${activeDecision.revision}`)
    const tianwenPresentation = extractTianwenPresentation(prop?.payload)
    const tianwenNote = tianwenPresentation.summary
    const tianwenDetail = tianwenPresentation.detail
    if (activeDecision.action_category?.startsWith('merge_pr.')) {
      const binding = resolvePrDecisionBinding(checkTargets, ticket.handoff, activeDecision)
      const prHeadSha = binding?.head_sha ?? null
      const livePr = readLivePrObservation(ticket.handoff)
      const updatedObservedSha =
        livePr?.head_changed &&
        livePr.observed_head_sha !== null &&
        prHeadSha !== null &&
        livePr.bound_head_sha === prHeadSha &&
        livePr.observed_head_sha !== prHeadSha
          ? livePr.observed_head_sha
          : null
      const adoptHeadSafeToRecommend =
        updatedObservedSha !== null &&
        livePr !== null &&
        livePr.auto_adopt_blocked_reason === null &&
        livePr.checks_status !== 'failed'
      const adoptHeadOption =
        updatedObservedSha !== null
          ? [
              {
                id: 'adopt_head',
                label: '采纳当前 PR head 继续',
                consequence:
                  `同步工作树至远端最新提交 ${updatedObservedSha.slice(0, 8)}（${
                    livePr?.checks_summary ??
                    describeLivePrChecksStatus(livePr?.checks_status ?? 'unknown')
                  }），失效旧证据并重跑验证与评审` +
                  `${livePr?.auto_adopt_blocked_reason ? `；注意：自动采纳已阻断（${livePr.auto_adopt_blocked_reason}），请先人工核实该提交` : ''}。`,
              },
            ]
          : []
      gate = {
        kind: 'managed_pr_decision',
        requestId: activeDecision.id,
        revision: activeDecision.revision,
        actionCategory: activeDecision.action_category,
        headSha: prHeadSha,
        ...(updatedObservedSha === null ? {} : { observedHeadSha: updatedObservedSha }),
        prNumber: binding?.pr_number ?? livePr?.pr_number ?? null,
        question: activeDecision.question,
        suggestedOptionId: adoptHeadSafeToRecommend ? 'adopt_head' : null,
        options:
          prHeadSha || updatedObservedSha
            ? [
                ...adoptHeadOption,
                ...(prHeadSha
                  ? [
                      {
                        id: 'approve',
                        label: '批准合并当前 PR',
                        consequence: `批准后系统将自动合并提交 ${prHeadSha.slice(0, 8)} 对应的 PR。`,
                      },
                      {
                        id: 'rework',
                        label: '带修改意见退回返工',
                        consequence:
                          '退回开发阶段按意见修改，并重新运行验证与代码评审（意见必填）。',
                      },
                      {
                        id: 'reject',
                        label: '否决并关闭 PR',
                        consequence: '关闭远端 PR 并取消此任务，取消后不可恢复（理由必填）。',
                      },
                    ]
                  : []),
              ]
            : [],
        tianwenNote,
        tianwenDetail,
        redlineEvidence,
        cliCommands: [
          ...(updatedObservedSha !== null
            ? [
                `pnpm keel managed ticket-pr-decide ${ticket.id} --decision adopt_head --head-sha ${updatedObservedSha}`,
              ]
            : []),
          ...(prHeadSha
            ? [
                `pnpm keel managed ticket-pr-decide ${ticket.id} --decision approve --head-sha ${prHeadSha}`,
                `pnpm keel managed ticket-pr-decide ${ticket.id} --decision rework --head-sha ${prHeadSha} --feedback "<修改意见>"`,
              ]
            : []),
        ],
      }
    } else if (activeDecision.action_category === 'check_reobservation') {
      const targetIdForCli = latestCt?.id ?? '<target-id>'
      const livePr = readLivePrObservation(ticket.handoff)
      const currentBoundSha = latestCt?.head_sha ?? textOf(ticket.handoff?.head_sha)
      const updatedObservedSha =
        livePr?.head_changed &&
        livePr.observed_head_sha !== null &&
        currentBoundSha !== null &&
        livePr.bound_head_sha === currentBoundSha &&
        livePr.observed_head_sha !== currentBoundSha
          ? livePr.observed_head_sha
          : null
      const checkOptions = activeDecision.options ?? []
      const validatedRec = resolveValidatedRecommendedOption({
        sanitizedLegacy: false,
        options: checkOptions,
        requestInputDigest: activeDecision.input_digest,
        requestSuggestedOptionId: activeDecision.suggested_option_id,
        proposalRecommendation: textOf(prop?.payload?.recommendation),
        proposalOptionId:
          textOf(prop?.payload?.answer_option_id) ?? textOf(prop?.payload?.recommended_option_id),
        proposalRationale: textOf(prop?.payload?.rationale),
        proposalInputDigest: textOf(prop?.payload?.input_digest) ?? textOf(prop?.input_digest),
        fallbackSummary: tianwenNote,
      })
      gate = {
        kind: 'managed_decision',
        requestId: activeDecision.id,
        revision: activeDecision.revision,
        actionCategory: activeDecision.action_category,
        ...(updatedObservedSha === null ? {} : { observedHeadSha: updatedObservedSha }),
        question: activeDecision.question,
        suggestedOptionId: validatedRec?.option_id ?? null,
        options: checkOptions,
        tianwenNote,
        tianwenDetail,
        cliCommands: [
          ...(updatedObservedSha !== null
            ? [
                `pnpm keel managed ticket-pr-decide ${ticket.id} --decision adopt_head --head-sha ${updatedObservedSha}`,
              ]
            : []),
          `pnpm keel managed action-check-reobserve --target ${targetIdForCli} --request ${activeDecision.id} --revision ${activeDecision.revision} --option option-1`,
        ],
      }
    } else {
      const sanitizedLegacy = isInternalSupervisoryMenuOptions(activeDecision.options ?? [])
        ? buildCleanOwnerEscalationSpec({
            currentActionCategory: activeDecision.action_category,
            currentQuestion: activeDecision.question,
            operatorSummary: tianwenNote,
            rationale: tianwenDetail,
          })
        : null
      const sanitizedDecision: DecisionRequestRecord =
        sanitizedLegacy === null
          ? activeDecision
          : {
              ...activeDecision,
              question: sanitizedLegacy.question,
              action_category: sanitizedLegacy.actionCategory,
              options: projectLegacySupervisoryOwnerOptions(
                activeDecision.options ?? [],
                sanitizedLegacy,
              ),
            }
      const scopePresentation = resolveScopeDecisionPresentation(sanitizedDecision, ticket, node)
      const alignedTianwenNote =
        tianwenNote === null
          ? null
          : alignOwnerQuestion(
              tianwenNote,
              scopePresentation.options.map((opt) => opt.text ?? opt.label ?? ''),
            )
      const validatedRec = resolveValidatedRecommendedOption({
        sanitizedLegacy: sanitizedLegacy !== null,
        options: scopePresentation.options,
        requestInputDigest: sanitizedDecision.input_digest,
        requestSuggestedOptionId: sanitizedDecision.suggested_option_id,
        proposalRecommendation: textOf(prop?.payload?.recommendation),
        proposalOptionId:
          textOf(prop?.payload?.answer_option_id) ?? textOf(prop?.payload?.recommended_option_id),
        proposalRationale: textOf(prop?.payload?.rationale),
        proposalInputDigest: textOf(prop?.payload?.input_digest) ?? textOf(prop?.input_digest),
        fallbackSummary: tianwenNote,
      })
      const impactView = buildGateImpactView(sanitizedDecision.impact)
      const mustStopGate =
        ticket.last_error === 'MUST_STOP' || ticket.last_error === 'UNAUTHORIZED_ACTION'
      const reqEligibility = evaluateDecisionGateEligibility(
        sanitizedDecision,
        impactView.affectedResources,
        mustStopGate,
        ticket.protected_paths ?? null,
      )
      const extIssueRef = node?.workflow_external_issue ?? node?.external_issue ?? null
      const livePr = readLivePrObservation(ticket.handoff)
      const currentBoundSha = latestCt?.head_sha ?? textOf(ticket.handoff?.head_sha)
      const updatedObservedSha =
        livePr?.head_changed &&
        livePr.observed_head_sha !== null &&
        currentBoundSha !== null &&
        livePr.bound_head_sha === currentBoundSha &&
        livePr.observed_head_sha !== currentBoundSha
          ? livePr.observed_head_sha
          : null
      gate = {
        kind: 'managed_decision',
        requestId: sanitizedDecision.id,
        revision: sanitizedDecision.revision,
        decisionKey: sanitizedDecision.decision_key,
        decisionKind: sanitizedDecision.kind,
        decisionKindLabel: decisionKindLabel(sanitizedDecision.kind),
        actionCategory: sanitizedDecision.action_category,
        actionCategoryLabel: actionCategoryLabel(sanitizedDecision.action_category),
        impact: impactView,
        promotable: reqEligibility.promotable,
        unpromotableReason: reqEligibility.reason,
        outreach: computeGateOutreach(data, sanitizedDecision.id, extIssueRef),
        ...(updatedObservedSha === null ? {} : { observedHeadSha: updatedObservedSha }),
        question: sanitizedDecision.question,
        suggestedOptionId: validatedRec?.option_id ?? null,
        options: enrichDecisionOptionsForGate(
          scopePresentation.options,
          mustStopGate,
          sanitizedDecision.action_category,
        ),
        tianwenNote: alignedTianwenNote,
        tianwenDetail,
        scopeGuidance: scopePresentation.guidance,
        redlineEvidence,
        cliCommands: [
          ...(updatedObservedSha !== null
            ? [
                `pnpm keel managed ticket-pr-decide ${ticket.id} --decision adopt_head --head-sha ${updatedObservedSha}`,
              ]
            : []),
          `pnpm keel managed ticket-answer ${sanitizedDecision.id} --revision ${sanitizedDecision.revision} --option <option_id>`,
          ...scopePresentation.commands,
        ],
      }
    }
  } else if (
    activeDecision &&
    ['OPEN', 'PROCESSING', 'RESOLVED'].includes(activeDecision.status) &&
    !isTerminal &&
    ticket.status !== 'MERGING' &&
    activeDecision.action_category !== 'check_reobservation' &&
    activeDecision.action_category !== 'supervisor_recovery' &&
    !isInternalSupervisoryMenuOptions(activeDecision.options ?? []) &&
    !activeDecision.action_category?.startsWith('merge_pr.')
  ) {
    const overrideProp = propByReqRev.get(`${activeDecision.id}:${activeDecision.revision}`)
    const overrideOptions = activeDecision.options ?? []
    const overrideRec = resolveValidatedRecommendedOption({
      sanitizedLegacy: false,
      options: overrideOptions,
      requestInputDigest: activeDecision.input_digest,
      requestSuggestedOptionId: activeDecision.suggested_option_id,
      proposalRecommendation: textOf(overrideProp?.payload?.recommendation),
      proposalOptionId:
        textOf(overrideProp?.payload?.answer_option_id) ??
        textOf(overrideProp?.payload?.recommended_option_id),
      proposalRationale: textOf(overrideProp?.payload?.rationale),
      proposalInputDigest:
        textOf(overrideProp?.payload?.input_digest) ?? textOf(overrideProp?.input_digest),
    })
    const overrideImpactView = buildGateImpactView(activeDecision.impact)
    const overrideMustStop =
      ticket.last_error === 'MUST_STOP' || ticket.last_error === 'UNAUTHORIZED_ACTION'
    const overrideEligibility = evaluateDecisionGateEligibility(
      activeDecision,
      overrideImpactView.affectedResources,
      overrideMustStop,
      ticket.protected_paths ?? null,
    )
    const willInterruptRunning = ticket.status === 'RUNNING' || hasInflightOutbox
    gate = {
      kind: 'managed_override',
      requestId: activeDecision.id,
      revision: activeDecision.revision,
      decisionKey: activeDecision.decision_key,
      decisionKind: activeDecision.kind,
      decisionKindLabel: decisionKindLabel(activeDecision.kind),
      actionCategory: activeDecision.action_category,
      actionCategoryLabel: actionCategoryLabel(activeDecision.action_category),
      impact: overrideImpactView,
      isDestructive: willInterruptRunning,
      impactWarning: willInterruptRunning
        ? '当前任务正在运行中，覆盖决定将中止本轮执行并按你的新方案重新推进。'
        : null,
      promotable: overrideEligibility.promotable,
      unpromotableReason: overrideEligibility.reason,
      question: activeDecision.question,
      suggestedOptionId: overrideRec?.option_id ?? null,
      options: enrichDecisionOptionsForGate(
        overrideOptions,
        overrideMustStop,
        activeDecision.action_category,
      ),
      cliCommands: [
        `pnpm keel managed ticket-override ${activeDecision.id} --revision ${activeDecision.revision} --option <option_id> --reason "<原因>"`,
      ],
    }
  }

  const parsedReq = node?.workflow_request
    ? parseWorkflowRequest(node.workflow_request, cleanTicketTitle)
    : null
  const hasAcceptance = Boolean(node?.acceptance && node.acceptance.length > 0)
  const acceptanceList = node?.acceptance ?? []
  const acceptanceMarkdown = hasAcceptance
    ? acceptanceList.length === 1
      ? String(acceptanceList[0])
      : acceptanceList.map((item) => `- ${String(item)}`).join('\n')
    : null
  const objectiveText = hasAcceptance
    ? (acceptanceMarkdown ?? cleanTicketTitle)
    : (parsedReq?.body ?? cleanTicketTitle)
  const objectiveMarkdown = hasAcceptance ? acceptanceMarkdown : (parsedReq?.body ?? null)
  const issueBodyMarkdown = hasAcceptance ? (parsedReq?.body ?? null) : null
  const rawExternalIssue = node?.workflow_external_issue ?? node?.external_issue ?? null
  const derivedIssue = deriveExternalIssueUrl(ticket.repo, rawExternalIssue)
  const sourceUrl =
    safeHttpUrl(parsedReq?.sourceUrl) ?? parsedReq?.sourceUrl ?? derivedIssue.sourceUrl
  const sourceIssueLabel =
    extractIssueRefNumber(rawExternalIssue ?? sourceUrl) ?? derivedIssue.sourceIssueLabel
  const latestResolutionSummary = buildLatestResolutionSummary(
    data,
    statusLabel,
    decisions,
    resByReqRev,
  )

  const specSupplements: SpecSupplementItem[] = (data.specSupplements ?? []).map((sup) => ({
    id: sup.id,
    authorLogin: sup.author_login,
    sourceLabel:
      sup.source_kind === 'issue_body_edit'
        ? `原 Issue 修订 v${sup.revision ?? 1}`
        : `维护者补充评论${sup.comment_id ? ` #${sup.comment_id}` : ''}`,
    phaseLabel:
      sup.phase_applied === 'post_pr_rework'
        ? 'PR 阶段采纳'
        : sup.phase_applied === 'pre_pr'
          ? '开发中采纳'
          : '接单时采纳',
    body: sup.body,
    appliedAt: isoText(sup.applied_at) ?? '',
  }))

  const diffPatches: { label: string; patch: string }[] = []
  for (const st of stages) {
    const resultDiff = st.result?.diff_collected as Record<string, unknown> | undefined
    const evidenceDiff = st.evidence?.diff_collected as Record<string, unknown> | undefined
    const patch =
      typeof st.evidence?.patch === 'string'
        ? st.evidence.patch
        : typeof st.result?.patch === 'string'
          ? st.result.patch
          : typeof evidenceDiff?.patch === 'string'
            ? evidenceDiff.patch
            : typeof resultDiff?.patch === 'string'
              ? resultDiff.patch
              : null
    if (patch) diffPatches.push({ label: `${stageDisplayName(st.stage)} #${st.attempt}`, patch })
  }

  const costSummary = summarizeStagesCost(stages)
  const chatMessages = buildTicketChatMessages(data, meta)
  const displayBranch =
    prGovernance?.headBranch && prGovernance.baseBranch
      ? `${prGovernance.headBranch} → ${prGovernance.baseBranch}`
      : (prGovernance?.headBranch ?? ticket.worktree_path)

  return {
    kind: 'ticket',
    title,
    subtitle: `任务编号 ${ticket.ticket_id}`,
    statusLabel,
    statusTone: bannerTone,
    phaseLabel,
    attemptLabel,
    reworkLabel,
    modeLabel: `目标：${completionTargetLabel(effectiveTarget)}`,
    steps,
    objectiveText,
    objectiveMarkdown,
    issueBodyMarkdown,
    ...(specSupplements.length > 0 ? { specSupplements } : {}),
    sourceUrl,
    sourceIssueLabel,
    timeline: groupedTimeline,
    chatMessages,
    relations,
    prs,
    diffPatches,
    inspector: {
      headerTitle:
        nextStep.kind === 'waiting_human'
          ? redlineEvidence
            ? '红线门禁拍板'
            : '等待你的决定'
          : '进展与下一步',
      bannerTone,
      bannerTitle,
      currentActionText,
      nextStep,
      liveness: ticketLivenessWithLabels,
      summaryText,
      candidateCommit: shortSha(candidateCommit),
      latestToolEvent: latestToolEv?.summary ?? null,
      latestEventId: latestToolEv?.id ?? latestBusinessEv?.id ?? null,
      workBranch: displayBranch,
      worktreePath: ticket.worktree_path,
      costSummary,
      prGovernance,
      redlineEvidence,
      dialogueTitle:
        gate?.kind === 'managed_pr_decision'
          ? redlineEvidence
            ? '红线与 PR 合并拍板'
            : 'PR 合并裁决'
          : gate?.kind === 'managed_decision'
            ? '人工裁决'
            : '决策与协作记录',
      dialogueHint:
        gate?.kind === 'managed_pr_decision'
          ? gate.headSha
            ? '当前 PR 触发门禁需你拍板；批准后系统将绑定该提交 SHA 自动执行合并。'
            : '当前决策缺少对应的 PR 提交证据，暂时无法提交。'
          : gate?.kind === 'managed_decision'
            ? '当前正在等待人工裁决，选择选项后即可提交并推进阶段。'
            : gate?.kind === 'managed_override'
              ? tianwenProcessing
                ? '天问正在分析当前请求；如需主动接管，可点击「人工覆盖」并说明理由。'
                : '可手动修改已提交的决定，并记录修改理由。'
              : isTerminal
                ? '当前任务已结束，仅展示历史决策与协作记录。'
                : '当前无需人工介入；系统正在后台自动推进。',
      dialogueMessages,
      gate,
      latestResolutionSummary,
      canPause: !isTerminal && ticket.status !== 'PAUSED' && ticket.status !== 'PR_CHECKS_FAILED',
      canResume: ticket.status === 'PAUSED' && !hasBoundPr,
      canCancel: !isTerminal,
      logsPayload: {
        ticket,
        stages,
        events,
        decisions,
        checkTargets,
        checkObservations: data.checkObservations ?? [],
        prReviewRevisions: data.prReviewRevisions ?? [],
        evidence: data.evidence,
      },
    },
  }
}

/** 计算父工作流（含未拆出子任务的规划阶段）控制台详情视图模型。 */
export function projectWorkflowFallbackViewModel(
  data: WorkflowDetailInput,
  meta?: ConsoleMeta | null,
): WorkspaceDetailModel {
  const wf = data.workflow
  const nodes = data.nodes ?? []
  const parsed = parseWorkflowRequest(wf.request, '托管工作流')
  const derivedWfIssue = deriveExternalIssueUrl(wf.repo, wf.external_issue)
  const ref = extractIssueRefNumber(wf.external_issue) ?? `WF-${shortId(wf.id)}`
  const title = `${ref} ${parsed.title}`.trim()

  const isDone = wf.status === 'DONE' || wf.status === 'ARCHIVED'
  const isBad = wf.status === 'FAILED' || wf.status === 'CANCELLED'
  const statusLabel = humanStatusLabel(wf.status, meta)

  const graphVersion = Number(data.graph?.version ?? wf.current_graph_version ?? 0)
  const hasGraphVersion = graphVersion > 0
  const isGraphCommitted = data.graph ? data.graph.status === 'COMMITTED' : hasGraphVersion
  const isWaiting =
    wf.status === 'PAUSED' || wf.status === 'WAITING_HUMAN' || Number(wf.waiting_human ?? 0) > 0
  const activeOrError: StepperNode['status'] =
    wf.status === 'CANCELLED'
      ? 'cancelled'
      : wf.status === 'FAILED'
        ? 'failed'
        : wf.status === 'PAUSED'
          ? 'paused'
          : isWaiting
            ? 'waiting'
            : 'active'

  const steps: StepperNode[] = [
    { key: 'plan', label: '计划', status: isDone || isGraphCommitted ? 'done' : activeOrError },
    {
      key: 'execute',
      label: '开发',
      status: isDone ? 'done' : isGraphCommitted ? activeOrError : 'pending',
    },
    { key: 'verify', label: '验证', status: isDone ? 'done' : 'pending' },
    { key: 'review', label: '评审', status: isDone ? 'done' : 'pending' },
    { key: 'land', label: '交付', status: isDone ? 'done' : 'pending' },
  ]

  const timeline: TimelineEntry[] = nodes.map((n, idx) => {
    const nodeTarget = n.ticket_completion_target ?? wf.completion_target ?? null
    return {
      id: `wf-n-${n.id ?? idx}`,
      timeIso:
        isoText(n.activity_at) ??
        isoText(n.updated_at) ??
        isoText(wf.updated_at) ??
        isoText(wf.created_at) ??
        '',
      actorName: n.ticket_id ?? n.node_key ?? '子任务',
      actorKind: 'system',
      tagLabel: '子任务',
      summary: `${n.ticket_title ?? n.node_key ?? ''}（${humanStatusLabel(n.ticket_status ?? n.status ?? 'PENDING', meta, { completionTarget: nodeTarget })}）`,
      isToolEvent: false,
      rawType: String(n.ticket_status ?? n.status ?? 'PENDING'),
    }
  })

  const wfTone: StatusTone = statusToneOf(wf.status, {
    needsHuman: Number(wf.waiting_human ?? 0) > 0,
  })
  const retryEligibility = evaluateWorkflowRetry(wf, nodes)
  const canRetryWorkflow = retryEligibility.canRetry
  const errorDetail = wf.last_error ? humanizeStatusPrefix(wf.last_error) : null

  const nextStep: NextStepModel = isDone
    ? { kind: 'done', title: '流程已完成', detail: null, href: null, linkLabel: null }
    : isBad
      ? {
          kind: wf.status === 'CANCELLED' ? 'cancelled' : 'failed',
          title:
            wf.status === 'CANCELLED'
              ? '已取消，无后续自动动作'
              : !isGraphCommitted
                ? '计划制定失败'
                : '执行已失败',
          detail: errorDetail,
          href: null,
          linkLabel: null,
        }
      : canRetryWorkflow
        ? {
            kind: 'paused',
            title: '已暂停，可一键重试',
            detail:
              errorDetail ??
              (!isGraphCommitted
                ? '计划尚未完成，可点击下方按钮重新尝试制定计划。'
                : '存在失败或待重试子任务，可一键重试恢复执行。'),
            href: null,
            linkLabel: null,
            inlineAction: { kind: 'retry_workflow', label: '重试工作流', targetId: wf.id },
          }
        : wf.status === 'ROUTING'
          ? {
              kind: 'running',
              title: '正在分析需求并制定计划',
              detail: '计划完成后将自动拆分任务并进入开发阶段。',
              href: null,
              linkLabel: null,
            }
          : wf.status === 'READY'
            ? {
                kind: 'running',
                title: isGraphCommitted ? '计划已就绪，等待进入开发' : '排队等待制定计划',
                detail: isGraphCommitted
                  ? '正在准备开发任务，就绪后将自动开始执行。'
                  : '已进入队列，等待系统自动分析需求并制定计划。',
                href: null,
                linkLabel: null,
              }
            : wf.status === 'RUNNING'
              ? {
                  kind: 'running',
                  title: isGraphCommitted ? '正在推进开发任务' : '正在制定计划',
                  detail: isGraphCommitted
                    ? '可在顶部切换「工作流」查看子任务依赖与整体进展。'
                    : '计划完成后将自动拆分任务并进入开发阶段。',
                  href: null,
                  linkLabel: null,
                }
              : wf.status === 'WAITING_HUMAN' || Number(wf.waiting_human ?? 0) > 0
                ? {
                    kind: 'waiting_human',
                    title: '等待你确认后继续',
                    detail: '请前往顶部「工作流」或对应子任务查看待处理事项。',
                    href: null,
                    linkLabel: null,
                  }
                : wf.status === 'PAUSED'
                  ? {
                      kind: 'paused',
                      title: '已暂停',
                      detail:
                        retryEligibility.blockReason ??
                        errorDetail ??
                        '当前已暂停，暂不可自动重试。',
                      href: null,
                      linkLabel: null,
                    }
                  : {
                      kind: 'none',
                      title: '当前状态保持观测',
                      detail: `当前处于 ${statusLabel}，暂无需人工操作。`,
                      href: null,
                      linkLabel: null,
                    }

  return {
    kind: 'workflow',
    title,
    subtitle: wf.baseline_commit ? `基线 ${shortSha(wf.baseline_commit)}` : '计划阶段',
    statusLabel,
    statusTone: wfTone,
    phaseLabel: isDone
      ? '流程已完成'
      : isBad
        ? !isGraphCommitted
          ? '结束于 计划'
          : '结束于 开发'
        : !isGraphCommitted
          ? '当前阶段：计划'
          : '当前阶段：开发',
    attemptLabel: wf.run_count ? `共 ${wf.run_count} 轮执行` : null,
    reworkLabel: null,
    modeLabel: hasGraphVersion ? `计划 v${graphVersion}` : null,
    steps,
    objectiveText: parsed.body ?? '正在拆解任务并生成执行计划',
    objectiveMarkdown: parsed.body,
    issueBodyMarkdown: null,
    sourceUrl: safeHttpUrl(parsed.sourceUrl) ?? parsed.sourceUrl ?? derivedWfIssue.sourceUrl,
    sourceIssueLabel:
      extractIssueRefNumber(wf.external_issue ?? parsed.sourceUrl) ??
      derivedWfIssue.sourceIssueLabel,
    timeline,
    chatMessages: buildWorkflowChatMessages(data, meta),
    relations: [],
    prs: [],
    diffPatches: [],
    inspector: {
      headerTitle: nextStep.kind === 'waiting_human' ? '等待你的决定' : '进展与下一步',
      bannerTone: wfTone,
      bannerTitle: statusLabel,
      currentActionText:
        errorDetail ??
        (nodes.length > 0
          ? `交付目标：${completionTargetLabel(wf.completion_target)}，共 ${nodes.length} 个子任务`
          : `交付目标：${completionTargetLabel(wf.completion_target)}，尚未拆分出子任务`),
      nextStep,
      summaryText:
        nodes.length > 0
          ? `已拆分为 ${nodes.length} 个子任务。`
          : '尚未拆分出可执行子任务，正在等待需求拆解与计划生成。',
      candidateCommit: shortSha(wf.baseline_commit),
      latestToolEvent: null,
      latestEventId: null,
      workBranch: null,
      costSummary: null,
      dialogueTitle: '编排概览',
      dialogueHint: '可在顶部切换「工作流」查看完整子任务依赖与执行记录。',
      dialogueMessages: [],
      gate: null,
      canPause: false,
      canResume: false,
      canCancel: false,
      logsPayload: data,
    },
  }
}

// 仅展示已观测事实；时间倒数来自记录的控制策略，不触发任何状态转移。
export function modelCallSummary(
  payload: Record<string, unknown> | null | undefined,
  nowMs: number,
): string | null {
  const call = payload?.modelCall
  if (!call || typeof call !== 'object' || Array.isArray(call)) return null
  const c = call as Record<string, unknown>
  if (typeof c.streamStartedAt !== 'string') return null
  if (c.phase === 'complete') return '最近一次模型输出流已结束。'
  if (c.phase === 'abandoned') return '最近一次模型输出流已关闭，未获得完整结束信号。'
  if (c.phase !== 'open' && c.phase !== 'output') return null
  const seen = typeof c.lastOutputAt === 'string'
  const at = Date.parse(seen ? String(c.lastOutputAt) : c.streamStartedAt)
  if (!Number.isFinite(at)) return null
  const age = Math.max(0, nowMs - at)
  const duration = (ms: number) =>
    ms < 60000 ? `${Math.floor(ms / 1000)} 秒` : `${Math.floor(ms / 60000)} 分钟`
  const count =
    typeof c.outputTokens === 'number' ? `原生计数 ${c.outputTokens} token` : 'token 数未上报'
  const stop = payload?.modelSilenceLimitMs
  const next =
    typeof stop !== 'number'
      ? '无足量同类样本，按任务期限兜底'
      : stop > age
        ? `距静默复核 ${duration(stop - age)}`
        : '已到静默复核时间，等待控制面处理'
  return `最近一次模型调用：${seen ? '距最近记录的输出' : '已见流开始、尚未观测到输出'} ${duration(age)}；${count}；${next}。`
}
