import type {
  ConsoleMeta,
  DecisionRequestRecord,
  TicketDetailResponse,
  TicketEventRecord,
  TicketStageRecord,
  WorkflowDetailResponse,
} from '../types.js'
import { extractIssueRefNumber, shortSha } from './format.js'
import { claimFromResult, openFindingsCount, receiptFromEvidence } from './stageReceipt.js'
import { humanizeStatusPrefix, humanStatusLabel } from './statusText.js'
import type { TimelineCheck } from './timelineFacts.js'
import { parseWorkflowRequest } from './workflowRequest.js'
import { completionTargetLabel } from './workflowView.js'

export type TeamChatSenderKind =
  | 'plan'
  | 'dev'
  | 'verify'
  | 'review'
  | 'tianwen'
  | 'land'
  | 'human'
  | 'system'

export interface TeamChatMessage {
  readonly id: string
  readonly senderKind: TeamChatSenderKind
  readonly senderName: string
  readonly stageTag: string
  readonly timeIso: string
  readonly text: string
  readonly isMe?: boolean
  readonly isLive?: boolean
  readonly tone?: 'neutral' | 'success' | 'warning' | 'danger'
  readonly checks?: readonly TimelineCheck[]
  readonly findings?: readonly string[]
  readonly detailText?: string | null
  readonly linkHref?: string | null
  readonly linkLabel?: string | null
  readonly jumpTaskId?: string | null
  readonly jumpLabel?: string | null
  readonly badge?: string | null
}

const STAGE_AGENT: Readonly<
  Record<
    string,
    { readonly kind: TeamChatSenderKind; readonly name: string; readonly label: string }
  >
> = {
  plan: { kind: 'plan', name: '规划代理', label: '计划' },
  execute: { kind: 'dev', name: '开发代理', label: '开发' },
  verify: { kind: 'verify', name: '验证代理', label: '验证' },
  review: { kind: 'review', name: '评审代理', label: '评审' },
  land: { kind: 'land', name: '交付代理', label: '交付' },
}

function stageAgentOf(stage: string | null | undefined) {
  return STAGE_AGENT[stage ?? ''] ?? { kind: 'system' as const, name: '执行代理', label: '执行' }
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function textOf(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function extractStageChecks(result: Record<string, unknown> | null): TimelineCheck[] {
  const checks = result?.checks
  if (!Array.isArray(checks)) return []
  return checks
    .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
    .map((item) => {
      const excerpt = textOf(item.output_excerpt)
      const firstLine = excerpt
        ? (excerpt
            .split('\n')
            .map((l) => l.trim())
            .find(Boolean) ?? null)
        : null
      return {
        command: textOf(item.command) ?? '未记录命令',
        passed: item.passed === true || item.exit_code === 0,
        detail: firstLine && firstLine.length > 100 ? `${firstLine.slice(0, 100)}…` : firstLine,
      }
    })
}

function extractStageFindings(result: Record<string, unknown> | null): string[] {
  const review = recordOf(result?.review)
  const raw = review?.findings ?? result?.findings
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => {
      if (typeof item === 'string') return item.trim()
      const rec = recordOf(item)
      return textOf(rec?.summary) ?? textOf(rec?.message) ?? textOf(rec?.detail) ?? ''
    })
    .filter(Boolean)
}

function summarizeResultText(result: Record<string, unknown> | null): string | null {
  if (!result) return null
  const direct = textOf(result.summary) ?? textOf(result.reason)
  if (direct) return direct
  for (const key of ['execute', 'verify', 'review', 'land'] as const) {
    const sub = recordOf(result[key])
    const subText = textOf(sub?.summary) ?? textOf(sub?.reason)
    if (subText) return subText
  }
  return null
}

function extractTianwenText(payload: Record<string, unknown> | undefined): {
  summary: string | null
  detail: string | null
} {
  if (!payload) return { summary: null, detail: null }
  const summary = textOf(payload.operator_summary)
  const rationale = textOf(payload.rationale) ?? textOf(payload.summary)
  if (summary) {
    return {
      summary,
      detail: rationale && rationale !== summary ? rationale : null,
    }
  }
  return { summary: rationale, detail: null }
}

function resolveDecisionStage(
  dec: DecisionRequestRecord,
  events: readonly TicketEventRecord[],
  stages: readonly TicketStageRecord[],
  fallbackStage: string | null | undefined,
): string | null | undefined {
  for (const ev of events) {
    if (ev.type !== 'ManagedTicketDecisionRequested') continue
    const p = ev.payload ?? {}
    if (textOf(p.requestId) === dec.id || textOf(p.decisionKey) === dec.decision_key) {
      const evStage = textOf(p.stage)
      if (evStage) return evStage
    }
  }
  const decMs = Date.parse(dec.created_at)
  if (Number.isFinite(decMs) && stages.length > 0) {
    let matched: TicketStageRecord | null = null
    let matchedMs = -Infinity
    for (const st of stages) {
      const startMs = Date.parse(st.started_at)
      const endMs = st.ended_at ? Date.parse(st.ended_at) : Infinity
      const inStageWindow =
        Number.isFinite(startMs) &&
        startMs <= decMs + 2000 &&
        (!Number.isFinite(endMs) || decMs <= endMs + 2000)
      if (inStageWindow && startMs >= matchedMs) {
        matched = st
        matchedMs = startMs
      }
    }
    if (matched) return matched.stage
  }
  return fallbackStage
}

function buildStageMessage(
  st: TicketStageRecord,
  extraFindings: readonly string[],
): TeamChatMessage | null {
  if (st.status === 'RUNNING') return null
  const agent = stageAgentOf(st.stage)
  const result = recordOf(st.result)
  const claim = claimFromResult(result)
  const checks = st.stage === 'verify' ? extractStageChecks(result) : []
  const findings = extraFindings.length > 0 ? [...extraFindings] : extractStageFindings(result)
  const openFindings = openFindingsCount(result)

  let text = claim ?? summarizeResultText(result)
  let tone: TeamChatMessage['tone'] = 'success'

  if (st.status === 'REWORK') {
    tone = 'warning'
    if (!text) {
      const count = findings.length || openFindings
      text =
        count > 0
          ? `发现 ${count} 项待修改问题，已退回开发返工。`
          : '评审建议修改后再提交，已退回开发返工。'
    }
  } else if (st.status === 'FAILED' || st.status === 'MUST_STOP') {
    tone = 'danger'
    const errText = humanizeStatusPrefix(st.error ?? textOf(result?.reason) ?? '执行失败')
    if (!text) {
      if (checks.length > 0) {
        const failedCount = checks.filter((c) => !c.passed).length
        text = `验证未通过：${failedCount}/${checks.length} 项检查失败。`
      } else {
        text = `${agent.label}遇到问题：${errText}`
      }
    }
  } else if (!text) {
    if (st.stage === 'execute') {
      text = st.output_commit
        ? `已完成开发实现（产出提交 ${shortSha(st.output_commit)}）。`
        : '已完成开发实现。'
    } else if (st.stage === 'verify') {
      text = checks.length > 0 ? `全部 ${checks.length} 项验证检查通过。` : '验证检查已通过。'
    } else if (st.stage === 'review') {
      text =
        openFindings > 0
          ? `评审完成，仍有 ${openFindings} 条关注意见。`
          : '代码评审通过，未发现阻塞问题。'
    } else {
      text = '已完成交付准备。'
    }
  }

  return {
    id: `chat-stage-${st.id}`,
    senderKind: agent.kind,
    senderName: agent.name,
    stageTag: st.attempt > 1 ? `${agent.label} · 第${st.attempt}轮` : agent.label,
    timeIso: st.ended_at ?? st.started_at,
    text,
    tone,
    ...(checks.length > 0 ? { checks } : {}),
    ...(findings.length > 0 ? { findings } : {}),
  }
}

/**
 * 为单个 Ticket 构建「关键节点 Agent 群聊流」：
 * 剔除上下文绑定、心跳与原始工具噪声，只保留各阶段代理、天问、交付代理与人工的核心协作对话。
 */
export function buildTicketChatMessages(
  data: TicketDetailResponse,
  meta?: ConsoleMeta | null,
): TeamChatMessage[] {
  const {
    ticket,
    stages = [],
    events = [],
    decisions = [],
    proposals = [],
    resolutions = [],
  } = data
  const checkTargets = data.checkTargets ?? []
  const actions = data.actions ?? []
  const latestPr = checkTargets[0] ?? null
  const prUrl = latestPr?.pr_url ?? actions.find((a) => a.pr_url)?.pr_url ?? null
  const prNumber = latestPr?.pr_number ?? null

  const reworkFindingsByStageAttempt = new Map<string, string[]>()
  for (const ev of events) {
    if (ev.type !== 'ManagedTicketReworkRequested') continue
    const p = ev.payload ?? {}
    const stage = textOf(p.stage) ?? 'review'
    const attempt = typeof p.attempt === 'number' ? p.attempt : null
    const rawFindings = Array.isArray(p.findings)
      ? p.findings.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
      : []
    if (attempt !== null && rawFindings.length > 0) {
      reworkFindingsByStageAttempt.set(`${stage}:${attempt}`, rawFindings)
    }
  }

  const messages: TeamChatMessage[] = []
  const handledStageAttempts = new Set<string>()

  for (const st of stages) {
    const key = `${st.stage}:${st.attempt}`
    const extraFindings = reworkFindingsByStageAttempt.get(key) ?? []
    const msg = buildStageMessage(st, extraFindings)
    if (msg) {
      handledStageAttempts.add(key)
      messages.push(msg)
    }
  }

  const stageAttemptById = new Map(stages.map((s) => [s.id, s.attempt]))

  for (const ev of events) {
    const p = ev.payload ?? {}
    const stageStr = textOf(p.stage) ?? ticket.current_stage
    const stageId = textOf(p.stageId)
    const attempt =
      typeof p.attempt === 'number'
        ? p.attempt
        : stageId && stageAttemptById.has(stageId)
          ? (stageAttemptById.get(stageId) ?? null)
          : null

    if (
      ev.type === 'ManagedTicketStageCompleted' ||
      ev.type === 'ManagedTicketStageFailed' ||
      ev.type === 'ManagedTicketReworkRequested'
    ) {
      if (attempt !== null && handledStageAttempts.has(`${stageStr}:${attempt}`)) {
        continue
      }
      const agent = stageAgentOf(ev.type === 'ManagedTicketReworkRequested' ? 'review' : stageStr)
      if (ev.type === 'ManagedTicketReworkRequested') {
        const findings = Array.isArray(p.findings)
          ? p.findings.filter((f): f is string => typeof f === 'string')
          : []
        messages.push({
          id: `chat-ev-${ev.seq}`,
          senderKind: 'review',
          senderName: '评审代理',
          stageTag: '评审打回',
          timeIso: ev.occurred_at,
          text:
            findings.length > 0
              ? `发现 ${findings.length} 项需要调整的问题，已请开发代理返工修改。`
              : '评审未通过，已退回开发代理返工。',
          tone: 'warning',
          ...(findings.length > 0 ? { findings } : {}),
        })
      } else if (ev.type === 'ManagedTicketStageFailed') {
        messages.push({
          id: `chat-ev-${ev.seq}`,
          senderKind: agent.kind,
          senderName: agent.name,
          stageTag: `${agent.label}失败`,
          timeIso: ev.occurred_at,
          text: `${agent.label}阶段未能通过：${humanizeStatusPrefix(textOf(p.error) ?? '请查看排查详情')}`,
          tone: 'danger',
        })
      } else {
        messages.push({
          id: `chat-ev-${ev.seq}`,
          senderKind: agent.kind,
          senderName: agent.name,
          stageTag: agent.label,
          timeIso: ev.occurred_at,
          text: `${agent.label}阶段已完成${textOf(p.nextStage) ? `，交棒给${stageAgentOf(textOf(p.nextStage)).name}` : ''}。`,
          tone: 'success',
        })
      }
      continue
    }

    if (ev.type === 'ManagedTicketTimeoutRecovery') {
      const agent = stageAgentOf(stageStr)
      messages.push({
        id: `chat-ev-${ev.seq}`,
        senderKind: agent.kind,
        senderName: agent.name,
        stageTag: '恢复继续',
        timeIso: ev.occurred_at,
        text: '上次执行超时后已安全恢复现场，继续推进当前阶段。',
        tone: 'warning',
      })
      continue
    }

    if (ev.type === 'ManagedTicketPaused') {
      messages.push({
        id: `chat-ev-${ev.seq}`,
        senderKind: 'human',
        senderName: '我',
        stageTag: '人工控制',
        timeIso: ev.occurred_at,
        text: textOf(p.reason) ? `暂停执行（${textOf(p.reason)}）` : '已暂停任务执行。',
        isMe: true,
        tone: 'neutral',
      })
      continue
    }

    if (ev.type === 'ManagedTicketResumed') {
      messages.push({
        id: `chat-ev-${ev.seq}`,
        senderKind: 'human',
        senderName: '我',
        stageTag: '人工控制',
        timeIso: ev.occurred_at,
        text: '恢复任务继续执行。',
        isMe: true,
        tone: 'neutral',
      })
      continue
    }

    if (ev.type === 'ManagedTicketCancelled') {
      messages.push({
        id: `chat-ev-${ev.seq}`,
        senderKind: 'human',
        senderName: '我',
        stageTag: '人工控制',
        timeIso: ev.occurred_at,
        text: textOf(p.reason) ? `已取消任务（${textOf(p.reason)}）` : '已取消该任务。',
        isMe: true,
        tone: 'danger',
      })
      continue
    }

    if (ev.type === 'ManagedActionSucceeded') {
      messages.push({
        id: `chat-ev-${ev.seq}`,
        senderKind: 'land',
        senderName: '交付代理',
        stageTag: 'PR 交付',
        timeIso: ev.occurred_at,
        text: prNumber
          ? `已推送分支并创建 PR #${prNumber}，等待 CI 检查结果。`
          : '已完成远端分支推送与 PR 创建。',
        tone: 'success',
        ...(prUrl
          ? { linkHref: prUrl, linkLabel: prNumber ? `查看 PR #${prNumber}` : '查看 PR' }
          : {}),
      })
      continue
    }

    if (ev.type === 'ManagedChecksPassed') {
      messages.push({
        id: `chat-ev-${ev.seq}`,
        senderKind: 'land',
        senderName: '交付代理',
        stageTag: 'CI 通过',
        timeIso: ev.occurred_at,
        text:
          ticket.completion_target === 'merged'
            ? '全部必需 CI 检查已通过，准备自动合并。'
            : '全部必需 CI 检查已通过。',
        tone: 'success',
        ...(prUrl ? { linkHref: prUrl, linkLabel: prNumber ? `PR #${prNumber}` : '查看 PR' } : {}),
      })
      continue
    }

    if (ev.type === 'ManagedChecksFailed') {
      messages.push({
        id: `chat-ev-${ev.seq}`,
        senderKind: 'land',
        senderName: '交付代理',
        stageTag: 'CI 失败',
        timeIso: ev.occurred_at,
        text: 'PR 的 CI 检查未通过，请查看失败原因或发起复检。',
        tone: 'danger',
        ...(prUrl ? { linkHref: prUrl, linkLabel: prNumber ? `PR #${prNumber}` : '查看 PR' } : {}),
      })
      continue
    }

    if (ev.type === 'ManagedTicketCompleted') {
      const handoff = recordOf(p.handoff)
      const branch = textOf(handoff?.branch)
      messages.push({
        id: `chat-ev-${ev.seq}`,
        senderKind: 'land',
        senderName: '交付代理',
        stageTag: '已交付',
        timeIso: ev.occurred_at,
        text: branch ? `交付已完成（分支 ${branch}）。` : '本次任务交付已完成。',
        tone: 'success',
        ...(prUrl ? { linkHref: prUrl, linkLabel: prNumber ? `PR #${prNumber}` : '查看 PR' } : {}),
      })
    }
  }

  // 协作裁决问答：节点代理提问 -> 天问建议 -> 人工或天问委托答复
  const propByReqRev = new Map<string, (typeof proposals)[number]>()
  for (const prop of proposals) {
    propByReqRev.set(`${prop.request_id}:${prop.request_revision}`, prop)
  }
  const resByReqRev = new Map<string, (typeof resolutions)[number]>()
  for (const res of resolutions) {
    resByReqRev.set(`${res.request_id}:${res.request_revision}`, res)
  }

  const currentAgent = stageAgentOf(ticket.current_stage)
  for (const dec of decisions) {
    const decAgent = stageAgentOf(resolveDecisionStage(dec, events, stages, ticket.current_stage))
    messages.push({
      id: `chat-dec-${dec.id}-${dec.revision}`,
      senderKind: decAgent.kind,
      senderName: decAgent.name,
      stageTag: '请求裁决',
      timeIso: dec.created_at,
      text: dec.question,
      tone: dec.status === 'WAITING_HUMAN' ? 'warning' : 'neutral',
      badge: `v${dec.revision}`,
    })

    const prop = propByReqRev.get(`${dec.id}:${dec.revision}`)
    if (prop) {
      const { summary, detail } = extractTianwenText(prop.payload)
      const recId = textOf(prop.payload?.recommended_option_id)
      const recOpt = recId ? dec.options.find((o) => o.id === recId) : undefined
      const recLabel = recOpt ? (recOpt.label ?? recOpt.text ?? recId) : recId
      messages.push({
        id: `chat-prop-${prop.id}`,
        senderKind: 'tianwen',
        senderName: '天问',
        stageTag: '分析建议',
        timeIso: prop.created_at,
        text: summary ?? (recLabel ? `建议选择「${recLabel}」。` : '已提交分析建议。'),
        detailText: detail,
        tone: 'neutral',
      })
    }

    const res = resByReqRev.get(`${dec.id}:${dec.revision}`)
    if (res) {
      const isHuman = res.disposition === 'human_confirmed' || res.actor?.type === 'human'
      const opt = res.answer_option_id
        ? dec.options.find((o) => o.id === res.answer_option_id)
        : undefined
      const optText = opt ? (opt.label ?? opt.text ?? res.answer_option_id) : res.answer_option_id
      const replyText =
        res.answer ??
        (optText
          ? res.rationale
            ? `选择「${optText}」— ${res.rationale}`
            : `选择「${optText}」`
          : res.rationale)
      messages.push({
        id: `chat-res-${res.id}`,
        senderKind: isHuman ? 'human' : 'tianwen',
        senderName: isHuman ? '我' : '天问',
        stageTag: isHuman ? '人工裁决' : '自动裁决',
        timeIso: res.resolved_at,
        text: replyText || '已确认决策。',
        isMe: isHuman,
        tone: 'success',
      })
    }
  }

  messages.sort((a, b) => {
    const aMs = Date.parse(a.timeIso)
    const bMs = Date.parse(b.timeIso)
    if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) {
      return aMs - bMs
    }
    return a.id.localeCompare(b.id)
  })

  // 尾部实时活跃冒泡
  const activeDec = decisions[decisions.length - 1]
  const tianwenProcessing = ticket.status === 'WAITING_HUMAN' && activeDec?.status === 'PROCESSING'
  const lastProgressMsg = [...events]
    .reverse()
    .find(
      (ev) =>
        ev.type === 'ManagedTicketProgress' &&
        typeof ev.payload?.message === 'string' &&
        ev.payload.message.trim().length > 0,
    )

  if (tianwenProcessing) {
    messages.push({
      id: 'chat-live-tianwen',
      senderKind: 'tianwen',
      senderName: '天问',
      stageTag: '思考中',
      timeIso: activeDec?.updated_at ?? ticket.updated_at,
      text: '正在分析当前决策上下文并权衡风险，稍后给出建议…',
      isLive: true,
      tone: 'neutral',
    })
  } else if (ticket.status === 'RUNNING') {
    const progressText =
      typeof lastProgressMsg?.payload?.message === 'string'
        ? lastProgressMsg.payload.message.trim()
        : null
    messages.push({
      id: 'chat-live-running',
      senderKind: currentAgent.kind,
      senderName: currentAgent.name,
      stageTag: '正在处理',
      timeIso: lastProgressMsg?.occurred_at ?? ticket.updated_at,
      text: progressText
        ? `正在执行${currentAgent.label}：${progressText}`
        : `正在全力推进${currentAgent.label}阶段…`,
      isLive: true,
      tone: 'neutral',
    })
  } else if (messages.length === 0) {
    messages.push({
      id: 'chat-empty-intro',
      senderKind: 'plan',
      senderName: '规划代理',
      stageTag: humanStatusLabel(ticket.status, meta, {
        completionTarget: ticket.completion_target,
      }),
      timeIso: ticket.created_at,
      text: `工作项已就绪，当前处于${currentAgent.label}阶段（${humanStatusLabel(
        ticket.status,
        meta,
        {
          completionTarget: ticket.completion_target,
        },
      )}）。`,
      tone: 'neutral',
    })
  }

  return messages
}

/**
 * 为父 Issue（多子任务 Workflow）构建全局汇总群聊流：
 * 规划代理交代拆解结构 -> 各子任务关键证据结论（带直达子任务跳转） -> 待你处理 / 执行中实时提醒。
 */
export function buildWorkflowChatMessages(
  data: WorkflowDetailResponse,
  meta?: ConsoleMeta | null,
): TeamChatMessage[] {
  const wf = data.workflow
  const nodes = data.nodes ?? []
  const evidence = data.evidence ?? []
  const parsed = parseWorkflowRequest(wf.request, '托管工作流')
  const wfRef = extractIssueRefNumber(wf.external_issue) ?? '工作流'
  const messages: TeamChatMessage[] = []

  const nodeById = new Map(nodes.map((n) => [n.id, n]))

  if (nodes.length === 0) {
    messages.push({
      id: `wf-plan-${wf.id}`,
      senderKind: 'plan',
      senderName: '规划代理',
      stageTag: humanStatusLabel(wf.status, meta),
      timeIso: wf.created_at ?? wf.updated_at ?? '',
      text:
        wf.status === 'FAILED'
          ? `需求拆解失败：${humanizeStatusPrefix(wf.last_error ?? '请查看失败原因')}`
          : `正在分析 ${wfRef}（${parsed.title}），交付目标为「${completionTargetLabel(wf.completion_target)}」，拆解完成后将自动拉起子任务。`,
      isLive: wf.status === 'ROUTING' || wf.status === 'RUNNING',
      tone: wf.status === 'FAILED' ? 'danger' : 'neutral',
    })
    return messages
  }

  const subLabels = nodes
    .slice(0, 6)
    .map((n) => n.ticket_id ?? n.node_key ?? '')
    .filter(Boolean)
    .join('、')
  messages.push({
    id: `wf-plan-${wf.id}`,
    senderKind: 'plan',
    senderName: '规划代理',
    stageTag: '任务拆解',
    timeIso: data.graph?.committed_at ?? wf.created_at ?? wf.updated_at ?? '',
    text: `已将 ${wfRef} 拆分为 ${nodes.length} 个子任务（${subLabels}${nodes.length > 6 ? ' 等' : ''}），交付目标：${completionTargetLabel(wf.completion_target)}。`,
    tone: 'neutral',
  })

  // 仅保留有效证据的关键收据，避免旧作废记录刷屏
  const validEvidence = [...evidence]
    .filter((ev) => ev.status === 'VALID' || ev.status === '有效')
    .sort((a, b) => {
      const aTs = Date.parse(String(a.created_at ?? '')) || 0
      const bTs = Date.parse(String(b.created_at ?? '')) || 0
      return aTs - bTs
    })

  for (const ev of validEvidence) {
    const nodeId = typeof ev.node_id === 'string' ? ev.node_id : null
    const node = nodeId ? nodeById.get(nodeId) : undefined
    const receipt = receiptFromEvidence(ev)
    const agent = stageAgentOf(receipt.stage)
    const subRef = node?.ticket_id ?? node?.node_key ?? '子任务'
    const summaryText =
      receipt.claim ??
      (receipt.facts.length > 0
        ? receipt.facts.map((f) => `${f.label} ${f.value}`).join(' · ')
        : receipt.title)
    messages.push({
      id: `wf-ev-${String(ev.id ?? `${nodeId}-${receipt.stage}-${receipt.attempt}`)}`,
      senderKind: agent.kind,
      senderName: agent.name,
      stageTag: `${subRef} · ${agent.label}`,
      timeIso: String(ev.created_at ?? wf.updated_at ?? ''),
      text: summaryText,
      tone:
        receipt.tone === 'danger' ? 'danger' : receipt.tone === 'warning' ? 'warning' : 'success',
      ...(node?.ticket_task_id
        ? { jumpTaskId: node.ticket_task_id, jumpLabel: `查看 ${subRef}` }
        : {}),
    })
  }

  // 对尚未出收据或正在执行/等待人工/失败的子任务补一条当前协作消息
  for (const node of nodes) {
    const st = node.ticket_status ?? node.status ?? 'PENDING'
    const subRef = node.ticket_id ?? node.node_key ?? '子任务'
    const title = node.ticket_title ?? ''
    const needsHuman = node.decision_status === 'WAITING_HUMAN' || st === 'WAITING_HUMAN'
    const agent = stageAgentOf(node.current_stage ?? node.latest_stage ?? 'execute')
    const statusText = humanStatusLabel(st, meta, {
      completionTarget: node.ticket_completion_target ?? wf.completion_target ?? null,
      decisionStatus: node.decision_status ?? null,
    })

    if (needsHuman) {
      messages.push({
        id: `wf-node-wait-${node.id ?? subRef}`,
        senderKind: agent.kind,
        senderName: agent.name,
        stageTag: `${subRef} · 待你处理`,
        timeIso: node.activity_at ?? node.updated_at ?? wf.updated_at ?? '',
        text: node.decision_question
          ? `${subRef}（${title}）需要你确认：${node.decision_question}`
          : `${subRef}（${title}）正在等待人工裁决。`,
        tone: 'warning',
        ...(node.ticket_task_id
          ? { jumpTaskId: node.ticket_task_id, jumpLabel: `前往 ${subRef} 回复` }
          : {}),
      })
    } else if (st === 'FAILED' || st === 'PR_CHECKS_FAILED') {
      messages.push({
        id: `wf-node-fail-${node.id ?? subRef}`,
        senderKind: agent.kind,
        senderName: agent.name,
        stageTag: `${subRef} · ${statusText}`,
        timeIso: node.activity_at ?? node.updated_at ?? wf.updated_at ?? '',
        text: node.ticket_error
          ? `${subRef}（${title}）受阻：${humanizeStatusPrefix(node.ticket_error)}`
          : `${subRef}（${title}）${statusText}。`,
        tone: 'danger',
        ...(node.ticket_task_id
          ? { jumpTaskId: node.ticket_task_id, jumpLabel: `排查 ${subRef}` }
          : {}),
      })
    } else if (
      st === 'RUNNING' ||
      st === 'CHECKING' ||
      st === 'MERGING' ||
      st === 'WAITING_GATEWAY'
    ) {
      messages.push({
        id: `wf-node-live-${node.id ?? subRef}`,
        senderKind: agent.kind,
        senderName: agent.name,
        stageTag: `${subRef} · ${statusText}`,
        timeIso: node.activity_at ?? node.updated_at ?? wf.updated_at ?? '',
        text: `${subRef}（${title}）当前正在${statusText}…`,
        isLive: true,
        tone: 'neutral',
        ...(node.ticket_task_id
          ? { jumpTaskId: node.ticket_task_id, jumpLabel: `打开 ${subRef}` }
          : {}),
      })
    }
  }

  if (wf.status === 'DONE' || wf.status === 'ARCHIVED') {
    messages.push({
      id: `wf-done-${wf.id}`,
      senderKind: 'land',
      senderName: '交付代理',
      stageTag: '全部完成',
      timeIso: wf.updated_at ?? '',
      text: `${wfRef} 下的 ${nodes.length} 个子任务已全部完成并归档。`,
      tone: 'success',
    })
  }

  return messages
}
