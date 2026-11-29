import type {
  ConsoleMeta,
  DecisionOption,
  DecisionRequestRecord,
  LegacyArtifactRecord,
  LegacyEventRecord,
  LegacyRunRecord,
  LegacyTaskDetailResponse,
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
  parseUnifiedDiff,
  shortId,
  shortSha,
} from './format.js'
import { humanizeStatusPrefix, humanStatusLabel } from './statusText.js'
import type { TimelineCheck, TimelineFact, TimelineTechnicalField } from './timelineFacts.js'
import { enrichTimelineDetails, mergeAttemptStarts } from './timelineFacts.js'

export interface StepperNode {
  readonly key: string
  readonly label: string
  readonly status: 'done' | 'active' | 'pending' | 'failed' | 'waiting'
  readonly headline?: string | null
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
  /** 阶段结果里面向用户的 headline；缺失时为 null。 */
  readonly stageHeadline?: string | null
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

export interface ActiveDecisionGate {
  readonly kind: 'managed_decision' | 'legacy_review' | 'legacy_clarify' | 'managed_override'
  readonly requestId?: string
  readonly revision?: number
  readonly question?: string
  readonly suggestedOptionId?: string | null
  readonly options: readonly DecisionOption[]
  readonly tianwenNote?: string | null
  readonly cliCommands: readonly string[]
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
}

export interface InspectorModel {
  readonly headerTitle: string
  readonly bannerTone: 'running' | 'waiting' | 'paused' | 'done' | 'failed'
  readonly bannerTitle: string
  readonly currentActionText: string
  readonly nextStep: NextStepModel
  readonly summaryText: string
  readonly stageHeadline: string | null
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
  readonly kind: 'ticket' | 'task' | 'workflow'
  readonly title: string
  readonly subtitle: string
  readonly statusLabel: string
  readonly statusTone: 'running' | 'waiting' | 'paused' | 'done' | 'failed'
  readonly phaseLabel: string | null
  readonly attemptLabel: string | null
  readonly reworkLabel: string | null
  readonly modeLabel: string | null
  readonly steps: readonly StepperNode[]
  readonly objectiveText: string
  readonly timeline: readonly TimelineEntry[]
  readonly inspector: InspectorModel
  readonly relations: readonly RelationPill[]
  readonly prs: readonly AssociatedPrItem[]
  readonly diffPatches: readonly { label: string; patch: string }[]
  readonly artifacts: readonly LegacyArtifactRecord[]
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
    ManagedTicketBound: '已绑定执行上下文',
    ManagedTicketStageStarted: `${stageName}阶段开始`,
    ManagedTicketStageFailed: `${stageName}阶段失败`,
    ManagedTicketCompleted: 'Ticket 已完成',
    ManagedTicketTimeoutRecovery: '超时后恢复执行',
    ManagedTicketPaused: '已暂停执行',
    ManagedTicketResumed: '已恢复执行',
    ManagedTicketCancelled: '已取消执行',
    ManagedTicketDecisionRequested: '已发起人工决策',
    ManagedTicketDecisionAnswered: '人工决策已答复',
    ManagedTicketDecisionOverridden: '人工覆盖已登记',
    ManagedTicketDecisionDelegated: '决策已委托天问',
    SideEffectApplied: '外部动作已应用',
  }
  if (type.startsWith('ManagedChecks')) return '自动检查工具事件'
  if (type.startsWith('ManagedAction')) return '外部动作工具事件'
  return map[type] ?? '控制平面状态更新'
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

/** 阶段结果里面向用户的 headline；旧数据没有该字段时返回 null。 */
function headlineFromResult(result: Record<string, unknown> | null): string | null {
  if (!result) return null
  const raw = result.headline
  if (typeof raw !== 'string') return null
  const text = raw.replace(/\s+/g, ' ').trim()
  if (text.length === 0) return null
  return text.length > 160 ? `${text.slice(0, 157)}…` : text
}

function openFindingsCount(result: Record<string, unknown> | null): number {
  const review = result?.review as Record<string, unknown> | undefined
  const findings = review?.findings
  if (!Array.isArray(findings)) return 0
  return findings.filter(
    (finding) =>
      finding !== null &&
      typeof finding === 'object' &&
      (finding as Record<string, unknown>).disposition === 'open',
  ).length
}

/**
 * 阶段摘要：优先取执行者提交的 headline；没有 headline 时给出确定性回退，
 * 避免旧数据或失败阶段在界面上变成空白。RUNNING 不生成内容。
 */
function stageHeadline(record: TicketStageRecord): string | null {
  const headline = headlineFromResult(record.result)
  if (headline !== null) return headline
  if (record.status === 'RUNNING') return null
  const name = stageDisplayName(record.stage)
  if (record.status === 'SUCCEEDED' || record.status === 'REUSED') {
    return `${name}完成 · 第 ${record.attempt} 次尝试`
  }
  if (record.status === 'REWORK') {
    const open = openFindingsCount(record.result)
    return open > 0
      ? `${name}要求返工 · ${open} 条 open finding`
      : `${name}要求返工 · 第 ${record.attempt} 次尝试`
  }
  const rawError =
    record.error ?? (typeof record.result?.reason === 'string' ? record.result.reason : null)
  const error = rawError ? humanizeStatusPrefix(rawError) : null
  const suffix = error ? ` · ${error.length > 60 ? `${error.slice(0, 57)}…` : error}` : ''
  return `${name}未通过${suffix}`
}

function managedStepStatus(
  stepIdx: number,
  currentIdx: number,
  ticketStatus: string,
  latestStageStatus?: string | null,
): StepperNode['status'] {
  if (ticketStatus === 'DONE' || ticketStatus === 'PR_READY') return 'done'
  if (stepIdx < currentIdx) return 'done'
  if (stepIdx > currentIdx) return 'pending'
  if (
    ticketStatus === 'FAILED' ||
    ticketStatus === 'CANCELLED' ||
    ticketStatus === 'PR_CHECKS_FAILED' ||
    latestStageStatus === 'FAILED'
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
  const title = `${ref} ${ticket.ticket_title}`.trim()

  const stageOrder = ['execute', 'verify', 'review', 'land'] as const
  const curStageIdx = stageOrder.indexOf(ticket.current_stage)
  const latestStage = stages[stages.length - 1] ?? null
  const latestByStage = new Map<string, TicketStageRecord>()
  for (const record of stages) {
    const current = latestByStage.get(record.stage)
    if (!current || record.attempt >= current.attempt) latestByStage.set(record.stage, record)
  }

  const steps: StepperNode[] = [
    { key: 'plan', label: '计划', status: 'done', headline: null },
    ...stageOrder.map((st, idx) => {
      const status = managedStepStatus(
        idx,
        curStageIdx >= 0 ? curStageIdx : 0,
        ticket.status,
        latestStage?.stage === st ? latestStage.status : null,
      )
      const record = latestByStage.get(st)
      return {
        key: st,
        label: stageDisplayName(st),
        status,
        headline: status === 'active' || record === undefined ? null : stageHeadline(record),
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
        stageHeadline: stageHeadline(st),
      })
    }
  }

  const headlineByStageAttempt = new Map<string, string>()
  const headlineByStage = new Map<string, string>()
  for (const record of stages) {
    const headline = stageHeadline(record)
    if (headline === null) continue
    headlineByStageAttempt.set(`${record.stage}:${record.attempt}`, headline)
    headlineByStage.set(record.stage, headline)
  }

  const headlineForEntry = (entry: TimelineEntry): string | null => {
    if (entry.stageHeadline !== undefined) return entry.stageHeadline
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
      return headlineByStageAttempt.get(`${stage}:${attempt}`) ?? headlineByStage.get(stage) ?? null
    }
    return headlineByStage.get(stage) ?? null
  }

  const timelineWithHeadlines = timeline.map((entry) => {
    const headline = headlineForEntry(entry)
    return headline === null ? entry : { ...entry, stageHeadline: headline }
  })

  const describedTimeline = enrichTimelineDetails(timelineWithHeadlines, stages)
  const mergedTimeline = mergeAttemptStarts(describedTimeline)
  const groupedTimeline = collapseTimelineProgress(mergedTimeline)

  // 右侧：当前步骤与对话
  const currentStageName = stageDisplayName(ticket.current_stage)
  const activeDecision: DecisionRequestRecord | null =
    decisions.find(
      (d) => d.id === ticket.pending_decision_id && d.revision === ticket.pending_decision_revision,
    ) ??
    decisions.find(
      (d) => d.status === 'WAITING_HUMAN' || d.status === 'PROCESSING' || d.status === 'OPEN',
    ) ??
    decisions[decisions.length - 1] ??
    null

  const lastProgressEv = [...events].reverse().find((e) => e.type === 'ManagedTicketProgress')
  const lastProgressIso =
    (typeof lastProgressEv?.payload?.observedAt === 'string'
      ? lastProgressEv.payload.observedAt
      : lastProgressEv?.occurred_at) ?? null

  const liveness = evaluateLiveness(lastProgressIso, null, nowMs)
  const statusLabel = humanStatusLabel(ticket.status, meta)
  const isTerminal = [
    'DONE',
    'PR_READY',
    'ARCHIVED',
    'FAILED',
    'CANCELLED',
    'PR_CHECKS_FAILED',
  ].includes(ticket.status)
  const phaseLabel = isTerminal ? `结束于 ${currentStageName}` : `当前阶段：${currentStageName}`
  const attemptLabel = `第 ${ticket.attempts} 次尝试（上限 ${ticket.max_attempts}）`
  const reworkLabel = `返工 ${ticket.rework_count} 次`

  let bannerTone: InspectorModel['bannerTone'] = 'waiting'
  let bannerTitle = statusLabel
  if (ticket.status === 'DONE' || ticket.status === 'PR_READY' || ticket.status === 'ARCHIVED') {
    bannerTone = 'done'
  } else if (
    ticket.status === 'FAILED' ||
    ticket.status === 'CANCELLED' ||
    ticket.status === 'PR_CHECKS_FAILED'
  ) {
    bannerTone = 'failed'
  } else if (ticket.status === 'WAITING_HUMAN' || activeDecision?.status === 'WAITING_HUMAN') {
    bannerTone = 'waiting'
  } else if (ticket.status === 'PAUSED') {
    bannerTone = 'paused'
  } else if (ticket.status === 'RUNNING') {
    bannerTone = 'running'
    if (liveness.tone === 'stuck') bannerTitle = `进行中 · ${liveness.label}`
  }

  const latestToolEv = [...groupedTimeline].reverse().find((t) => t.isToolEvent)
  const candidateCommit =
    latestStage?.output_commit ??
    node?.output_commit ??
    latestStage?.input_commit ??
    ticket.baseline_commit

  const firstPr = prs[0] ?? null
  const prAction = actions.find((action) => action.pr_url)
  const prUrl = firstPr?.url ?? prAction?.pr_url ?? null
  const prStatusDetail = firstPr?.statusText ?? (prUrl ? 'PR 已创建，等待检查结果' : null)

  let nextStep: NextStepModel
  if (ticket.status === 'DONE' || ticket.status === 'PR_READY') {
    nextStep = prUrl
      ? {
          kind: 'done_with_pr',
          title: '已完成，PR 已创建',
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
  } else if (ticket.status === 'WAITING_HUMAN' || activeDecision?.status === 'WAITING_HUMAN') {
    nextStep = {
      kind: 'waiting_human',
      title: '等待你确认后继续',
      detail: activeDecision?.question ?? '请在下方选择一个选项后继续。',
      href: null,
      linkLabel: null,
    }
  } else if (ticket.status === 'PAUSED') {
    nextStep = {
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
  } else if (
    ticket.status === 'FAILED' ||
    ticket.status === 'CANCELLED' ||
    ticket.status === 'PR_CHECKS_FAILED'
  ) {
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
      title: '暂无下一步',
      detail: null,
      href: null,
      linkLabel: null,
    }
  }

  const currentActionText =
    activeDecision?.status === 'WAITING_HUMAN'
      ? activeDecision.question
      : latestStage?.status === 'RUNNING'
        ? `正在执行 ${currentStageName} 第 ${latestStage.attempt} 次尝试`
        : ticket.last_error
          ? humanizeStatusPrefix(ticket.last_error)
          : `当前处于 ${currentStageName} 阶段（${statusLabel}）`

  const summaryText =
    summarizeStageResult(latestStage?.result ?? null) ??
    (activeDecision ? `决策请求（${activeDecision.kind}）：${activeDecision.question}` : null) ??
    (lastProgressEv && typeof lastProgressEv.payload?.message === 'string'
      ? lastProgressEv.payload.message
      : `已执行 ${stages.length} 个阶段尝试，返工 ${ticket.rework_count} 次。`)

  const currentStageRecord = latestByStage.get(ticket.current_stage) ?? null
  const currentStageHeadline = currentStageRecord ? stageHeadline(currentStageRecord) : null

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
      const rationale =
        typeof pPayload.rationale === 'string'
          ? pPayload.rationale
          : typeof pPayload.recommended_option_id === 'string'
            ? `建议选择：${pPayload.recommended_option_id}`
            : '已提交天问分析提案'
      dialogueMessages.push({
        id: `prop-${prop.id}`,
        sender: 'tianwen',
        senderLabel: '天问',
        timeIso: prop.created_at,
        text: rationale,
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
        badge: res.disposition,
      })
    }
  }

  let gate: ActiveDecisionGate | null = null
  if (activeDecision && activeDecision.status === 'WAITING_HUMAN') {
    const prop = propByReqRev.get(`${activeDecision.id}:${activeDecision.revision}`)
    const tianwenNote =
      prop && typeof prop.payload?.rationale === 'string' ? prop.payload.rationale : null
    gate = {
      kind: 'managed_decision',
      requestId: activeDecision.id,
      revision: activeDecision.revision,
      question: activeDecision.question,
      suggestedOptionId: activeDecision.suggested_option_id ?? null,
      options: activeDecision.options ?? [],
      tianwenNote,
      cliCommands: [
        `pnpm keel managed ticket-decide --request-id ${activeDecision.id} --revision ${activeDecision.revision} --option-id <option_id>`,
      ],
    }
  } else if (
    activeDecision &&
    ['OPEN', 'PROCESSING', 'RESOLVED'].includes(activeDecision.status) &&
    !['DONE', 'FAILED', 'CANCELLED'].includes(ticket.status)
  ) {
    gate = {
      kind: 'managed_override',
      requestId: activeDecision.id,
      revision: activeDecision.revision,
      question: activeDecision.question,
      suggestedOptionId: activeDecision.suggested_option_id ?? null,
      options: activeDecision.options ?? [],
      cliCommands: [
        `pnpm keel managed ticket-override --request-id ${activeDecision.id} --revision ${activeDecision.revision} --option-id <option_id> --reason "<原因>"`,
      ],
    }
  }

  const acceptanceText =
    node?.acceptance && node.acceptance.length > 0
      ? String(node.acceptance[0])
      : (node?.workflow_request ?? ticket.ticket_title)

  const diffPatches: { label: string; patch: string }[] = []
  for (const st of stages) {
    const patch =
      typeof st.evidence?.patch === 'string'
        ? st.evidence.patch
        : typeof st.result?.patch === 'string'
          ? st.result.patch
          : null
    if (patch) {
      diffPatches.push({ label: `${stageDisplayName(st.stage)} #${st.attempt}`, patch })
    }
  }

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
    objectiveText: acceptanceText,
    timeline: groupedTimeline,
    relations,
    prs,
    diffPatches,
    artifacts: [],
    inspector: {
      headerTitle: nextStep.kind === 'waiting_human' ? '等待你的决定' : '进展与下一步',
      bannerTone,
      bannerTitle,
      currentActionText,
      nextStep,
      summaryText,
      stageHeadline: currentStageHeadline,
      candidateCommit: shortSha(candidateCommit),
      latestToolEvent: latestToolEv?.summary ?? null,
      latestEventId: latestToolEv?.id ?? null,
      workBranch: ticket.worktree_path,
      costSummary: null,
      dialogueTitle: `与${currentStageName}代理对话`,
      dialogueHint:
        gate?.kind === 'managed_decision'
          ? '当前正在等待人工裁决，选择选项后即可发送并推进阶段。'
          : gate?.kind === 'managed_override'
            ? '可使用人工覆盖（Override）替换当前已登记决策并留存审计理由。'
            : '当前无待答复的人工决策请求；运行期间暂不支持向后台子进程直接发送流式消息，可先暂停后介入。',
      dialogueMessages,
      gate,
      canPause: !isTerminal && ticket.status !== 'PAUSED',
      canResume: ticket.status === 'PAUSED',
      canCancel: !isTerminal,
      logsPayload: { ticket, stages, events, decisions, checkTargets, evidence: data.evidence },
      cliStatusCmd: `pnpm keel managed ticket-status --task-id ${ticket.id}`,
    },
  }
}

function legacyStageRoleName(
  ev: LegacyEventRecord,
  runById: Map<string, LegacyRunRecord>,
): {
  name: string
  kind: TimelineEntry['actorKind']
} {
  const run = ev.run_id ? runById.get(ev.run_id) : undefined
  if (run?.role === 'Developer' || run?.stage === 'develop')
    return { name: '开发代理', kind: 'dev' }
  if (run?.role === 'QA' || run?.stage === 'qa') return { name: '验证代理', kind: 'verify' }
  if (run?.role === 'Reviewer' || run?.role === 'Critic' || run?.stage === 'review') {
    return { name: '评审代理', kind: 'review' }
  }
  if (
    run?.role === 'PM' ||
    run?.stage === 'pm' ||
    run?.stage === 'brainstorm' ||
    run?.stage === 'rfc_draft'
  ) {
    return { name: '规划代理', kind: 'tianwen' }
  }
  if (
    ev.type === 'HumanDecision' ||
    ev.type === 'HumanApproved' ||
    ev.type === 'HumanRejected' ||
    ev.type === 'HumanRequestedRework' ||
    ev.type === 'ClarificationReceived'
  ) {
    return { name: '维护者', kind: 'human' }
  }
  if (
    ev.type === 'WorkspaceDiffCollected' ||
    ev.type.startsWith('CI') ||
    ev.type.startsWith('PR')
  ) {
    return { name: '工具事件', kind: 'tool' }
  }
  return { name: '控制平面', kind: 'system' }
}

function mapLegacyMilestoneIndex(status: string): number {
  if (status === 'S-NEW' || status === 'S-NEED_CLARIFICATION' || status === 'S-PM_ANALYZING')
    return 0
  if (status === 'S-BRAINSTORM' || status === 'S-RFC_DRAFT' || status === 'S-RFC_READY') return 1
  if (status === 'S-DEVELOPING' || status === 'S-HUMAN_REVIEW') return 2
  if (status === 'S-QA' || status === 'S-REVIEW') return 3
  return 4
}

function legacyRunMilestoneIndex(stage: string): number | null {
  if (stage === 'pm' || stage === 'brainstorm' || stage === 'rfc_draft' || stage === 'rfc_ready')
    return 1
  if (stage === 'develop') return 2
  if (stage === 'qa' || stage === 'review') return 3
  if (stage === 'land' || stage === 'deliver') return 4
  return null
}

/** 终态要停在最后实际到达的阶段，而不是一律落到“交付”。 */
function legacyTerminalMilestoneIndex(status: string, runs: readonly LegacyRunRecord[]): number {
  const latestRun = runs[runs.length - 1]
  const runIndex = latestRun ? legacyRunMilestoneIndex(latestRun.stage) : null
  if (runIndex !== null) return runIndex
  if (status === 'S-REJECTED') return 2
  if (status === 'S-DONE') return 4
  return 0
}

export function buildLegacyTaskViewModel(
  data: LegacyTaskDetailResponse,
  meta?: ConsoleMeta | null,
  nowMs = Date.now(),
): WorkspaceDetailModel {
  const { task, runs, events, artifacts, feedbacks } = data
  const ref = `#${shortId(task.id)}`
  const title = `${ref} ${task.title}`.trim()

  const milestones = ['需求', '方案', '开发', '验证与评审', '交付']
  const isTerminal = ['S-DONE', 'S-FAILED', 'S-REJECTED', 'S-ABANDONED'].includes(task.status)
  const curIdx = isTerminal
    ? legacyTerminalMilestoneIndex(task.status, runs)
    : mapLegacyMilestoneIndex(task.status)
  const isBad = ['S-FAILED', 'S-REJECTED', 'S-ABANDONED'].includes(task.status)
  const isGate = task.status === 'S-HUMAN_REVIEW' || task.status === 'S-NEED_CLARIFICATION'

  const steps: StepperNode[] = milestones.map((label, idx) => {
    let status: StepperNode['status'] = 'pending'
    if (task.status === 'S-DONE') status = 'done'
    else if (idx < curIdx) status = 'done'
    else if (idx === curIdx) {
      status = isBad ? 'failed' : isGate || task.control_mode !== 'auto' ? 'waiting' : 'active'
    }
    return { key: `ms-${idx}`, label, status }
  })

  const runById = new Map<string, LegacyRunRecord>()
  for (const r of runs) runById.set(r.id, r)

  const timeline: TimelineEntry[] = events.map((ev) => {
    const actor = legacyStageRoleName(ev, runById)
    const p = ev.payload ?? {}
    const isTool =
      ev.type === 'WorkspaceDiffCollected' ||
      ev.type === 'CIPassed' ||
      ev.type === 'CIFailed' ||
      ev.type === 'PRMerged' ||
      ev.type === 'PRClosed'
    let summary = meta?.eventLabels[ev.type] ?? ev.type
    if (ev.type === 'HumanDecision' && typeof p.note === 'string' && p.note) {
      summary = `${String(p.decision ?? '裁决')}：${p.note}`
    } else if (ev.type === 'WorkspaceDiffCollected') {
      const files = Array.isArray(p.files_changed)
        ? p.files_changed.length
        : parseUnifiedDiff(String(p.patch ?? '')).length
      summary = `采集工作区代码变更（${files} 个文件）`
    } else if (typeof p.reason === 'string' && p.reason) {
      summary = `${summary}：${p.reason}`
    } else if (typeof p.to === 'string' && typeof p.from === 'string') {
      summary = `${p.from} → ${p.to}`
    }
    return {
      id: `lev-${ev.seq}`,
      timeIso: ev.occurred_at,
      actorName: actor.name,
      actorKind: actor.kind,
      tagLabel: isTool ? '工具' : actor.kind === 'human' ? '发言' : '状态',
      summary,
      isToolEvent: isTool,
      rawType: ev.type,
      payload: p,
    }
  })

  const prs: AssociatedPrItem[] = []
  for (const ev of events) {
    const p = ev.payload ?? {}
    if (typeof p.pr_url === 'string' || typeof p.pr_number === 'number') {
      prs.push({
        id: `lpr-${ev.seq}`,
        title: `PR ${p.pr_number ? `#${String(p.pr_number)}` : ''}`.trim(),
        statusText:
          ev.type === 'PRMerged'
            ? '已合并'
            : ev.type === 'CIPassed'
              ? 'CI 已通过'
              : ev.type === 'CIFailed'
                ? 'CI 失败'
                : 'PR 已关联',
        url: typeof p.pr_url === 'string' ? p.pr_url : null,
        tone:
          ev.type === 'PRMerged' || ev.type === 'CIPassed'
            ? 'ready'
            : ev.type === 'CIFailed'
              ? 'failed'
              : 'checking',
      })
    }
  }

  const latestRun = runs[runs.length - 1] ?? null
  const liveness =
    latestRun?.status === 'RUNNING'
      ? evaluateLiveness(
          latestRun.liveness?.last_progress_at ?? null,
          latestRun.liveness?.silence_threshold_ms ?? null,
          nowMs,
        )
      : null

  const statusLabel =
    task.control_mode === 'paused' && !isTerminal ? '已暂停' : humanStatusLabel(task.status, meta)
  const phaseLabel = isTerminal ? `结束于 ${milestones[curIdx]}` : `当前阶段：${milestones[curIdx]}`
  const attemptLabel = latestRun
    ? `第 ${latestRun.attempt} 轮（${stageDisplayName(latestRun.stage)}）`
    : null
  const modeLabel = `执行模式：${
    task.control_mode === 'human' ? '人工接管' : task.control_mode === 'paused' ? '已暂停' : '自动'
  }`

  let bannerTone: InspectorModel['bannerTone'] = 'waiting'
  let bannerTitle = statusLabel
  if (task.status === 'S-DONE') {
    bannerTone = 'done'
  } else if (isBad) {
    bannerTone = 'failed'
  } else if (latestRun?.status === 'RUNNING' && liveness) {
    bannerTone = liveness.tone === 'stuck' ? 'failed' : 'running'
    bannerTitle = liveness.tone === 'stuck' ? `进行中 · ${liveness.label}` : '进行中'
  } else if (task.control_mode === 'paused') {
    bannerTone = 'paused'
  } else if (isGate) {
    bannerTone = 'waiting'
  }

  const latestArtifactByKey = new Map<string, LegacyArtifactRecord>()
  for (const a of artifacts) {
    const k = `${a.kind}:${a.key}`
    if (!latestArtifactByKey.has(k)) latestArtifactByKey.set(k, a)
  }
  const rfc = latestArtifactByKey.get('rfc:')
  const pmOutcome = latestArtifactByKey.get('stage_outcome:pm')

  const dialogueMessages: DialogueMessage[] = []
  for (const fb of feedbacks) {
    dialogueMessages.push({
      id: `fb-${fb.id}`,
      sender: 'human',
      senderLabel: fb.source === 'manual' || fb.source === 'web' ? '我' : `反馈（${fb.source}）`,
      timeIso: fb.received_at,
      text: fb.body,
    })
  }
  if (
    pmOutcome?.body &&
    Array.isArray(pmOutcome.body.questions) &&
    pmOutcome.body.questions.length > 0
  ) {
    dialogueMessages.push({
      id: `pm-q-${pmOutcome.id}`,
      sender: 'agent',
      senderLabel: 'PM 代理',
      timeIso: pmOutcome.committed_at ?? task.updated_at ?? '',
      text: pmOutcome.body.questions.map((q) => String(q)).join('\n'),
    })
  }
  for (const ev of events) {
    if (ev.type === 'HumanDecision') {
      const p = ev.payload ?? {}
      dialogueMessages.push({
        id: `hd-${ev.seq}`,
        sender: 'human',
        senderLabel: '我',
        timeIso: ev.occurred_at,
        text: `${String(p.decision ?? '裁决')}${p.note ? `：${String(p.note)}` : ''}`,
      })
    }
  }

  let gate: ActiveDecisionGate | null = null
  if (task.status === 'S-HUMAN_REVIEW') {
    const nextAttempt = runs.filter((r) => r.stage === 'develop').length + 1
    const branch = task.work_branch || '工作分支'
    gate = {
      kind: 'legacy_review',
      question: '任务停在人工评审，请选择推进方向：',
      options: [
        {
          id: 'approve',
          label: '批准（主路径）',
          consequence: `创建分支 ${branch} 并派发 develop 第 ${nextAttempt} 轮开发。`,
        },
        {
          id: 'rework',
          label: '要求返工',
          consequence: '回到方案讨论，RFC 将被重写，再从方案走一遍评审（理由必填）。',
        },
        {
          id: 'reject',
          label: '驳回（终态 · 不可恢复）',
          consequence: '任务进入终态 S-REJECTED，不再有后续执行（理由必填）。',
        },
      ],
      cliCommands: [
        `pnpm keel decide ${task.id} --approve`,
        `pnpm keel decide ${task.id} --rework --note "<原因>"`,
      ],
    }
  } else if (task.status === 'S-NEED_CLARIFICATION') {
    gate = {
      kind: 'legacy_clarify',
      question:
        (pmOutcome?.body?.reason ? String(pmOutcome.body.reason) : null) ??
        'PM 需要你补充需求澄清后才能继续推进（超时将收口为 S-ABANDONED）。',
      options: [],
      cliCommands: [`pnpm keel answer ${task.id} --text "<补充说明>"`],
    }
  }

  const diffPatches: { label: string; patch: string }[] = []
  for (const ev of events) {
    if (ev.type === 'WorkspaceDiffCollected' && typeof ev.payload?.patch === 'string') {
      diffPatches.push({ label: `Diff #${ev.seq}`, patch: ev.payload.patch })
    }
  }

  let totalCost = 0
  let totalTokens = 0
  for (const r of runs) {
    if (r.cost_usd != null) totalCost += Number(r.cost_usd) || 0
    totalTokens += (Number(r.tokens_in ?? 0) || 0) + (Number(r.tokens_out ?? 0) || 0)
  }

  const totalRunMs = runs.reduce((acc, r) => {
    if (!r.started_at || !r.ended_at) return acc
    const diff = Date.parse(r.ended_at) - Date.parse(r.started_at)
    return Number.isFinite(diff) && diff > 0 ? acc + diff : acc
  }, 0)

  const latestTool = [...timeline].reverse().find((t) => t.isToolEvent)

  return {
    kind: 'task',
    title,
    subtitle: task.work_branch ? `分支 ${task.work_branch}` : '旧版任务',
    statusLabel,
    statusTone: bannerTone,
    phaseLabel,
    attemptLabel,
    reworkLabel: null,
    modeLabel,
    steps,
    objectiveText:
      (rfc?.body?.title ? `方案《${String(rfc.body.title)}》` : null) ??
      feedbacks[0]?.body.slice(0, 140) ??
      `分支 ${task.work_branch ?? '—'} → ${task.base_branch ?? 'main'}`,
    timeline,
    relations: [],
    prs,
    diffPatches,
    artifacts,
    inspector: {
      headerTitle: isGate ? '等待你的决定' : '进展与下一步',
      bannerTone,
      bannerTitle,
      currentActionText:
        gate?.question ??
        (latestRun
          ? `第 ${latestRun.attempt} 轮 ${stageDisplayName(latestRun.stage)}（${humanStatusLabel(latestRun.status, meta)}）`
          : `当前状态：${statusLabel}`),
      nextStep: isGate
        ? {
            kind: 'waiting_human',
            title: '等待你确认后继续',
            detail: gate?.question ?? '请在下方选择一个选项后继续。',
            href: null,
            linkLabel: null,
          }
        : isTerminal
          ? {
              kind:
                task.status === 'S-ABANDONED'
                  ? 'cancelled'
                  : task.status === 'S-FAILED' || task.status === 'S-REJECTED'
                    ? 'failed'
                    : 'done_no_pr',
              title: statusLabel,
              detail: null,
              href: null,
              linkLabel: null,
            }
          : task.control_mode === 'paused'
            ? {
                kind: 'paused',
                title: '已暂停，等待恢复',
                detail: '可点上方「恢复」交回 Agent 继续执行。',
                href: null,
                linkLabel: null,
              }
            : {
                kind: 'running',
                title: latestRun
                  ? `正在执行 ${stageDisplayName(latestRun.stage)}`
                  : '等待下一步执行',
                detail: latestRun ? `第 ${latestRun.attempt} 轮执行。` : null,
                href: null,
                linkLabel: null,
              },
      summaryText:
        (latestRun?.error_detail ? humanizeStatusPrefix(latestRun.error_detail) : null) ??
        (rfc?.body?.summary ? String(rfc.body.summary) : null) ??
        `共 ${runs.length} 轮执行，累计耗时 ${fmtDurationMs(totalRunMs)}。`,
      stageHeadline: null,
      candidateCommit: null,
      latestToolEvent: latestTool?.summary ?? null,
      latestEventId: latestTool?.id ?? null,
      workBranch: task.work_branch ?? null,
      costSummary: `${fmtCost(totalCost)} · ${totalTokens.toLocaleString('zh-CN')} tokens`,
      dialogueTitle: isGate ? '人工闸门裁决 / 澄清' : '任务上下文与对话',
      dialogueHint:
        gate !== null
          ? '当前任务停在人工闸门，提交后将立即触发状态机转移。'
          : '任务未处于人工闸门；可使用驾驶控制暂停、接管或交回 Agent。',
      dialogueMessages,
      gate,
      canPause: !isTerminal && task.control_mode === 'auto',
      canResume: !isTerminal && (task.control_mode === 'paused' || task.control_mode === 'human'),
      canCancel: false,
      controlMode: task.control_mode ?? 'auto',
      logsPayload: data,
      cliStatusCmd: `pnpm keel status ${task.id}`,
      cliTimelineCmd: `pnpm run timeline -- ${task.id}`,
    },
  }
}

export function buildWorkflowFallbackViewModel(
  data: WorkflowDetailResponse,
  meta?: ConsoleMeta | null,
): WorkspaceDetailModel {
  const wf = data.workflow
  const nodes = data.nodes ?? []
  const title = `${extractIssueRefNumber(wf.external_issue) ?? `WF-${shortId(wf.id)}`} ${wf.request ?? '托管工作流'}`

  const isDone = wf.status === 'DONE' || wf.status === 'ARCHIVED'
  const isBad = wf.status === 'FAILED' || wf.status === 'CANCELLED'
  const statusLabel = humanStatusLabel(wf.status, meta)

  const steps: StepperNode[] = [
    {
      key: 'route',
      label: '路线规划',
      status: wf.current_graph_version ? 'done' : isBad ? 'failed' : 'active',
    },
    {
      key: 'graph',
      label: `图 v${wf.current_graph_version ?? 0}`,
      status: data.graph?.status === 'COMMITTED' ? 'done' : isBad ? 'failed' : 'active',
    },
    {
      key: 'tickets',
      label: `节点执行 (${nodes.length})`,
      status: isDone ? 'done' : isBad ? 'failed' : 'active',
    },
    {
      key: 'archive',
      label: '归档交付',
      status: isDone ? 'done' : isBad ? 'failed' : 'pending',
    },
  ]

  const timeline: TimelineEntry[] = nodes.map((n, idx) => ({
    id: `wf-n-${n.id ?? idx}`,
    timeIso: n.activity_at ?? n.updated_at ?? wf.updated_at ?? wf.created_at ?? '',
    actorName: n.ticket_id ?? n.node_key ?? '节点',
    actorKind: 'system',
    tagLabel: '节点',
    summary: `${n.ticket_title ?? n.node_key ?? ''}（${humanStatusLabel(n.ticket_status ?? n.status ?? 'PENDING', meta)}）`,
    isToolEvent: false,
    rawType: String(n.ticket_status ?? n.status ?? 'PENDING'),
  }))

  return {
    kind: 'workflow',
    title,
    subtitle: wf.baseline_commit ? `基线 ${shortSha(wf.baseline_commit)}` : '托管工作流',
    statusLabel,
    statusTone: isDone
      ? 'done'
      : isBad
        ? 'failed'
        : wf.status === 'RUNNING'
          ? 'running'
          : 'waiting',
    phaseLabel: isDone ? '流程已完成' : isBad ? '流程已终止' : '当前阶段：工作流调度',
    attemptLabel: wf.run_count ? `共 ${wf.run_count} 轮执行` : null,
    reworkLabel: null,
    modeLabel: null,
    steps,
    objectiveText: wf.request ?? '等待图规划与 Ticket 物化',
    timeline,
    relations: [],
    prs: [],
    diffPatches: [],
    artifacts: [],
    inspector: {
      headerTitle: isBad ? '进展与下一步' : '工作流 · 调度状态',
      bannerTone: isDone
        ? 'done'
        : isBad
          ? 'failed'
          : wf.status === 'RUNNING'
            ? 'running'
            : 'waiting',
      bannerTitle: statusLabel,
      currentActionText:
        (wf.last_error ? humanizeStatusPrefix(wf.last_error) : null) ??
        `目标 ${wf.completion_target ?? 'branch_ready'}，共 ${nodes.length} 个图节点`,
      nextStep: isDone
        ? {
            kind: 'done',
            title: '流程已完成',
            detail: null,
            href: null,
            linkLabel: null,
          }
        : isBad
          ? {
              kind: 'failed',
              title: '流程已终止',
              detail: wf.last_error ? humanizeStatusPrefix(wf.last_error) : null,
              href: null,
              linkLabel: null,
            }
          : wf.status === 'RUNNING'
            ? {
                kind: 'running',
                title: '工作流运行中',
                detail: '可在上方查看工作流图谱与 Ticket 进展。',
                href: null,
                linkLabel: null,
              }
            : {
                kind: 'waiting_human',
                title: '等待下一步调度',
                detail: null,
                href: null,
                linkLabel: null,
              },
      summaryText: wf.request ?? '尚未物化 Ticket 执行节点。',
      stageHeadline: null,
      candidateCommit: shortSha(wf.baseline_commit),
      latestToolEvent: null,
      latestEventId: null,
      workBranch: null,
      costSummary: null,
      dialogueTitle: '工作流只读摘要',
      dialogueHint: '可在顶部切换「工作流图谱」查看完整依赖图与证据。',
      dialogueMessages: [],
      gate: null,
      canPause: false,
      canResume: false,
      canCancel: false,
      logsPayload: data,
      cliStatusCmd: `pnpm keel workflows`,
    },
  }
}
