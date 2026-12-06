import type {
  CheckTargetRecord,
  ConsoleMeta,
  DecisionOption,
  DecisionRequestRecord,
  TicketDetailResponse,
  TicketStageRecord,
  WorkflowDetailResponse,
  WorkflowNodeSummary,
} from '../types.js'
import {
  evaluateLiveness,
  extractIssueRefNumber,
  fmtClock,
  fmtCost,
  fmtDurationMs,
  shortId,
  shortSha,
} from './format.js'
import { receiptFromStage, type StageReceipt, stageRecoveryAction } from './stageReceipt.js'
import {
  humanizeStatusPrefix,
  humanStatusLabel,
  type StatusTone,
  statusToneOf,
} from './statusText.js'
import {
  buildTicketChatMessages,
  buildWorkflowChatMessages,
  type TeamChatMessage,
} from './teamChat.js'
import type { TimelineCheck, TimelineFact, TimelineTechnicalField } from './timelineFacts.js'
import { enrichTimelineDetails, mergeAttemptStarts } from './timelineFacts.js'
import { parseWorkflowRequest, workflowDisplayTitle } from './workflowRequest.js'
import { completionTargetLabel, evaluateWorkflowRetry } from './workflowView.js'

export interface StepperNode {
  readonly key: string
  readonly label: string
  readonly status: 'done' | 'active' | 'pending' | 'failed' | 'waiting'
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
  /** 该节点所属阶段最近一次可展示的收据；运行中为仅有状态的无结论收据。 */
  readonly stageReceipt?: StageReceipt | null
}

export interface TimelineDayGroup {
  readonly key: string
  readonly label: string
  readonly entries: readonly TimelineEntry[]
}

/**
 * 同一 stageId 的 ManagedTicketProgress 合并成一个运行块。
 * 没有 stageId 的事件无法可靠归并，保留为单条，避免误吞关键信息。
 */
const PROGRESS_KIND_LABELS: Readonly<Record<string, string>> = {
  session: '会话',
  message_update: '进度',
  heartbeat: '心跳',
  tool_execution_start: '工具开始',
  tool_execution_end: '工具结束',
  tool_execution_update: '工具更新',
  turn_end: '回合结束',
}

export function collapseTimelineProgress(entries: readonly TimelineEntry[]): TimelineEntry[] {
  const out: TimelineEntry[] = []
  const runs = new Map<
    string,
    {
      entry: TimelineEntry
      run: {
        stageId: string
        stage: string
        attempt: number | null
        count: number
        firstIso: string
        lastIso: string
        kindCounts: Record<string, number>
        readableMessages: TimelineEntry[]
        messages: TimelineEntry[]
      }
    }
  >()

  for (const entry of entries) {
    if (entry.rawType !== 'ManagedTicketProgress') {
      out.push(entry)
      continue
    }
    const p = entry.payload ?? {}
    const stageId = typeof p.stageId === 'string' ? p.stageId : null
    if (!stageId) {
      out.push(entry)
      continue
    }
    const stage = typeof p.stage === 'string' ? p.stage : 'execute'
    const attempt =
      typeof p.attempt === 'number'
        ? p.attempt
        : typeof p.attempt === 'string' && Number.isFinite(Number(p.attempt))
          ? Number(p.attempt)
          : null
    let bucket = runs.get(stageId)
    if (!bucket) {
      const run = {
        stageId,
        stage,
        attempt,
        count: 0,
        firstIso: entry.timeIso,
        lastIso: entry.timeIso,
        kindCounts: {} as Record<string, number>,
        readableMessages: [] as TimelineEntry[],
        messages: [] as TimelineEntry[],
      }
      const actor = stageActorLabel(stage)
      const runEntry: TimelineEntry = {
        id: `run-${stageId}`,
        timeIso: entry.timeIso,
        actorName: actor.name,
        actorKind: actor.kind,
        tagLabel: '运行',
        summary: '',
        isToolEvent: true,
        rawType: 'ManagedTicketProgress',
        payload: {},
        run,
      }
      bucket = { entry: runEntry, run }
      runs.set(stageId, bucket)
      out.push(runEntry)
    }
    bucket.run.count += 1
    bucket.run.lastIso = entry.timeIso
    bucket.run.messages.push(entry)
    const kind = typeof p.kind === 'string' ? p.kind : 'progress'
    bucket.run.kindCounts[kind] = (bucket.run.kindCounts[kind] ?? 0) + 1
    const hasText = ['message', 'summary', 'reason'].some(
      (key) => typeof p[key] === 'string' && String(p[key]).trim(),
    )
    if (hasText) bucket.run.readableMessages.push(entry)

    const durationMs = Date.parse(bucket.run.lastIso) - Date.parse(bucket.run.firstIso)
    const durationLabel =
      Number.isFinite(durationMs) && durationMs > 0 ? fmtDurationMs(durationMs) : null
    const kindSummary = Object.entries(bucket.run.kindCounts)
      .map(([kindKey, count]) => `${PROGRESS_KIND_LABELS[kindKey] ?? kindKey} ${count}`)
      .join(' · ')
    const summary = `${stageDisplayName(stage)}执行${
      durationLabel ? ` · ${durationLabel}` : ''
    } · ${bucket.run.count} 条进展`
    const facts: TimelineFact[] = [
      {
        label: '时段',
        value: `${fmtClock(bucket.run.firstIso)}–${fmtClock(bucket.run.lastIso)}`,
      },
    ]
    if (durationLabel) facts.push({ label: '持续', value: durationLabel })
    facts.push({ label: '进展', value: `${bucket.run.count} 条` })
    if (kindSummary) facts.push({ label: '构成', value: kindSummary })
    if (bucket.run.readableMessages.length === 0) {
      facts.push({ label: '可读消息', value: '无，全部为运行信号' })
    }
    const mutableEntry = bucket.entry as {
      summary: string
      payload?: Record<string, unknown>
      facts?: readonly TimelineFact[]
      techFields?: readonly TimelineTechnicalField[]
      techRaw?: Record<string, unknown>
    }
    mutableEntry.summary = summary
    mutableEntry.facts = facts
    mutableEntry.payload = {
      stageId,
      stage,
      attempt: bucket.run.attempt,
      count: bucket.run.count,
      firstIso: bucket.run.firstIso,
      lastIso: bucket.run.lastIso,
      kindCounts: bucket.run.kindCounts,
    }
    mutableEntry.techFields = [
      { label: '事件类型', value: '执行进展聚合' },
      { label: '阶段', value: stageDisplayName(stage) },
      {
        label: '尝试',
        value: bucket.run.attempt !== null ? `第 ${bucket.run.attempt} 次` : '未记录',
      },
      { label: '阶段 ID', value: shortId(stageId), mono: true, title: stageId },
      { label: '条数', value: String(bucket.run.count) },
      {
        label: '时段',
        value: `${fmtClock(bucket.run.firstIso)}–${fmtClock(bucket.run.lastIso)}`,
      },
      { label: '构成', value: kindSummary || '未记录' },
    ]
    mutableEntry.techRaw = mutableEntry.payload
  }
  return out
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

export interface ActiveDecisionGate {
  readonly kind: 'managed_decision' | 'managed_pr_decision' | 'managed_override'
  readonly requestId?: string
  readonly revision?: number
  readonly headSha?: string | null
  readonly prNumber?: number | null
  readonly question?: string
  readonly suggestedOptionId?: string | null
  readonly options: readonly DecisionOption[]
  readonly tianwenNote?: string | null
  readonly tianwenDetail?: string | null
  readonly scopeGuidance?: ScopeDecisionGuidance | null
  readonly cliCommands: readonly string[]
}

export interface NextStepInlineAction {
  readonly kind: 'reconcile_pr' | 'reobserve_checks' | 'retry_workflow'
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

export interface InspectorModel {
  readonly headerTitle: string
  readonly bannerTone: StatusTone
  readonly bannerTitle: string
  readonly currentActionText: string
  readonly nextStep: NextStepModel
  readonly summaryText: string
  readonly candidateCommit: string | null
  readonly latestToolEvent: string | null
  readonly latestEventId: string | null
  readonly workBranch: string | null
  readonly costSummary: string | null
  readonly dialogueTitle: string
  readonly dialogueHint: string
  readonly dialogueMessages: readonly DialogueMessage[]
  readonly gate: ActiveDecisionGate | null
  readonly canPause: boolean
  readonly canResume: boolean
  readonly canCancel: boolean
  readonly controlMode?: string | null
  readonly logsPayload: unknown
  readonly cliStatusCmd: string
  readonly cliTimelineCmd?: string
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
  readonly sourceUrl?: string | null
  readonly timeline: readonly TimelineEntry[]
  readonly chatMessages: readonly TeamChatMessage[]
  readonly inspector: InspectorModel
  readonly relations: readonly RelationPill[]
  readonly prs: readonly AssociatedPrItem[]
  readonly diffPatches: readonly { label: string; patch: string }[]
}

function stageDisplayName(stage: string): string {
  const map: Record<string, string> = {
    plan: '计划',
    execute: '开发',
    verify: '验证',
    review: '评审',
    land: '交付',
  }
  return map[stage] ?? stage
}

function stageActorLabel(stage: string | null | undefined): {
  name: string
  kind: TimelineEntry['actorKind']
} {
  if (stage === 'execute') return { name: '开发代理', kind: 'dev' }
  if (stage === 'verify') return { name: '验证代理', kind: 'verify' }
  if (stage === 'review') return { name: '评审代理', kind: 'review' }
  if (stage === 'land') return { name: '交付代理', kind: 'dev' }
  return { name: '执行代理', kind: 'system' }
}

/** 主行只显示人话；原始事件名只放进「技术详情」。 */
function managedEventSummary(
  type: string,
  stage: string | null | undefined,
  meta: ConsoleMeta | null | undefined,
  message?: string | null,
): string {
  if (
    message &&
    message !== type &&
    !/^(Managed|Legacy|SideEffect|Workflow)[A-Za-z]/.test(message)
  ) {
    return message
  }
  const label = meta?.managedEventLabels?.[type]
  if (label && label !== type && !/^(Managed|Legacy|SideEffect|Workflow)[A-Za-z]/.test(label)) {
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
    SideEffectApplied: '远端操作已完成',
  }
  if (type.startsWith('ManagedChecks')) return 'CI 检查进展'
  if (type.startsWith('ManagedAction')) return '远端操作进展'
  return map[type] ?? '状态已更新'
}

function summarizeStageResult(result: Record<string, unknown> | null): string | null {
  if (!result) return null
  if (typeof result.summary === 'string' && result.summary.trim()) return result.summary.trim()
  if (typeof result.reason === 'string' && result.reason.trim()) return result.reason.trim()
  const verify = result.verify as Record<string, unknown> | undefined
  if (verify && typeof verify.summary === 'string' && verify.summary.trim())
    return verify.summary.trim()
  const review = result.review as Record<string, unknown> | undefined
  if (review && typeof review.summary === 'string' && review.summary.trim())
    return review.summary.trim()
  const exec = result.execute as Record<string, unknown> | undefined
  if (exec && typeof exec.summary === 'string' && exec.summary.trim()) return exec.summary.trim()
  return null
}

const DISPOSITION_LABELS: Readonly<Record<string, string>> = {
  human_confirmed: '人工确认',
  delegated: '天问代决',
  owner_required: '升级人工',
  denied: '已拒绝',
}

const DECISION_KIND_LABELS: Readonly<Record<string, string>> = {
  blocker: '阻塞裁决',
  preference: '偏好确认',
  must_stop: '安全门禁',
  recovery: '恢复确认',
}

function summarizeStagesCost(stages: readonly TicketStageRecord[]): string | null {
  let totalCost = 0
  let hasCost = false
  let totalTokens = 0
  let hasTokens = false
  for (const st of stages) {
    const usage = st.usage
    if (!usage) continue
    const rawCost = Number(usage.cost_usd)
    if (Number.isFinite(rawCost) && rawCost > 0) {
      totalCost += rawCost
      hasCost = true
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
  if (hasCost) parts.push(fmtCost(totalCost))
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
    const bestMs = Date.parse(best.updated_at)
    const candMs = Date.parse(candidate.updated_at)
    if (Number.isFinite(candMs) && (!Number.isFinite(bestMs) || candMs > bestMs)) {
      best = candidate
    }
  }
  return best
}

const PR_DOWNGRADE_HANDOFF_KEYS = {
  'merge_pr.redline': 'redline_downgrade',
  'merge_pr.elevated_review': 'elevated_review_downgrade',
  'merge_pr.commit_policy': 'commit_policy_downgrade',
  'merge_pr.review_rework_limit': 'pr_review_limit_downgrade',
}

function resolvePrDecisionBinding(
  targets: readonly CheckTargetRecord[],
  handoff: TicketDetailResponse['ticket']['handoff'],
  decision: DecisionRequestRecord,
): Pick<CheckTargetRecord, 'head_sha' | 'pr_number'> | null {
  const isFullSha = (sha: unknown): sha is string =>
    typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha)

  // 与 resolveBoundPrForTask 一致，检查目标按 READY 优先、创建时间降序绑定。
  let bound: CheckTargetRecord | null = null
  for (const target of targets) {
    if (
      !bound ||
      (target.status === 'READY' && bound.status !== 'READY') ||
      ((target.status === 'READY') === (bound.status === 'READY') &&
        Date.parse(target.created_at) > Date.parse(bound.created_at))
    ) {
      bound = target
    }
  }
  if (bound) return isFullSha(bound.head_sha) ? bound : null
  if (!handoff) return null

  let legacyBinding: Pick<CheckTargetRecord, 'head_sha' | 'pr_number'> | null = null
  for (const [category, key] of Object.entries(PR_DOWNGRADE_HANDOFF_KEYS)) {
    const entry = handoff[key]
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const { head_sha, pr_number, decision_request_id } = entry as Record<string, unknown>
    if (!isFullSha(head_sha) || typeof pr_number !== 'number') continue
    if (decision_request_id === decision.id) return { head_sha, pr_number }
    if (decision_request_id == null && category === decision.action_category) {
      legacyBinding = { head_sha, pr_number }
    }
  }
  return legacyBinding
}

const SCOPE_EXPANSION_CATEGORY_RE = /(?:^|[._:/-])scope[._:/-]?expan/i
const SCOPE_EXPANSION_OPTION_RE =
  /(?:扩展|扩大|放宽|追加|新增|扩圈)[^\n]{0,32}(?:scope_paths|scope|受管范围|工作流范围|节点范围|路径范围|目录范围|白名单)|扩圈|(?:expand|widen|extend)[^\n]{0,32}scope/i
const NON_EXPAND_OPTION_PREFIX_RE =
  /^(?:不|拒绝|停止|取消|放弃|保持当前|仅在当前|deny|refuse|stop|cancel)/i

function isScopeExpansionOptionLabel(text: string): boolean {
  const normalized = text.trim()
  if (NON_EXPAND_OPTION_PREFIX_RE.test(normalized)) return false
  return SCOPE_EXPANSION_OPTION_RE.test(normalized)
}

function scopeAllowsClient(scope: string, path: string): boolean {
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
  ticket: TicketDetailResponse['ticket'],
  node: TicketDetailResponse['node'],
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
      ? candidateResources.filter((p) => !workflowScopes.some((ws) => scopeAllowsClient(ws, p)))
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
        ? `请求路径 [${inferredOutside.join(', ')}] 超出外层 workflow.scope_paths (${currentWfText})`
        : '当前扩圈请求未落入外层 workflow.scope_paths 可扩展范围'
    return {
      options: safeOptions,
      guidance: {
        tone: 'warning',
        title: '外层工作流范围限制，无法在此直接扩圈',
        detail: `${outsideText}，已隐藏无法兑现的直接扩圈选项。请停止当前工单，放宽仓库默认范围并取消后重派：`,
        commands,
      },
      commands,
    }
  }

  return {
    options: decision.options ?? [],
    guidance: {
      tone: 'info',
      title: '受控节点扩圈（在工作流允许范围内）',
      detail:
        '选择「批准将当前节点 scope_paths 扩展至 … 并继续执行」并提交后，控制面将先校验并写入扩圈记录，再自动重新派发执行。',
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
  // 若该次失败已经生成并结算过 check_reobservation 决策（例如选了「停止并保留失败状态」），不再显示必报 409 的按钮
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
  if (opts.reverificationScheduled) return 'active'
  if (opts.tianwenProcessing) return 'active'
  if (
    ticketStatus === 'FAILED' ||
    ticketStatus === 'CANCELLED' ||
    ticketStatus === 'PR_CHECKS_FAILED' ||
    opts.latestStageStatus === 'FAILED'
  ) {
    return 'failed'
  }
  if (ticketStatus === 'WAITING_HUMAN' || ticketStatus === 'PAUSED') return 'waiting'
  return 'active'
}

export function buildTicketViewModel(
  data: TicketDetailResponse,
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
  const reverificationScheduled =
    ticket.status === 'READY' &&
    ticket.current_stage === 'verify' &&
    latestStage?.stage === 'verify' &&
    latestStage.status === 'FAILED' &&
    stageRecoveryAction(latestStage) === 'reverify'

  const latestByStage = new Map<string, TicketStageRecord>()
  for (const record of stages) {
    const current = latestByStage.get(record.stage)
    if (!current || record.attempt >= current.attempt) latestByStage.set(record.stage, record)
  }

  const steps: StepperNode[] = [
    { key: 'plan', label: '计划', status: 'done' },
    ...stageOrder.map((st, idx) => {
      const status = managedStepStatus(idx, curStageIdx >= 0 ? curStageIdx : 0, ticket.status, {
        isCompleted,
        latestStageStatus: latestStage?.stage === st ? latestStage.status : null,
        tianwenProcessing,
        reverificationScheduled: reverificationScheduled && st === 'verify',
        effectiveTarget,
      })
      return {
        key: st,
        label: stageDisplayName(st),
        status,
      }
    }),
  ]

  // 关系与依赖（来自同工作流节点）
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

  // 关联 PR 与 Check 状态
  const prs: AssociatedPrItem[] = []
  for (const ct of checkTargets) {
    const tone: AssociatedPrItem['tone'] =
      ct.status === 'READY'
        ? 'ready'
        : ct.status === 'FAILED'
          ? 'failed'
          : ct.status === 'CHECKING'
            ? 'checking'
            : 'pending'
    const statusText =
      ct.status === 'READY'
        ? 'CI 检查已通过'
        : ct.status === 'FAILED'
          ? 'CI 检查失败'
          : ct.status === 'CHECKING'
            ? '评审中 · CI 检查中'
            : '评审中 · CI 未完成'
    prs.push({
      id: ct.id,
      title: `PR #${ct.pr_number}`,
      statusText,
      url: ct.pr_url,
      tone,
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
              : `动作状态：${act.outbox_status ?? 'PENDING'}`,
          url: act.pr_url,
          tone:
            act.outbox_status === 'FAILED'
              ? 'failed'
              : act.outbox_status === 'SUCCEEDED'
                ? 'checking'
                : 'pending',
          headSha: act.head_sha,
        })
      }
    }
  }

  // 团队动态事件流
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
      const text = msg ?? `${stageDisplayName(stageStr)}阶段${kindLabel}`
      return {
        id: `ev-${ev.seq}`,
        timeIso: ev.occurred_at,
        actorName: '工具事件',
        actorKind: 'tool',
        tagLabel: '工具',
        summary: text,
        isToolEvent: true,
        rawType: ev.type,
        payload: attempt !== null ? { ...p, attempt } : p,
      }
    }
    if (ev.type === 'ManagedTicketAttemptStarted') {
      return {
        id: `ev-${ev.seq}`,
        timeIso: ev.occurred_at,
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
        timeIso: ev.occurred_at,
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
        timeIso: ev.occurred_at,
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
        timeIso: ev.occurred_at,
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
      ev.type === 'ManagedTicketPaused' ||
      ev.type === 'ManagedTicketResumed' ||
      ev.type === 'ManagedTicketCancelled'
    ) {
      return {
        id: `ev-${ev.seq}`,
        timeIso: ev.occurred_at,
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
        timeIso: ev.occurred_at,
        actorName: '工具事件',
        actorKind: 'tool',
        tagLabel: '工具',
        summary: managedEventSummary(ev.type, stageStr, meta, msg),
        isToolEvent: true,
        rawType: ev.type,
        payload: p,
      }
    }
    return {
      id: `ev-${ev.seq}`,
      timeIso: ev.occurred_at,
      actorName: '控制平面',
      actorKind: 'system',
      tagLabel: '状态',
      summary: managedEventSummary(ev.type, stageStr, meta, msg),
      isToolEvent: false,
      rawType: ev.type,
      payload: p,
    }
  })

  // 如果尚无事件，把 stage 记录补一条合成动态，避免空白感
  if (timeline.length === 0 && stages.length > 0) {
    for (const st of stages) {
      const actor = stageActorLabel(st.stage)
      timeline.push({
        id: `st-${st.id}`,
        timeIso: st.started_at,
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

  const describedTimeline = enrichTimelineDetails(timelineWithReceipts, stages)
  const mergedTimeline = mergeAttemptStarts(describedTimeline)
  const groupedTimeline = collapseTimelineProgress(mergedTimeline)

  // 右侧：当前步骤与对话
  const currentStageName = stageDisplayName(ticket.current_stage)
  const lastProgressEv = [...events].reverse().find((e) => e.type === 'ManagedTicketProgress')
  const lastProgressIso =
    (typeof lastProgressEv?.payload?.observedAt === 'string'
      ? lastProgressEv.payload.observedAt
      : lastProgressEv?.occurred_at) ?? null

  const liveness = evaluateLiveness(lastProgressIso, null, nowMs)
  const statusLabel = humanStatusLabel(ticket.status, meta, {
    completionTarget: effectiveTarget,
    decisionStatus: activeDecision?.status ?? null,
  })
  const phaseLabel = isTerminal
    ? `结束于 ${currentStageName}`
    : `当前阶段：${currentStageName}${tianwenProcessing ? ' · 天问处理中' : ''}`
  const attemptLabel = `第 ${ticket.attempts} 次尝试（上限 ${ticket.max_attempts}）`
  const prReworkCount = ticket.pr_rework_count ?? 0
  const reworkParts: string[] = []
  if (ticket.rework_count > 0) reworkParts.push(`返工 ${ticket.rework_count} 次`)
  if (prReworkCount > 0) reworkParts.push(`PR 返工 ${prReworkCount} 次`)
  const reworkLabel = reworkParts.length > 0 ? reworkParts.join(' · ') : null

  const bannerTone: StatusTone = statusToneOf(ticket.status, {
    needsHuman: ticket.status === 'WAITING_HUMAN' && activeDecision?.status === 'WAITING_HUMAN',
    decisionStatus: activeDecision?.status ?? null,
    completionTarget: effectiveTarget,
  })
  const bannerTitle = tianwenProcessing
    ? '天问正在处理当前决定'
    : ticket.status === 'RUNNING' && liveness.tone === 'stuck'
      ? `进行中 · ${liveness.label}`
      : statusLabel

  const latestToolEv = [...groupedTimeline].reverse().find((t) => t.isToolEvent)
  const latestBusinessEv =
    [...groupedTimeline].reverse().find((t) => !t.run) ?? [...groupedTimeline].reverse()[0] ?? null
  const candidateCommit =
    latestStage?.output_commit ??
    node?.output_commit ??
    latestStage?.input_commit ??
    ticket.baseline_commit

  const firstPr = prs[0] ?? null
  const prAction = actions.find((action) => action.pr_url)
  const prUrl = firstPr?.url ?? prAction?.pr_url ?? null
  const prStatusDetail = firstPr?.statusText ?? (prUrl ? 'PR 已创建，等待检查结果' : null)
  const hasBoundPr = checkTargets.length > 0
  const latestCt = latestCheckTarget(checkTargets)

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
      : {
          kind: 'done_no_pr',
          title: '已完成，PR 尚未创建',
          detail: '工作项已完成；当前没有关联 PR。需要对外交付时，请从 CLI 创建 PR。',
          href: null,
          linkLabel: null,
        }
  } else if (tianwenProcessing) {
    nextStep = {
      kind: 'running',
      title: '天问正在处理当前决定',
      detail: '系统正在分析已绑定版本的请求；如需主动接管，可使用人工覆盖。',
      href: null,
      linkLabel: null,
    }
  } else if (ticket.status === 'WAITING_HUMAN' || activeDecision?.status === 'WAITING_HUMAN') {
    nextStep = {
      kind: 'waiting_human',
      title: '等待你确认后继续',
      detail: activeDecision?.question ?? '请在下方选择一个选项后继续。',
      href: null,
      linkLabel: null,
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
          detail: '可点上方「恢复」交回 Agent 继续执行。',
          href: null,
          linkLabel: null,
        }
  } else if (ticket.status === 'RUNNING') {
    nextStep = {
      kind: 'running',
      title: `正在执行 ${currentStageName}`,
      detail:
        latestStage?.attempt != null
          ? `第 ${latestStage.attempt} 次尝试${liveness.tone === 'stuck' ? ` · ${liveness.label}` : ''}；当前只读，可暂停。`
          : '当前只读，可暂停。',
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
      detail: '正在等待 GitHub 必需的 CI 检查全部通过。',
      href: prUrl,
      linkLabel: prUrl ? '打开 PR' : null,
    }
  } else if (ticket.status === 'PR_READY' && effectiveTarget === 'merged') {
    nextStep = {
      kind: 'running',
      title: 'CI 已通过，等待自动合并',
      detail: '全部必需 CI 检查已通过，即将自动合并 PR。',
      href: prUrl,
      linkLabel: prUrl ? '打开 PR' : null,
    }
  } else if (ticket.status === 'MERGING') {
    nextStep = {
      kind: 'running',
      title: '正在自动合并 PR',
      detail: '已发起自动合并，正在等待远端完成。',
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
        '请查看 PR 失败检查详情后处理。',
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

  const summaryText =
    summarizeStageResult(latestStage?.result ?? null) ??
    (activeDecision
      ? `${DECISION_KIND_LABELS[activeDecision.kind] ?? '决策请求'}：${activeDecision.question}`
      : null) ??
    (lastProgressEv && typeof lastProgressEv.payload?.message === 'string'
      ? lastProgressEv.payload.message
      : `已执行 ${stages.length} 个阶段尝试${ticket.rework_count > 0 ? `，返工 ${ticket.rework_count} 次` : ''}。`)

  // 构建对话流：DecisionRequest 问题 -> 天问 Proposal -> DecisionResolution 人工/委托答复
  const dialogueMessages: DialogueMessage[] = []
  const propByReqRev = new Map<string, (typeof proposals)[number]>()
  for (const p of proposals) {
    propByReqRev.set(`${p.request_id}:${p.request_revision}`, p)
  }
  const resByReqRev = new Map<string, (typeof resolutions)[number]>()
  for (const r of resolutions) {
    resByReqRev.set(`${r.request_id}:${r.request_revision}`, r)
  }

  for (const dec of decisions) {
    dialogueMessages.push({
      id: `dec-q-${dec.id}-${dec.revision}`,
      sender: 'agent',
      senderLabel: `${currentStageName}代理`,
      timeIso: dec.created_at,
      text: dec.question,
      badge: `v${dec.revision}`,
    })
    const prop = propByReqRev.get(`${dec.id}:${dec.revision}`)
    if (prop) {
      const pPayload = prop.payload ?? {}
      const presentation = extractTianwenPresentation(pPayload)
      const tianwenText =
        presentation.summary ??
        (typeof pPayload.recommended_option_id === 'string'
          ? `建议选择：${pPayload.recommended_option_id}`
          : '已提交天问分析提案')
      dialogueMessages.push({
        id: `prop-${prop.id}`,
        sender: 'tianwen',
        senderLabel: '天问',
        timeIso: prop.created_at,
        text: tianwenText,
      })
    }
    const res = resByReqRev.get(`${dec.id}:${dec.revision}`)
    if (res) {
      const isHuman = res.disposition === 'human_confirmed' || res.actor?.type === 'human'
      dialogueMessages.push({
        id: `res-${res.id}`,
        sender: isHuman ? 'human' : 'tianwen',
        senderLabel: isHuman ? '我' : '天问（委托）',
        timeIso: res.resolved_at,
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
      gate = {
        kind: 'managed_pr_decision',
        requestId: activeDecision.id,
        revision: activeDecision.revision,
        headSha: prHeadSha,
        prNumber: binding?.pr_number ?? null,
        question: activeDecision.question,
        suggestedOptionId: null,
        options: prHeadSha
          ? [
              {
                id: 'approve',
                label: '批准合并当前 PR',
                consequence: `自动合并当前提交 ${prHeadSha.slice(0, 8)} 对应的 PR。`,
              },
              {
                id: 'rework',
                label: '带修改意见退回返工',
                consequence: '退回开发阶段按意见修改，并重新运行验证与代码评审（意见必填）。',
              },
              {
                id: 'reject',
                label: '否决并关闭 PR',
                consequence: '关闭远端 PR 并取消此任务，取消后不可恢复（理由必填）。',
              },
            ]
          : [],
        tianwenNote,
        tianwenDetail,
        cliCommands: prHeadSha
          ? [
              `pnpm keel managed ticket-pr-decide ${ticket.id} --decision approve --head-sha ${prHeadSha}`,
              `pnpm keel managed ticket-pr-decide ${ticket.id} --decision rework --head-sha ${prHeadSha} --feedback "<修改意见>"`,
            ]
          : [],
      }
    } else if (activeDecision.action_category === 'check_reobservation') {
      const targetIdForCli = latestCt?.id ?? '<target-id>'
      gate = {
        kind: 'managed_decision',
        requestId: activeDecision.id,
        revision: activeDecision.revision,
        question: activeDecision.question,
        suggestedOptionId: activeDecision.suggested_option_id ?? null,
        options: activeDecision.options ?? [],
        tianwenNote,
        tianwenDetail,
        cliCommands: [
          `pnpm keel managed action-check-reobserve --target ${targetIdForCli} --request ${activeDecision.id} --revision ${activeDecision.revision} --option option-1`,
        ],
      }
    } else {
      const scopePresentation = resolveScopeDecisionPresentation(activeDecision, ticket, node)
      gate = {
        kind: 'managed_decision',
        requestId: activeDecision.id,
        revision: activeDecision.revision,
        question: activeDecision.question,
        suggestedOptionId: activeDecision.suggested_option_id ?? null,
        options: scopePresentation.options,
        tianwenNote,
        tianwenDetail,
        scopeGuidance: scopePresentation.guidance,
        cliCommands: [
          `pnpm keel managed ticket-answer ${activeDecision.id} --revision ${activeDecision.revision} --option <option_id>`,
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
    !activeDecision.action_category?.startsWith('merge_pr.')
  ) {
    gate = {
      kind: 'managed_override',
      requestId: activeDecision.id,
      revision: activeDecision.revision,
      question: activeDecision.question,
      suggestedOptionId: activeDecision.suggested_option_id ?? null,
      options: activeDecision.options ?? [],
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
  const sourceUrl = parsedReq?.sourceUrl ?? null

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
    if (patch) {
      diffPatches.push({ label: `${stageDisplayName(st.stage)} #${st.attempt}`, patch })
    }
  }

  const costSummary = summarizeStagesCost(stages)
  const chatMessages = buildTicketChatMessages(data, meta)

  return {
    kind: 'ticket',
    title,
    subtitle: `工作项编号 ${ticket.ticket_id}`,
    statusLabel,
    statusTone: bannerTone,
    phaseLabel,
    attemptLabel,
    reworkLabel,
    modeLabel: null,
    steps,
    objectiveText,
    objectiveMarkdown,
    issueBodyMarkdown,
    sourceUrl,
    timeline: groupedTimeline,
    chatMessages,
    relations,
    prs,
    diffPatches,
    inspector: {
      headerTitle: nextStep.kind === 'waiting_human' ? '等待你的决定' : '进展与下一步',
      bannerTone,
      bannerTitle,
      currentActionText,
      nextStep,
      summaryText,
      candidateCommit: shortSha(candidateCommit),
      latestToolEvent: latestToolEv?.summary ?? null,
      latestEventId: latestToolEv?.id ?? latestBusinessEv?.id ?? null,
      workBranch: ticket.worktree_path,
      costSummary,
      dialogueTitle:
        gate?.kind === 'managed_pr_decision'
          ? 'PR 合并裁决'
          : gate?.kind === 'managed_decision'
            ? '人工裁决'
            : '决策与协作记录',
      dialogueHint:
        gate?.kind === 'managed_pr_decision'
          ? gate.headSha
            ? '当前 PR 需要你确认；批准后系统将自动合并。'
            : '当前决策缺少对应的 PR 提交证据，暂时无法提交。'
          : gate?.kind === 'managed_decision'
            ? '当前正在等待人工裁决，选择选项后即可提交并推进阶段。'
            : gate?.kind === 'managed_override'
              ? tianwenProcessing
                ? '天问正在分析当前请求；如需主动接管，可点击「人工覆盖」并说明理由。'
                : '可手动修改已提交的决定，并记录修改理由。'
              : isTerminal
                ? '当前工作项已结束，仅展示历史决策与协作记录。'
                : '当前无需人工介入；任务自动执行期间不支持直接发消息，如需调整可先暂停。',
      dialogueMessages,
      gate,
      canPause: !isTerminal && ticket.status !== 'PAUSED' && ticket.status !== 'PR_CHECKS_FAILED',
      canResume: ticket.status === 'PAUSED' && !hasBoundPr,
      canCancel: !isTerminal,
      logsPayload: { ticket, stages, events, decisions, checkTargets, evidence: data.evidence },
      cliStatusCmd: `pnpm keel managed ticket-status ${ticket.id}`,
      cliTimelineCmd: `pnpm keel managed ticket-status ${ticket.id}`,
    },
  }
}

export function buildWorkflowFallbackViewModel(
  data: WorkflowDetailResponse,
  meta?: ConsoleMeta | null,
): WorkspaceDetailModel {
  const wf = data.workflow
  const nodes = data.nodes ?? []
  const parsed = parseWorkflowRequest(wf.request, '托管工作流')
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
  const activeOrError: StepperNode['status'] = isBad ? 'failed' : isWaiting ? 'waiting' : 'active'

  const steps: StepperNode[] = [
    {
      key: 'plan',
      label: '计划',
      status: isDone || isGraphCommitted ? 'done' : activeOrError,
    },
    {
      key: 'execute',
      label: '开发',
      status: isDone ? 'done' : isGraphCommitted ? activeOrError : 'pending',
    },
    {
      key: 'verify',
      label: '验证',
      status: isDone ? 'done' : 'pending',
    },
    {
      key: 'review',
      label: '评审',
      status: isDone ? 'done' : 'pending',
    },
    {
      key: 'land',
      label: '交付',
      status: isDone ? 'done' : 'pending',
    },
  ]

  const timeline: TimelineEntry[] = nodes.map((n, idx) => {
    const nodeTarget = n.ticket_completion_target ?? wf.completion_target ?? null
    return {
      id: `wf-n-${n.id ?? idx}`,
      timeIso: n.activity_at ?? n.updated_at ?? wf.updated_at ?? wf.created_at ?? '',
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
    ? {
        kind: 'done',
        title: '流程已完成',
        detail: null,
        href: null,
        linkLabel: null,
      }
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
            inlineAction: {
              kind: 'retry_workflow',
              label: '重试工作流',
              targetId: wf.id,
            },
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
    sourceUrl: parsed.sourceUrl,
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
      cliStatusCmd: `pnpm keel managed workflow-status ${wf.id}`,
    },
  }
}
