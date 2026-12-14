/**
 * 控制台服务端纯投影辅助：状态文案、工作流请求拆解、阶段收据、时间线事件与关键节点群聊流。
 */

import { resolveValidatedRecommendedOption } from '../control/managed/decision-applicability.js'
import { isInternalSupervisoryMenuOptions } from '../control/managed/supervisor-handoff.js'
import { supervisorActionLabel, supervisorTriggerLabel } from '../shared/rescue-causality-labels.js'
import type {
  ConsoleMeta,
  DecisionRequestRecord,
  LivenessTone,
  StageReceipt,
  StageReceiptFact,
  StageReceiptTone,
  StatusTone,
  TeamChatMessage,
  TeamChatSenderKind,
  TicketDetailInput,
  TicketEventRecord,
  TicketStageRecord,
  TimelineCheck,
  TimelineEntry,
  TimelineFact,
  TimelineNarrative,
  TimelineTechnicalField,
  WorkflowDetailInput,
  WorkflowNodeSummary,
  WorkflowRecord,
} from './console-projection-types.js'

export interface ParsedWorkflowRequest {
  readonly title: string
  readonly body: string | null
  readonly sourceUrl: string | null
}

export interface NodeRetryEligibility {
  readonly canRetry: boolean
  readonly blockReason: string | null
}

const SOURCE_FOOTER_RE = /(?:^|\n+)来源[：:]\s*(https?:\/\/\S+)\s*$/
const GITHUB_ISSUE_HEADER_RE = /^GitHub\s+issue\s+\S+\s*[：:]\s*(.*)$/i
const HEADING_PREFIX_RE = /^#{1,6}\s+/

const MANAGED_STATUS_LABELS: Readonly<Record<string, string>> = {
  ROUTING: '规划中',
  PENDING: '等待前置',
  READY: '排队就绪',
  RUNNING: '进行中',
  WAITING_HUMAN: '待你处理',
  WAITING_GATEWAY: '推送交付中',
  PAUSED: '已暂停',
  PR_OPENED: 'PR 已创建',
  CHECKING: 'CI 检查中',
  PR_READY: '已完成',
  PR_CHECKS_FAILED: 'CI 未通过',
  PR_CONFLICT: 'PR 合并冲突',
  CHECK_NOT_TRIGGERED: 'CI 未触发',
  MERGING: '正在合并',
  MERGED: '已合并',
  ARCHIVED: '已完成',
  DONE: '已完成',
  FAILED: '已失败',
  CANCELLED: '已取消',
  SUCCEEDED: '已成功',
}

const STAGE_LABELS: Readonly<Record<string, string>> = {
  plan: '计划',
  execute: '开发',
  verify: '验证',
  review: '评审',
  land: '交付',
  archive: '归档',
}

const STATUS_LABELS: Readonly<Record<TicketStageRecord['status'], string>> = {
  RUNNING: '执行中',
  SUCCEEDED: '已完成',
  REUSED: '已复用',
  REWORK: '需返工',
  FAILED: '未通过',
  MUST_STOP: '已停下',
}

const NEXT_BY_STAGE: Readonly<Record<string, string>> = {
  execute: '进入验证',
  verify: '进入评审',
  review: '进入交付',
  land: '等待最终归档',
}

export const EVENT_LABELS: Readonly<Record<string, string>> = {
  ManagedTicketBound: '执行上下文绑定',
  ManagedTicketAttemptStarted: '启动执行轮次',
  ManagedTicketStageStarted: '阶段开始',
  ManagedTicketStageCompleted: '阶段完成',
  ManagedTicketStageFailed: '阶段失败',
  ManagedTicketReworkRequested: '评审打回返工',
  ManagedPrReworkRequested: 'PR 阶段退回返工',
  ManagedPrDecisionResolved: 'PR 人工拍板已记录',
  ManagedPrReviewReworkLimitReached: '外部评审返工达上限',
  ManagedMergeRedlineDowngraded: '触发红线门禁（待拍板）',
  ManagedMergeElevatedReviewDowngraded: '触发高危加审门禁（待拍板）',
  ManagedTicketTimeoutRecovery: '超时现场恢复',
  ManagedTicketProgress: '执行进展',
  ManagedTicketCompleted: '工作项完成',
  ManagedTicketPaused: '人工暂停',
  ManagedTicketResumed: '人工恢复',
  ManagedTicketCancelled: '人工取消',
  ManagedTicketLeaseExpired: '执行租约超时（待重试）',
  ManagedTicketBudgetExhausted: '已达重试上限',
  ManagedTicketTianwenStarted: '天问分析开始',
  ManagedTicketTianwenUnavailable: '天问不可用',
  ManagedTicketTianwenMemoryEscalated: '天问记忆升级',
  ManagedTicketDecisionRequested: '发起决策请求',
  ManagedTicketDecisionDelegated: '天问自动代决',
  ManagedTicketDecisionEscalated: '升级人工拍板',
  ManagedTicketDecisionAnswered: '人工已拍板确认',
  ManagedTicketDecisionOverridden: '人工已覆盖裁决',
  ManagedTicketActionQueued: '远端操作已入队',
  ManagedActionRequested: '动作请求',
  ManagedActionApplied: '动作完成',
  ManagedActionBlockedByControl: '已暂停待执行的远端动作',
  ManagedActionControlBoundary: '远端动作触发安全边界',
  ManagedActionBlocked: '远端动作已拦截',
  ManagedActionSucceeded: 'PR 远端动作成功',
  ManagedActionSucceededWhileControlled: '暂停期间远端动作已完成',
  ManagedChecksStarted: '开始检测 CI 状态',
  ManagedChecksPending: 'CI 检查进行中',
  ManagedChecksPassed: 'CI 检查全部通过',
  ManagedChecksFailed: 'CI 检查未通过',
  ManagedChecksCompleted: '检查完成',
  ManagedCheckAutoReobserved: 'CI 自动重新观测',
  ManagedHeadDriftAdopted: '分支头变更已重验采纳',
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
  ManagedSupervisorFailoverScheduled: '天问模型故障冷却重排',
  ManagedSupervisorFailoverIsolated: '天问模型不可用已隔离',
  ManagedTicketTianwenFailoverScheduled: '天问决策故障冷却重排',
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
  SideEffectApplied: '远端副作用已完成',
}

const FIELD_LABELS: Readonly<Record<string, string>> = {
  stage: '阶段',
  attempt: '尝试',
  stageId: '阶段 ID',
  baselineCommit: '基线提交',
  inputCommit: '输入提交',
  outputCommit: '产出提交',
  commit: '提交',
  completionTarget: '交付目标',
  worktreePath: '工作区',
  ticketId: '工作项',
  repoId: '仓库 ID',
  packageDigest: '包摘要',
  token: '尝试令牌',
  contextId: '上下文 ID',
  status: '阶段状态',
  error: '错误码',
  nextStage: '下一阶段',
  reworkCount: '返工次数',
  previousAttempt: '上一次尝试',
  previousInputCommit: '上一次输入提交',
  headCommit: '恢复时 HEAD',
  inputDigest: '输入摘要',
  outputDigest: '产出摘要',
  evidenceDigest: '证据摘要',
  dirtyDigest: '工作树摘要',
  changedFiles: '改动文件',
  matchedFiles: '命中受保护文件',
  fileCount: '改动文件数',
  prNumber: 'PR 编号',
  prUrl: 'PR 链接',
  headSha: '提交 SHA',
  worktreeState: '工作树状态',
  findings: '评审意见',
  reasons: '触发原因',
  handoff: '交付交接',
  usage: '用量',
  toolPlan: '执行代理',
  checks: '检查项',
  message: '消息',
  summary: '摘要',
  reason: '原因',
}

const RUN_ERROR_LABELS: Readonly<Record<string, string>> = {
  RUN_TIMEOUT: '执行超时',
  RUN_TURN_LIMIT: '单次执行轮数已用尽',
  RUN_FAILED: '执行失败',
  STAGE_TIMEOUT: '阶段超时',
  HARNESS_UNAVAILABLE: 'AI 编程工具暂不可用',
  LEASE_EXPIRED: '任务执行中断（等待自动恢复）',
  'owner lease expired': '任务执行中断（等待自动恢复）',
  TEST_FAILED: '验证测试未通过',
  STAGE_GATE_FAILED: '阶段检查未通过',
  STALE_EVIDENCE: '代码已更新，旧的评审或检查结果已失效',
  WORKSPACE_ERROR: '本地代码目录状态异常',
  REDLINE_DOWNGRADE: '命中安全红线（待人工拍板）',
  ELEVATED_DOWNGRADE: '命中高危文件加审要求（待人工拍板）',
  COMMIT_POLICY_DOWNGRADE: '提交规范检查未通过（待人工拍板）',
  PR_REVIEW_REWORK_LIMIT: '外部评审返工已达上限（待人工拍板）',
  CHECK_RED: '必需 CI 检查未通过',
  CHECK_TIMEOUT: '等待远端 CI 检查超时',
  CHECK_NOT_TRIGGERED: '远端 CI 检查尚未触发',
  MERGE_CONFLICT: 'PR 存在合并冲突',
  PR_CLOSED_UNMERGED: '远端 PR 已关闭且未合并',
  PR_MERGED_EVIDENCE_MISSING: '远端 PR 已合并（缺本地 CI 记录）',
  BUDGET_EXHAUSTED: '已达最大尝试次数上限',
}

const ROLE_LABELS: Readonly<Record<string, string>> = {
  developer: '开发代理',
  verifier: '验证代理',
  reviewer: '评审代理',
  releaser: '交付代理',
}

const PROGRESS_KIND_LABELS: Readonly<Record<string, string>> = {
  session: '会话',
  message_update: '进度',
  heartbeat: '心跳',
  tool_execution_start: '工具开始',
  tool_execution_end: '工具结束',
  tool_execution_update: '工具更新',
  turn_end: '回合结束',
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

export function isoText(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string' && value.trim()) return value
  return null
}

export function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function textOf(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

export function safeHttpUrl(value: string | null | undefined): string | null {
  if (!value) return null
  try {
    const parsed = new URL(value.trim())
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null
  } catch {
    return null
  }
}

export function shortId(id: string | null | undefined): string {
  if (!id) return '—'
  return id.length > 8 ? id.slice(0, 8) : id
}

export function shortSha(sha: string | null | undefined): string {
  if (!sha) return '—'
  return sha.length > 7 ? sha.slice(0, 7) : sha
}

export function extractIssueRefNumber(externalIssue: string | null | undefined): string | null {
  if (!externalIssue) return null
  const match = /#(\d+)/.exec(externalIssue)
  if (match?.[1]) return `#${match[1]}`
  return externalIssue
}

export function fmtClock(iso: string | null | undefined): string {
  if (!iso) return '—'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return '—'
  return new Date(ms).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}

export function fmtDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0s'
  if (ms < 1000) return `${Math.round(ms)}ms`
  const sec = ms / 1000
  if (sec < 60) return `${sec.toFixed(1)}s`
  const totalSec = Math.floor(sec)
  const mins = Math.floor(totalSec / 60)
  const remSec = totalSec % 60
  if (mins < 60) return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`
  const hours = Math.floor(mins / 60)
  const remMin = mins % 60
  if (hours < 24) return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours > 0 ? `${days} 天 ${remHours} 小时` : `${days} 天`
}

export function fmtCost(usd: string | number | null | undefined): string {
  if (usd === null || usd === undefined || usd === '') return '—'
  const n = Number(usd)
  if (!Number.isFinite(n)) return '—'
  return n < 0.01 && n > 0 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`
}

export function fmtRelativeSince(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return '暂无信号'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return '暂无信号'
  const diff = Math.max(0, nowMs - ms)
  if (diff < 60_000) return `${Math.floor(diff / 1000)} 秒前更新`
  return `${fmtDurationMs(diff)}前更新`
}

export function evaluateLiveness(
  lastProgressAt: string | null | undefined,
  silenceThresholdMs: number | null | undefined,
  nowMs = Date.now(),
): { tone: LivenessTone; label: string } {
  if (!lastProgressAt) return { tone: 'none', label: '暂无进展信号' }
  const ms = Date.parse(lastProgressAt)
  if (!Number.isFinite(ms)) return { tone: 'none', label: '暂无进展信号' }
  const age = Math.max(0, nowMs - ms)
  if (
    silenceThresholdMs !== null &&
    silenceThresholdMs !== undefined &&
    age >= silenceThresholdMs
  ) {
    return { tone: 'stuck', label: `可能卡死 · ${fmtRelativeSince(lastProgressAt, nowMs)}` }
  }
  if (age > 30_000) {
    return { tone: 'silent', label: `沉默 · ${fmtRelativeSince(lastProgressAt, nowMs)}` }
  }
  return { tone: 'active', label: `执行中 · ${fmtRelativeSince(lastProgressAt, nowMs)}` }
}

export function humanStatusLabel(
  status: string,
  meta?: ConsoleMeta | null,
  opts?: {
    readonly completionTarget?: string | null | undefined
    readonly decisionStatus?: string | null | undefined
  },
): string {
  const key = status.trim()
  if (!key) return '状态未知'
  if (key === 'WAITING_HUMAN' && opts?.decisionStatus === 'PROCESSING') {
    return '天问处理中'
  }
  if (key === 'PR_READY' && opts?.completionTarget === 'merged') {
    return '待自动合并'
  }
  return MANAGED_STATUS_LABELS[key] ?? meta?.managedStatusLabels?.[key] ?? '状态未知'
}

export function statusToneOf(
  status: string,
  opts?: {
    readonly needsHuman?: boolean
    readonly decisionStatus?: string | null
    readonly controlMode?: string | null
    readonly completionTarget?: string | null | undefined
  },
): StatusTone {
  const key = status.trim()
  if (key === 'FAILED' || key === 'PR_CHECKS_FAILED' || key === 'CANCELLED') {
    return 'failed'
  }
  if (key === 'PR_READY' && opts?.completionTarget === 'merged') {
    return 'running'
  }
  if (
    key === 'DONE' ||
    key === 'PR_READY' ||
    key === 'MERGED' ||
    key === 'ARCHIVED' ||
    key === 'SUCCEEDED'
  ) {
    return 'done'
  }
  if (opts?.needsHuman) return 'waiting'
  if (opts?.controlMode === 'paused') return 'paused'
  if (opts?.decisionStatus === 'PROCESSING' && key === 'WAITING_HUMAN') return 'running'
  if (key === 'PAUSED') return 'paused'
  if (key === 'WAITING_HUMAN') return 'waiting'
  if (key === 'PENDING' || key === 'READY') return 'neutral'
  if (
    key === 'RUNNING' ||
    key === 'CHECKING' ||
    key === 'PR_OPENED' ||
    key === 'ROUTING' ||
    key === 'WAITING_GATEWAY' ||
    key === 'MERGING'
  ) {
    return 'running'
  }
  return 'neutral'
}

export function humanizeStatusPrefix(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return text
  const direct = RUN_ERROR_LABELS[trimmed] ?? RUN_ERROR_LABELS[trimmed.toLowerCase()]
  if (direct) return direct
  const match = /^([A-Z][A-Z0-9_]*|S-[A-Z_]+):\s*([\s\S]+)$/.exec(trimmed)
  if (!match?.[1] || !match[2]) {
    if (/^owner lease expired\b/i.test(trimmed)) {
      return trimmed.replace(/^owner lease expired[:\s]*/i, '任务执行中断（等待自动恢复）')
    }
    return text
  }
  const code = match[1]
  const rest = match[2].trim()
  const errLabel = RUN_ERROR_LABELS[code]
  if (errLabel) return rest ? `${errLabel}：${rest}` : errLabel
  const label = humanStatusLabel(code)
  if (label === '状态未知') return text
  return `${label}：${rest}`
}

function summarizeTitle(text: string, maxLen = 60): string {
  const firstSentence = /[。！？]|\.\s/.exec(text)
  if (firstSentence !== null) {
    const end = firstSentence.index + 1
    if (end >= 12 && end <= 72) return text.slice(0, end).trim()
  }
  const chars = Array.from(text)
  if (chars.length <= maxLen) return text
  return `${chars.slice(0, maxLen).join('').trimEnd()}…`
}

function parsePlainContent(
  content: string,
  fallbackTitle: string,
): { readonly title: string; readonly body: string | null } {
  const trimmed = content.trim()
  if (!trimmed) return { title: fallbackTitle, body: null }
  const lines = trimmed.split('\n')
  const firstLine = (lines[0] ?? '').trim()
  const rest = lines.slice(1).join('\n').trim()
  if (rest.length > 0) {
    const cleanFirst = firstLine.replace(HEADING_PREFIX_RE, '').trim()
    if (Array.from(cleanFirst).length <= 80) {
      return { title: cleanFirst || fallbackTitle, body: rest }
    }
    return { title: summarizeTitle(cleanFirst), body: trimmed }
  }
  const clean = trimmed.replace(HEADING_PREFIX_RE, '').trim()
  if (!clean) return { title: fallbackTitle, body: null }
  if (Array.from(clean).length <= 60) return { title: clean, body: null }
  return { title: summarizeTitle(clean), body: clean }
}

/** 将 `managed_workflow.request` 拆分为标题、正文与可选来源 URL。 */
export function parseWorkflowRequest(
  request: string | null | undefined,
  fallbackTitle = '托管工作流',
): ParsedWorkflowRequest {
  if (typeof request !== 'string' || !request.trim()) {
    return { title: fallbackTitle, body: null, sourceUrl: null }
  }
  const normalized = request.replace(/\r\n?/g, '\n').trim()
  let sourceUrl: string | null = null
  let content = normalized
  const footerMatch = SOURCE_FOOTER_RE.exec(normalized)
  if (footerMatch !== null) {
    sourceUrl = footerMatch[1] ?? null
    content = normalized.slice(0, footerMatch.index).trimEnd()
  }
  if (!content) return { title: fallbackTitle, body: null, sourceUrl }

  const lines = content.split('\n')
  const firstLine = (lines[0] ?? '').trim()
  const rest = lines.slice(1).join('\n').trim()
  const githubMatch = GITHUB_ISSUE_HEADER_RE.exec(firstLine)
  if (githubMatch !== null) {
    const headerTitle = (githubMatch[1] ?? '').trim()
    if (headerTitle) return { title: headerTitle, body: rest || null, sourceUrl }
    if (rest) {
      const derived = parsePlainContent(rest, fallbackTitle)
      return { title: derived.title, body: derived.body ?? rest, sourceUrl }
    }
    return { title: fallbackTitle, body: null, sourceUrl }
  }

  const plain = parsePlainContent(content, fallbackTitle)
  return { title: plain.title, body: plain.body, sourceUrl }
}

export function workflowDisplayTitle(
  request: string | null | undefined,
  fallbackTitle = '未命名工作流',
): string {
  return parseWorkflowRequest(request, fallbackTitle).title
}

export function completionTargetLabel(target: unknown): string {
  const raw = typeof target === 'string' && target ? target : 'branch_ready'
  if (raw === 'branch_ready') return '交付本地分支'
  if (raw === 'pr_ready') return 'PR 检查通过'
  if (raw === 'merged') return '自动合并'
  return raw.replaceAll('_', ' ')
}

export function evaluateWorkflowNodeRetry(
  node: WorkflowNodeSummary,
  workflowStatus: string | null | undefined,
  workflowCompletionTarget: string | null | undefined,
): NodeRetryEligibility {
  if (node.status !== 'FAILED') return { canRetry: false, blockReason: null }
  if (workflowStatus !== 'PAUSED') {
    return { canRetry: false, blockReason: '仅暂停中的工作流支持重试子任务' }
  }
  if (!node.ticket_task_id) {
    return { canRetry: false, blockReason: '子任务尚未启动，请重试整个工作流或等待规划完成' }
  }
  const ticketStatus = node.ticket_status ?? ''
  const target = node.ticket_completion_target ?? workflowCompletionTarget ?? 'branch_ready'
  const archiveOnly =
    (target === 'branch_ready' && ticketStatus === 'DONE') ||
    (target === 'pr_ready' && ticketStatus === 'PR_READY') ||
    (target === 'merged' && ticketStatus === 'MERGED')
  if (archiveOnly) return { canRetry: true, blockReason: null }
  if (node.has_bound_pr === true) {
    return { canRetry: false, blockReason: '已关联 PR，请前往工作台同步远端状态' }
  }
  if (ticketStatus !== 'READY' && ticketStatus !== 'PAUSED') {
    return {
      canRetry: false,
      blockReason: `子任务当前为「${humanStatusLabel(ticketStatus || 'FAILED')}」，暂不可直接重试`,
    }
  }
  if (
    typeof node.ticket_attempts === 'number' &&
    typeof node.ticket_max_attempts === 'number' &&
    node.ticket_attempts >= node.ticket_max_attempts
  ) {
    return { canRetry: false, blockReason: '已达重试上限' }
  }
  return { canRetry: true, blockReason: null }
}

export function evaluateWorkflowRetry(
  workflow: WorkflowRecord | null | undefined,
  nodes: readonly WorkflowNodeSummary[],
): NodeRetryEligibility {
  if (workflow?.status !== 'PAUSED') return { canRetry: false, blockReason: null }
  if ((workflow.current_graph_version ?? 0) === 0) return { canRetry: true, blockReason: null }
  const failedNodes = nodes.filter((n) => n.status === 'FAILED')
  if (failedNodes.length === 0) {
    const errText = workflow.last_error?.trim() ?? ''
    const recoverablePause =
      errText !== '' &&
      !errText.startsWith('PAUSED_BY_USER') &&
      !errText.startsWith('MANUALLY_PAUSED')
    if (recoverablePause) {
      const byKey = new Map(nodes.map((n) => [n.node_key, n]))
      const hasPendingMaterializable = nodes.some(
        (n) =>
          n.status === 'PENDING' &&
          !n.ticket_task_id &&
          (n.depends_on ?? []).every((dep) => byKey.get(dep)?.status === 'ARCHIVED'),
      )
      if (hasPendingMaterializable) return { canRetry: true, blockReason: null }
    }
    return { canRetry: false, blockReason: '暂无失败子任务可重试' }
  }
  const evaluations = failedNodes.map((n) =>
    evaluateWorkflowNodeRetry(n, workflow.status, workflow.completion_target),
  )
  if (evaluations.some((ev) => ev.canRetry)) return { canRetry: true, blockReason: null }
  return {
    canRetry: false,
    blockReason:
      evaluations.find((ev) => ev.blockReason)?.blockReason ?? '失败子任务当前不可自动重试',
  }
}

export function claimFromResult(result: Record<string, unknown> | null | undefined): string | null {
  const record = recordOf(result)
  if (!record) return null
  const raw = textOf(record.claim) ?? textOf(record.headline)
  if (raw === null) return null
  const text = raw.replace(/\s+/g, ' ')
  return text.length > 160 ? `${text.slice(0, 157)}…` : text
}

export function openFindingsCount(result: Record<string, unknown> | null | undefined): number {
  const review = recordOf(recordOf(result)?.review)
  const findings = review?.findings
  if (!Array.isArray(findings)) return 0
  return findings.filter((finding) => recordOf(finding)?.disposition === 'open').length
}

export function stageRecoveryAction(record: TicketStageRecord | null | undefined): string | null {
  return textOf(recordOf(recordOf(recordOf(record?.evidence)?.recovery)?.selection)?.action)
}

export function receiptFromStage(record: TicketStageRecord): StageReceipt {
  const stageLabel = STAGE_LABELS[record.stage] ?? record.stage
  const statusLabel = STATUS_LABELS[record.status]
  const result = recordOf(record.result)
  const evidence = recordOf(record.evidence)
  const facts: StageReceiptFact[] = []

  if (record.status !== 'RUNNING') {
    if (record.stage === 'execute') {
      const succeeded = record.status === 'SUCCEEDED' || record.status === 'REUSED'
      const commit = succeeded ? (textOf(result?.commit) ?? record.output_commit) : null
      if (commit) facts.push({ label: '提交', value: shortSha(commit), mono: true })
      else {
        const checkpointSha = textOf(recordOf(evidence?.execute_checkpoint)?.head_commit)
        if (checkpointSha)
          facts.push({ label: '候选存档', value: shortSha(checkpointSha), mono: true })
      }
      if (recordOf(record.evidence)?.adopted_commit !== undefined) {
        facts.push({ label: '来源', value: '采纳已有提交' })
      }
    } else if (record.stage === 'verify') {
      const pv = recordOf(evidence?.project_verification)
      const remoteChecks = Array.isArray(pv?.remote) ? pv.remote : []
      const checks = (Array.isArray(result?.checks) ? result.checks : [])
        .map((c) => recordOf(c))
        .filter((c): c is Record<string, unknown> => c !== null)
      if (checks.length > 0) {
        const passed = checks.filter((c) => c.passed === true && c.exit_code === 0).length
        const failed = checks.length - passed
        facts.push({
          label: '检查',
          value:
            failed > 0
              ? `${passed}/${checks.length} 通过 · ${failed} 失败`
              : `${passed}/${checks.length} 通过`,
        })
      } else if (pv?.status === 'executed' && remoteChecks.length > 0) {
        facts.push({ label: '检查', value: `0 条本地 · 待远端核验（${remoteChecks.length} 条）` })
      }
    } else if (record.stage === 'review') {
      const review = recordOf(result?.review)
      if (review) {
        const open = openFindingsCount(result)
        facts.push({ label: '评审', value: open === 0 ? '无未决问题' : `${open} 条待处理意见` })
        const commit = textOf(review.reviewed_commit)
        if (commit) facts.push({ label: '评审提交', value: shortSha(commit), mono: true })
      }
    } else if (record.stage === 'land') {
      const land = recordOf(result?.land)
      if (land) {
        const branch = textOf(land.branch)
        if (branch) facts.push({ label: '分支', value: branch, mono: true })
        const commit = textOf(land.commit)
        if (commit) facts.push({ label: '提交', value: shortSha(commit), mono: true })
      }
    }
    const startedIso = isoText(record.started_at)
    const endedIso = isoText(record.ended_at)
    if (startedIso && endedIso) {
      const dur = Date.parse(endedIso) - Date.parse(startedIso)
      if (Number.isFinite(dur) && dur > 0) facts.push({ label: '耗时', value: fmtDurationMs(dur) })
    }
    if (record.status === 'FAILED' || record.status === 'MUST_STOP') {
      const rawError = record.error ?? (typeof result?.reason === 'string' ? result.reason : null)
      if (rawError) {
        const human = humanizeStatusPrefix(rawError)
        facts.push({ label: '错误', value: human.length > 80 ? `${human.slice(0, 77)}…` : human })
      }
    }
  }

  const recovery = stageRecoveryAction(record)
  const next =
    record.status === 'RUNNING'
      ? null
      : record.status === 'REWORK'
        ? '回到开发'
        : record.status === 'FAILED'
          ? recovery === 'reverify'
            ? '等待系统自动重验'
            : recovery === 'retry_stage'
              ? '等待系统自动重试'
              : recovery === 'rework'
                ? '回到开发'
                : '等待人工处理'
          : record.status === 'MUST_STOP'
            ? '等待人工处理'
            : (NEXT_BY_STAGE[record.stage] ?? null)

  const tone: StageReceiptTone =
    record.status === 'FAILED' || record.status === 'MUST_STOP'
      ? 'danger'
      : record.status === 'REWORK'
        ? 'warning'
        : record.status === 'RUNNING'
          ? 'neutral'
          : 'success'

  return {
    stage: record.stage,
    stageLabel,
    attempt: record.attempt,
    status: record.status,
    title: `${stageLabel} · ${statusLabel}（第 ${record.attempt} 次尝试）`,
    claim: record.status === 'RUNNING' ? null : claimFromResult(result),
    facts: facts.slice(0, 4),
    next,
    tone,
  }
}

export function receiptFromEvidence(record: Record<string, unknown>): StageReceipt {
  const result = recordOf(record.result)
  const stage = textOf(record.stage) ?? 'execute'
  const resultStatus = textOf(result?.status)
  const evidenceValid = record.status === 'VALID' || record.status === '有效'
  const status: TicketStageRecord['status'] =
    resultStatus === 'rework'
      ? 'REWORK'
      : resultStatus === 'blocked' || resultStatus === 'must_stop'
        ? 'MUST_STOP'
        : resultStatus === 'completed'
          ? 'SUCCEEDED'
          : evidenceValid
            ? 'SUCCEEDED'
            : 'FAILED'
  const rawAttempt = record.attempt
  const attempt =
    typeof rawAttempt === 'number' && Number.isFinite(rawAttempt)
      ? rawAttempt
      : typeof rawAttempt === 'string' && Number.isFinite(Number(rawAttempt))
        ? Number(rawAttempt)
        : 1
  const at =
    isoText(record.created_at) ?? isoText(record.observed_at) ?? isoText(record.updated_at) ?? ''
  return receiptFromStage({
    id: String(record.id ?? `${stage}-${attempt}`),
    task_id: String(record.task_id ?? ''),
    stage: stage as TicketStageRecord['stage'],
    attempt,
    status,
    baseline_commit: textOf(record.baseline_commit) ?? '',
    input_commit: textOf(record.input_commit) ?? '',
    output_commit: textOf(record.output_commit) ?? textOf(record.input_commit),
    result,
    evidence: recordOf(record.evidence),
    usage: recordOf(record.usage),
    error: textOf(record.error) ?? textOf(result?.reason),
    started_at: at,
    ended_at: at || null,
  })
}

function numeric(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) {
    return Number(value)
  }
  return null
}

function humanError(error: string | null | undefined): string {
  if (!error) return '执行失败'
  const direct = RUN_ERROR_LABELS[error] ?? RUN_ERROR_LABELS[error.toLowerCase()]
  if (direct) return direct
  if (error.startsWith('S-')) return humanStatusLabel(error, null)
  return humanizeStatusPrefix(error)
}

function tokensLabel(value: unknown): string | null {
  const n = numeric(value)
  if (n === null) return null
  if (n >= 10000) return `${(n / 10000).toFixed(1)} 万`
  return n.toLocaleString('zh-CN')
}

function usageLabels(usage: Record<string, unknown> | null | undefined): {
  cost: string | null
  tokens: string | null
} {
  if (!usage) return { cost: null, tokens: null }
  const cost = numeric(usage.cost_usd)
  const input = numeric(usage.tokens_in)
  const output = numeric(usage.tokens_out)
  return {
    cost: cost === null ? null : fmtCost(cost),
    tokens:
      input !== null || output !== null
        ? `${tokensLabel(input) ?? '—'} 输入 / ${tokensLabel(output) ?? '—'} 输出`
        : null,
  }
}

function findStage(
  payload: Record<string, unknown>,
  stages: readonly TicketStageRecord[],
): TicketStageRecord | null {
  const stageId = textOf(payload.stageId)
  if (stageId) {
    const byId = stages.find((st) => st.id === stageId)
    if (byId) return byId
  }
  const stage = textOf(payload.stage)
  const attempt = numeric(payload.attempt)
  if (!stage) return null
  return (
    stages.find(
      (st) =>
        st.stage === stage &&
        (attempt === null || st.attempt === attempt) &&
        st.status !== 'RUNNING',
    ) ??
    stages.find((st) => st.stage === stage && (attempt === null || st.attempt === attempt)) ??
    null
  )
}

function firstLine(value: unknown, max = 96): string | null {
  const raw = textOf(value)
  if (!raw) return null
  const line =
    raw
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) ?? raw
  return line.length > max ? `${line.slice(0, max)}…` : line
}

function extractChecksFromResult(
  result: Record<string, unknown> | null | undefined,
): TimelineCheck[] {
  const checks = result?.checks
  if (!Array.isArray(checks)) return []
  return checks
    .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
    .map((item) => ({
      command: textOf(item.command) ?? '未记录命令',
      passed: item.passed === true || item.exit_code === 0,
      detail: firstLine(item.output_excerpt),
    }))
}

function actionKindLabel(kind: string): string {
  if (kind === 'push_and_pr') return '推送并创建 PR'
  if (kind === 'merge_pr') return '合并 PR'
  if (kind === 'push') return '推送代码'
  if (kind === 'commit') return '提交'
  return kind
}

function compactValue(value: unknown): string {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'boolean') return value ? '是' : '否'
  if (typeof value === 'number') return String(value)
  if (typeof value === 'string') {
    return value.length > 120 ? `${value.slice(0, 120)}…（共 ${value.length} 字）` : value
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '空'
    const parts = value.slice(0, 4).map((item) => compactValue(item))
    return `${value.length} 项${parts.length ? `：${parts.join('、')}` : ''}`
  }
  if (typeof value === 'object') {
    const json = JSON.stringify(value)
    return json.length > 160 ? `${json.slice(0, 160)}…` : json
  }
  return String(value)
}

function sanitizeRaw(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    return value.length > 240 ? `${value.slice(0, 240)}…（共 ${value.length} 字，已截断）` : value
  }
  if (Array.isArray(value)) {
    const next = value.slice(0, 20).map((item) => sanitizeRaw(item, depth + 1))
    if (value.length > 20) next.push(`…另有 ${value.length - 20} 项`)
    return next
  }
  if (typeof value === 'object' && value !== null) {
    if (depth >= 4) return '[深层对象已折叠]'
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        sanitizeRaw(v, depth + 1),
      ]),
    )
  }
  return value
}

function techFieldsFor(
  rawType: string,
  payload: Record<string, unknown>,
  stage: TicketStageRecord | null,
): TimelineTechnicalField[] {
  const fields: TimelineTechnicalField[] = [
    { label: '事件类型', value: EVENT_LABELS[rawType] ?? rawType },
  ]
  const stageName = textOf(payload.stage) ?? stage?.stage
  if (stageName) fields.push({ label: '阶段', value: STAGE_LABELS[stageName] ?? stageName })
  const attempt = numeric(payload.attempt) ?? stage?.attempt ?? null
  if (attempt !== null) fields.push({ label: '尝试', value: `第 ${attempt} 次` })
  const stageId = textOf(payload.stageId) ?? stage?.id
  if (stageId) {
    fields.push({ label: '阶段 ID', value: shortId(stageId), mono: true, title: stageId })
  }
  for (const [key, value] of Object.entries(payload)) {
    const label = FIELD_LABELS[key]
    if (!label) {
      if (['stage', 'attempt', 'stageId', 'status', 'stageStatus'].includes(key)) continue
      fields.push({ label: key, value: compactValue(value), mono: true })
      continue
    }
    if (key === 'stage' || key === 'attempt' || key === 'stageId') continue
    if (['inputCommit', 'outputCommit', 'commit', 'baselineCommit', 'headSha'].includes(key)) {
      const sha = textOf(value)
      if (sha) fields.push({ label, value: shortSha(sha), mono: true, title: sha })
      continue
    }
    if (key === 'worktreePath') {
      const p = textOf(value)
      if (p) {
        fields.push({
          label,
          value: p.split('/').filter(Boolean).slice(-1).join('/'),
          mono: true,
          title: p,
        })
      }
      continue
    }
    if (
      [
        'repoId',
        'packageDigest',
        'contextId',
        'token',
        'dirtyDigest',
        'inputDigest',
        'outputDigest',
        'evidenceDigest',
      ].includes(key)
    ) {
      const raw = textOf(value)
      if (raw) {
        fields.push({
          label,
          value:
            key === 'repoId' || key === 'contextId' || key === 'token'
              ? shortId(raw)
              : raw.slice(0, 12),
          mono: true,
          title: raw,
        })
      }
      continue
    }
    if ((key === 'changedFiles' || key === 'matchedFiles') && Array.isArray(value)) {
      const files = value.filter((f): f is string => typeof f === 'string')
      fields.push({ label, value: `${files.length} 个文件`, title: files.join('\n') })
      continue
    }
    if (key === 'checks' && Array.isArray(value)) {
      fields.push({ label, value: `${value.length} 项` })
      continue
    }
    if (key === 'completionTarget') {
      fields.push({ label, value: completionTargetLabel(value) })
      continue
    }
    if (key === 'error') {
      fields.push({ label: '错误', value: humanError(textOf(value)) })
      continue
    }
    if (key === 'usage') {
      const labels = usageLabels(recordOf(value))
      fields.push({
        label,
        value: [labels.cost, labels.tokens].filter(Boolean).join(' · ') || '未记录',
      })
      continue
    }
    if (key === 'toolPlan') {
      const plan = recordOf(value) ?? {}
      fields.push({
        label,
        value: [textOf(plan.role), textOf(plan.harness)].filter(Boolean).join(' · ') || '未记录',
      })
      continue
    }
    if (key === 'handoff') {
      const h = recordOf(value) ?? {}
      const branch = textOf(h.branch)
      const kind = textOf(recordOf(h.action_intent)?.kind)
      fields.push({
        label,
        value:
          [branch ? `分支 ${branch}` : null, kind ? actionKindLabel(kind) : null]
            .filter(Boolean)
            .join(' · ') || '未记录',
        ...(branch ? { title: branch } : {}),
      })
      continue
    }
    if ((key === 'findings' || key === 'reasons') && Array.isArray(value)) {
      fields.push({ label, value: `${value.length} 条` })
      continue
    }
    fields.push({ label, value: compactValue(value) })
  }
  return fields
}

function stageFactsForTimeline(
  stage: TicketStageRecord | null,
  payload: Record<string, unknown>,
  options: { duration: boolean; output: boolean } = { duration: true, output: true },
): TimelineFact[] {
  const facts: TimelineFact[] = []
  if (options.duration && stage?.started_at && stage.ended_at) {
    const startMs = Date.parse(isoText(stage.started_at) ?? '')
    const endMs = Date.parse(isoText(stage.ended_at) ?? '')
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      facts.push({ label: '耗时', value: fmtDurationMs(endMs - startMs) })
    }
  }
  const inputSha = textOf(payload.inputCommit ?? stage?.input_commit)
  if (inputSha)
    facts.push({ label: '输入提交', value: shortSha(inputSha), mono: true, title: inputSha })
  if (options.output) {
    const isSucceededStage =
      stage === null || stage.status === 'SUCCEEDED' || stage.status === 'REUSED'
    const outSha = isSucceededStage
      ? textOf(payload.outputCommit ?? stage?.output_commit)
      : textOf(payload.outputCommit)
    if (outSha)
      facts.push({ label: '产出提交', value: shortSha(outSha), mono: true, title: outSha })
  }
  return facts
}

function usageFact(
  stage: TicketStageRecord | null,
  payload: Record<string, unknown>,
): TimelineFact | null {
  const labels = usageLabels(
    (stage?.usage as Record<string, unknown> | null) ?? recordOf(payload.usage),
  )
  if (!labels.cost && !labels.tokens) return null
  return { label: '消耗', value: [labels.cost, labels.tokens].filter(Boolean).join(' · ') }
}

export function describeTimelineEvent(
  rawType: string,
  payload: Record<string, unknown>,
  stages: readonly TicketStageRecord[],
): TimelineNarrative | null {
  const stage = findStage(payload, stages)
  const stageName =
    STAGE_LABELS[textOf(payload.stage) ?? stage?.stage ?? ''] ??
    textOf(payload.stage) ??
    stage?.stage ??
    '执行'
  const attempt = numeric(payload.attempt) ?? stage?.attempt ?? null
  const base = {
    checks: [] as TimelineCheck[],
    findings: [] as string[],
    files: [] as string[],
    techRaw: sanitizeRaw(payload) as Record<string, unknown>,
  }

  if (rawType === 'ManagedTicketBound') {
    const facts: TimelineFact[] = []
    const baseline = textOf(payload.baselineCommit)
    if (baseline)
      facts.push({ label: '基线', value: shortSha(baseline), mono: true, title: baseline })
    facts.push({ label: '交付目标', value: completionTargetLabel(payload.completionTarget) })
    const wt = textOf(payload.worktreePath)
    if (wt) {
      facts.push({
        label: '工作区',
        value: wt.split('/').filter(Boolean).slice(-1)[0] ?? wt,
        mono: true,
        title: wt,
      })
    }
    return {
      ...base,
      summary: '执行环境已就绪',
      facts,
      techFields: techFieldsFor(rawType, payload, stage),
    }
  }

  if (rawType === 'ManagedTicketAttemptStarted') {
    return {
      ...base,
      summary: `开始${stageName} · 第 ${attempt ?? 1} 次尝试`,
      facts: [
        { label: '阶段', value: stageName },
        { label: '尝试', value: `第 ${attempt ?? 1} 次` },
      ],
      techFields: techFieldsFor(rawType, payload, stage),
    }
  }

  if (rawType === 'ManagedTicketStageStarted') {
    const facts = stageFactsForTimeline(stage, payload, { duration: false, output: false })
    const role = textOf(recordOf(payload.toolPlan)?.role)
    if (role) facts.push({ label: '执行方', value: ROLE_LABELS[role] ?? role })
    return {
      ...base,
      summary: `开始${stageName} · 第 ${attempt ?? 1} 次尝试`,
      facts,
      techFields: techFieldsFor(rawType, payload, stage),
    }
  }

  if (rawType === 'ManagedTicketStageCompleted') {
    const checks = extractChecksFromResult(stage?.result ?? null)
    const passed = checks.filter((c) => c.passed).length
    const facts = stageFactsForTimeline(stage, payload)
    const usage = usageFact(stage, payload)
    if (usage) facts.push(usage)
    const next = textOf(payload.nextStage)
    if (next) facts.push({ label: '下一步', value: `进入${STAGE_LABELS[next] ?? next}` })
    return {
      ...base,
      summary:
        checks.length > 0
          ? `${stageName}完成 · ${passed}/${checks.length} 项检查通过`
          : `${stageName}完成`,
      facts,
      checks,
      techFields: techFieldsFor(rawType, payload, stage),
    }
  }

  if (rawType === 'ManagedTicketStageFailed') {
    const error = humanError(textOf(payload.error) ?? stage?.error)
    const facts = stageFactsForTimeline(stage, payload)
    const usage = usageFact(stage, payload)
    if (usage) facts.push(usage)
    return {
      ...base,
      summary: `${stageName}失败 · ${error}`,
      facts,
      techFields: techFieldsFor(rawType, payload, stage),
    }
  }

  if (rawType === 'ManagedTicketTimeoutRecovery') {
    const previousAttempt = numeric(payload.previousAttempt)
    const files = Array.isArray(payload.changedFiles)
      ? payload.changedFiles.filter((f): f is string => typeof f === 'string')
      : []
    const facts: TimelineFact[] = []
    if (attempt !== null) facts.push({ label: '当前尝试', value: `第 ${attempt} 次` })
    if (files.length > 0) facts.push({ label: '保留改动', value: `${files.length} 个文件` })
    if (textOf(payload.worktreeState)) {
      facts.push({
        label: '本地代码区',
        value: payload.worktreeState === 'dirty' ? '有未提交改动' : String(payload.worktreeState),
      })
    }
    return {
      ...base,
      summary: previousAttempt !== null ? `从第 ${previousAttempt} 次尝试恢复` : '超时后恢复执行',
      facts,
      files,
      techFields: techFieldsFor(rawType, payload, stage),
    }
  }

  if (rawType === 'ManagedTicketReworkRequested') {
    const findings = Array.isArray(payload.findings)
      ? payload.findings.filter((item): item is string => typeof item === 'string')
      : []
    const reworkCount = numeric(payload.reworkCount)
    const facts: TimelineFact[] = []
    if (reworkCount !== null) facts.push({ label: '返工', value: `第 ${reworkCount} 次` })
    if (findings.length > 0) facts.push({ label: '评审意见', value: `${findings.length} 条` })
    return {
      ...base,
      summary: `${stageName}打回 · ${findings.length} 项问题`,
      facts,
      findings,
      techFields: techFieldsFor(rawType, payload, stage),
    }
  }

  if (
    rawType === 'ManagedMergeRedlineDowngraded' ||
    rawType === 'ManagedMergeElevatedReviewDowngraded'
  ) {
    const reasons = Array.isArray(payload.reasons)
      ? payload.reasons.filter((item): item is string => typeof item === 'string')
      : []
    const files = Array.isArray(payload.matchedFiles)
      ? payload.matchedFiles.filter((item): item is string => typeof item === 'string')
      : []
    const prNumber = numeric(payload.prNumber)
    const headSha = textOf(payload.headSha)
    const facts: TimelineFact[] = []
    if (prNumber !== null) facts.push({ label: '关联 PR', value: `#${prNumber}` })
    if (headSha)
      facts.push({ label: '候选提交', value: shortSha(headSha), mono: true, title: headSha })
    if (files.length > 0)
      facts.push({ label: '命中文件', value: `${files.length} 个`, tone: 'warning' })
    return {
      ...base,
      summary:
        rawType === 'ManagedMergeElevatedReviewDowngraded'
          ? '触发高危路径加审门禁 · 转交人工拍板'
          : '触发自动合并红线 · 转交人工拍板',
      facts,
      findings: reasons,
      files,
      techFields: techFieldsFor(rawType, payload, stage),
    }
  }

  if (rawType === 'ManagedTicketCompleted') {
    const handoff = recordOf(payload.handoff)
    const branch = textOf(handoff?.branch)
    const intentKind = textOf(recordOf(handoff?.action_intent)?.kind)
    const facts: TimelineFact[] = []
    if (branch) facts.push({ label: '交付分支', value: branch, mono: true })
    const sha = textOf(payload.commit ?? handoff?.commit)
    if (sha) facts.push({ label: '提交', value: shortSha(sha), mono: true, title: sha })
    facts.push({ label: '交付目标', value: completionTargetLabel(payload.completionTarget) })
    if (intentKind && payload.completionTarget !== 'branch_ready') {
      facts.push({ label: 'PR 动作', value: `${actionKindLabel(intentKind)}（排队执行中）` })
    }
    return {
      ...base,
      summary: '已完成交付',
      facts,
      techFields: techFieldsFor(rawType, payload, stage),
    }
  }

  if (rawType !== 'ManagedTicketProgress') return null
  return { ...base, summary: '', facts: [], techFields: techFieldsFor(rawType, payload, stage) }
}

export function mergeAttemptStarts(entries: readonly TimelineEntry[]): TimelineEntry[] {
  const started = new Set<string>()
  for (const entry of entries) {
    const p = entry.payload ?? {}
    if (entry.rawType !== 'ManagedTicketStageStarted') continue
    const stage = textOf(p.stage)
    const attempt = numeric(p.attempt)
    if (stage && attempt !== null) started.add(`${stage}|${attempt}`)
  }
  return entries.filter((entry) => {
    if (entry.rawType !== 'ManagedTicketAttemptStarted') return true
    const p = entry.payload ?? {}
    const stage = textOf(p.stage)
    const attempt = numeric(p.attempt)
    if (!stage || attempt === null) return true
    return !started.has(`${stage}|${attempt}`)
  })
}

export function enrichTimelineDetails(
  entries: readonly TimelineEntry[],
  stages: readonly TicketStageRecord[],
): TimelineEntry[] {
  return entries.map((entry) => {
    const narrative = describeTimelineEvent(entry.rawType, entry.payload ?? {}, stages)
    if (!narrative) return entry
    return {
      ...entry,
      summary: narrative.summary || entry.summary,
      facts: narrative.facts,
      checks: narrative.checks,
      findings: narrative.findings,
      files: narrative.files,
      techFields: narrative.techFields,
      techRaw: narrative.techRaw,
    }
  })
}

export function stageDisplayName(stage: string): string {
  const map: Readonly<Record<string, string>> = {
    plan: '计划',
    execute: '开发',
    verify: '验证',
    review: '评审',
    land: '交付',
  }
  return map[stage] ?? stage
}

export function stageActorLabel(stage: string | null | undefined): {
  name: string
  kind: TimelineEntry['actorKind']
} {
  if (stage === 'execute') return { name: '开发代理', kind: 'dev' }
  if (stage === 'verify') return { name: '验证代理', kind: 'verify' }
  if (stage === 'review') return { name: '评审代理', kind: 'review' }
  if (stage === 'land') return { name: '交付代理', kind: 'dev' }
  return { name: '执行代理', kind: 'system' }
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
    const attempt = numeric(p.attempt)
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
    if (
      ['message', 'summary', 'reason'].some(
        (key) => typeof p[key] === 'string' && String(p[key]).trim(),
      )
    ) {
      bucket.run.readableMessages.push(entry)
    }

    const durationMs = Date.parse(bucket.run.lastIso) - Date.parse(bucket.run.firstIso)
    const durationLabel =
      Number.isFinite(durationMs) && durationMs > 0 ? fmtDurationMs(durationMs) : null
    const kindSummary = Object.entries(bucket.run.kindCounts)
      .map(([kindKey, count]) => `${PROGRESS_KIND_LABELS[kindKey] ?? kindKey} ${count}`)
      .join(' · ')
    const facts: TimelineFact[] = [
      { label: '时段', value: `${fmtClock(bucket.run.firstIso)}–${fmtClock(bucket.run.lastIso)}` },
    ]
    if (durationLabel) facts.push({ label: '持续', value: durationLabel })
    facts.push({ label: '进展', value: `${bucket.run.count} 条` })
    if (kindSummary) facts.push({ label: '构成', value: kindSummary })
    if (bucket.run.readableMessages.length === 0)
      facts.push({ label: '可读消息', value: '无，全部为运行信号' })

    const mutableEntry = bucket.entry as {
      summary: string
      payload?: Record<string, unknown>
      facts?: readonly TimelineFact[]
      techFields?: readonly TimelineTechnicalField[]
      techRaw?: Record<string, unknown>
    }
    mutableEntry.summary = `${stageDisplayName(stage)}执行${durationLabel ? ` · ${durationLabel}` : ''} · ${bucket.run.count} 条进展`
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
      { label: '时段', value: `${fmtClock(bucket.run.firstIso)}–${fmtClock(bucket.run.lastIso)}` },
      { label: '构成', value: kindSummary || '未记录' },
    ]
    mutableEntry.techRaw = mutableEntry.payload
  }
  return out
}

function stageAgentOf(stage: string | null | undefined) {
  return STAGE_AGENT[stage ?? ''] ?? { kind: 'system' as const, name: '执行代理', label: '执行' }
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
    const subText = textOf(recordOf(result[key])?.summary) ?? textOf(recordOf(result[key])?.reason)
    if (subText) return subText
  }
  return null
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
  const decMs = Date.parse(isoText(dec.created_at) ?? '')
  if (Number.isFinite(decMs) && stages.length > 0) {
    let matched: TicketStageRecord | null = null
    let matchedMs = -Infinity
    for (const st of stages) {
      const startMs = Date.parse(isoText(st.started_at) ?? '')
      const endedIso = isoText(st.ended_at)
      const endMs = endedIso ? Date.parse(endedIso) : Infinity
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

const ROUND_TAG_RE = /^(.+?)(?:\s*·\s*第(\d+)轮)?$/

/**
 * 折叠连续同代理、同文本的瞬态失败消息（如连续多轮 HARNESS_UNAVAILABLE 或租约重试），
 * 避免无人值守自动恢复期间刷屏淹没真正的代码变更与评审结论。
 */
export function foldConsecutiveErrorMessages(
  messages: readonly TeamChatMessage[],
): TeamChatMessage[] {
  const out: TeamChatMessage[] = []
  let i = 0
  while (i < messages.length) {
    const curr = messages[i]
    if (!curr) break
    const isFoldable =
      curr.tone === 'danger' &&
      !curr.isMe &&
      !curr.isLive &&
      (!curr.checks || curr.checks.length === 0) &&
      (!curr.findings || curr.findings.length === 0)
    if (!isFoldable) {
      out.push(curr)
      i += 1
      continue
    }
    let end = i
    while (end + 1 < messages.length) {
      const next = messages[end + 1]
      if (
        next?.tone !== 'danger' ||
        next.isMe ||
        next.isLive ||
        next.senderKind !== curr.senderKind ||
        next.text !== curr.text ||
        (next.checks && next.checks.length > 0) ||
        (next.findings && next.findings.length > 0)
      ) {
        break
      }
      end += 1
    }
    const runLen = end - i + 1
    if (runLen === 1) {
      out.push(curr)
    } else {
      const last = messages[end] ?? curr
      const firstMatch = ROUND_TAG_RE.exec(curr.stageTag)
      const lastMatch = ROUND_TAG_RE.exec(last.stageTag)
      const baseLabel = firstMatch?.[1] ?? curr.stageTag
      const firstRound = firstMatch?.[2] ?? '1'
      const lastRound = lastMatch?.[2] ?? ''
      const mergedTag =
        lastRound && lastRound !== firstRound
          ? `${baseLabel} · 第${firstRound}–${lastRound}轮`
          : `${baseLabel} · 连续 ${runLen} 轮`
      out.push({
        ...last,
        id: `${curr.id}..${last.id}`,
        stageTag: mergedTag,
        badge: `连续 ${runLen} 次`,
      })
    }
    i = end + 1
  }
  return out
}

/** 为单个 Ticket 构建「关键节点 Agent 群聊流」，并过滤非 `http(s)` 外链。 */
export function buildTicketChatMessages(
  data: TicketDetailInput,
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
  const prUrl = safeHttpUrl(
    latestPr?.pr_url ?? actions.find((a) => safeHttpUrl(a.pr_url))?.pr_url ?? null,
  )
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
    if (st.status === 'RUNNING') continue
    const key = `${st.stage}:${st.attempt}`
    handledStageAttempts.add(key)
    const agent = stageAgentOf(st.stage)
    const result = recordOf(st.result)
    const claim = claimFromResult(result)
    const checks = st.stage === 'verify' ? extractChecksFromResult(result) : []
    const extraFindings = reworkFindingsByStageAttempt.get(key) ?? []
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
        text =
          checks.length > 0
            ? `验证未通过：${checks.filter((c) => !c.passed).length}/${checks.length} 项检查失败。`
            : `${agent.label}遇到问题：${errText}`
      }
    } else if (!text) {
      if (st.stage === 'execute') {
        const succeeded = st.status === 'SUCCEEDED' || st.status === 'REUSED'
        text =
          succeeded && st.output_commit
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

    messages.push({
      id: `chat-stage-${st.id}`,
      senderKind: agent.kind,
      senderName: agent.name,
      stageTag: st.attempt > 1 ? `${agent.label} · 第${st.attempt}轮` : agent.label,
      timeIso: isoText(st.ended_at) ?? isoText(st.started_at) ?? '',
      text,
      tone,
      ...(checks.length > 0 ? { checks } : {}),
      ...(findings.length > 0 ? { findings } : {}),
    })
  }

  const stageAttemptById = new Map(stages.map((s) => [s.id, s.attempt]))
  for (const ev of events) {
    const p = ev.payload ?? {}
    const timeIso = isoText(ev.occurred_at) ?? ''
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
      if (attempt !== null && handledStageAttempts.has(`${stageStr}:${attempt}`)) continue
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
          timeIso,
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
          timeIso,
          text: `${agent.label}阶段未能通过：${humanizeStatusPrefix(textOf(p.error) ?? '请查看排查详情')}`,
          tone: 'danger',
        })
      } else {
        messages.push({
          id: `chat-ev-${ev.seq}`,
          senderKind: agent.kind,
          senderName: agent.name,
          stageTag: agent.label,
          timeIso,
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
        timeIso,
        text: '上次执行超时后已安全恢复现场，继续推进当前阶段。',
        tone: 'warning',
      })
    } else if (
      ev.type === 'ManagedMergeRedlineDowngraded' ||
      ev.type === 'ManagedMergeElevatedReviewDowngraded'
    ) {
      const reasons = Array.isArray(p.reasons)
        ? p.reasons.filter((r): r is string => typeof r === 'string')
        : []
      const files = Array.isArray(p.matchedFiles)
        ? p.matchedFiles.filter((f): f is string => typeof f === 'string')
        : []
      const evPrUrl = safeHttpUrl(textOf(p.prUrl)) ?? prUrl
      const evPrNum = numeric(p.prNumber) ?? prNumber
      messages.push({
        id: `chat-ev-${ev.seq}`,
        senderKind: 'land',
        senderName: '交付代理',
        stageTag: ev.type === 'ManagedMergeElevatedReviewDowngraded' ? '加审门禁' : '红线门禁',
        timeIso,
        text:
          reasons.length > 0
            ? `自动合并触发安全红线，已安全降级等待人工拍板：${reasons.join('；')}`
            : '自动合并触发安全红线，已安全降级等待人工拍板。',
        tone: 'warning',
        ...(files.length > 0 ? { findings: files.map((f) => `命中受保护路径：${f}`) } : {}),
        ...(evPrUrl
          ? { linkHref: evPrUrl, linkLabel: evPrNum ? `查看 PR #${evPrNum}` : '查看 PR' }
          : {}),
      })
    } else if (ev.type === 'ManagedTicketPaused') {
      const code = textOf(p.code)
      const isSystemPause = code !== null && code.trim().length > 0
      if (isSystemPause) {
        messages.push({
          id: `chat-ev-${ev.seq}`,
          senderKind: 'tianwen',
          senderName: '天问',
          stageTag: code === 'OWNER_BUDGET_EXHAUSTED' ? '预算暂停' : '自动暂停',
          timeIso,
          text: textOf(p.reason)
            ? `${supervisorTriggerLabel(code)}：${textOf(p.reason)}`
            : `已暂停任务（${supervisorTriggerLabel(code)}）。`,
          tone: 'warning',
        })
      } else {
        messages.push({
          id: `chat-ev-${ev.seq}`,
          senderKind: 'human',
          senderName: '我',
          stageTag: '人工控制',
          timeIso,
          text: textOf(p.reason) ? `暂停执行（${textOf(p.reason)}）` : '已暂停任务执行。',
          isMe: true,
          tone: 'neutral',
        })
      }
    } else if (ev.type === 'ManagedSupervisorActionExecuted') {
      const reqId = textOf(p.requestId)
      const diagEv = [...events]
        .reverse()
        .find(
          (cand) =>
            cand.seq < ev.seq &&
            (cand.type === 'ManagedSupervisorDiagnosed' ||
              cand.type === 'ManagedSupervisorStarted') &&
            (reqId === null || textOf(cand.payload?.requestId) === reqId),
        )
      const triggerRaw =
        textOf(p.anomaly) ?? textOf(diagEv?.payload?.anomaly) ?? textOf(p.faultClass)
      const triggerLabel = supervisorTriggerLabel(triggerRaw)
      const actionRaw = textOf(p.action)
      const actionLabel = supervisorActionLabel(actionRaw)
      const outcomeEv = events.find(
        (cand) =>
          cand.seq > ev.seq &&
          cand.type === 'ManagedSupervisorOutcomeTracked' &&
          (reqId === null || textOf(cand.payload?.requestId) === reqId),
      )
      const terminalStatus = textOf(p.terminalStatus)
      const completedAfter = events.some(
        (cand) => cand.seq > ev.seq && cand.type === 'ManagedTicketCompleted',
      )
      const outcomeLabel =
        terminalStatus === 'FAILED'
          ? '诚实终结 (FAILED)'
          : terminalStatus === 'CANCELLED'
            ? '隔离取消 (CANCELLED)'
            : outcomeEv !== undefined
              ? outcomeEv.payload?.effective === true
                ? '确认有效进展'
                : '暂未见效，继续评估'
              : completedAfter
                ? '已恢复交付'
                : '已派发恢复执行'
      messages.push({
        id: `chat-ev-${ev.seq}`,
        senderKind: 'tianwen',
        senderName: '天问',
        stageTag: '天问换策',
        timeIso,
        text: `${triggerLabel} → ${actionLabel} → ${outcomeLabel}`,
        tone: terminalStatus === 'FAILED' || terminalStatus === 'CANCELLED' ? 'danger' : 'warning',
      })
    } else if (ev.type === 'ManagedTicketResumed') {
      messages.push({
        id: `chat-ev-${ev.seq}`,
        senderKind: 'human',
        senderName: '我',
        stageTag: '人工控制',
        timeIso,
        text: '恢复任务继续执行。',
        isMe: true,
        tone: 'neutral',
      })
    } else if (ev.type === 'ManagedTicketCancelled') {
      messages.push({
        id: `chat-ev-${ev.seq}`,
        senderKind: 'human',
        senderName: '我',
        stageTag: '人工控制',
        timeIso,
        text: textOf(p.reason) ? `已取消任务（${textOf(p.reason)}）` : '已取消该任务。',
        isMe: true,
        tone: 'danger',
      })
    } else if (ev.type === 'ManagedActionSucceeded') {
      messages.push({
        id: `chat-ev-${ev.seq}`,
        senderKind: 'land',
        senderName: '交付代理',
        stageTag: 'PR 交付',
        timeIso,
        text: prNumber
          ? `已推送分支并创建 PR #${prNumber}，等待 CI 检查结果。`
          : '已完成远端分支推送与 PR 创建。',
        tone: 'success',
        ...(prUrl
          ? { linkHref: prUrl, linkLabel: prNumber ? `查看 PR #${prNumber}` : '查看 PR' }
          : {}),
      })
    } else if (ev.type === 'ManagedChecksPassed') {
      messages.push({
        id: `chat-ev-${ev.seq}`,
        senderKind: 'land',
        senderName: '交付代理',
        stageTag: 'CI 通过',
        timeIso,
        text:
          ticket.completion_target === 'merged'
            ? '全部必需 CI 检查已通过，准备自动合并。'
            : '全部必需 CI 检查已通过。',
        tone: 'success',
        ...(prUrl ? { linkHref: prUrl, linkLabel: prNumber ? `PR #${prNumber}` : '查看 PR' } : {}),
      })
    } else if (ev.type === 'ManagedChecksFailed') {
      messages.push({
        id: `chat-ev-${ev.seq}`,
        senderKind: 'land',
        senderName: '交付代理',
        stageTag: 'CI 失败',
        timeIso,
        text: 'PR 的 CI 检查未通过，请查看失败原因或发起复检。',
        tone: 'danger',
        ...(prUrl ? { linkHref: prUrl, linkLabel: prNumber ? `PR #${prNumber}` : '查看 PR' } : {}),
      })
    } else if (ev.type === 'ManagedTicketCompleted') {
      const branch = textOf(recordOf(p.handoff)?.branch)
      messages.push({
        id: `chat-ev-${ev.seq}`,
        senderKind: 'land',
        senderName: '交付代理',
        stageTag: '已交付',
        timeIso,
        text: branch ? `交付已完成（分支 ${branch}）。` : '本次任务交付已完成。',
        tone: 'success',
        ...(prUrl ? { linkHref: prUrl, linkLabel: prNumber ? `PR #${prNumber}` : '查看 PR' } : {}),
      })
    }
  }

  const propByReqRev = new Map(proposals.map((p) => [`${p.request_id}:${p.request_revision}`, p]))
  const resByReqRev = new Map(resolutions.map((r) => [`${r.request_id}:${r.request_revision}`, r]))
  const currentAgent = stageAgentOf(ticket.current_stage)

  for (const dec of decisions) {
    const decAgent = stageAgentOf(resolveDecisionStage(dec, events, stages, ticket.current_stage))
    const isRedlineDec =
      dec.action_category?.startsWith('merge_pr.') || dec.action_category === 'scope_expansion'
    messages.push({
      id: `chat-dec-${dec.id}-${dec.revision}`,
      senderKind: decAgent.kind,
      senderName: decAgent.name,
      stageTag: isRedlineDec ? '红线待拍板' : '请求裁决',
      timeIso: isoText(dec.created_at) ?? '',
      text: dec.question,
      tone: dec.status === 'WAITING_HUMAN' ? 'warning' : 'neutral',
      badge: `v${dec.revision}`,
    })
    const prop = propByReqRev.get(`${dec.id}:${dec.revision}`)
    if (prop) {
      const summary = textOf(prop.payload?.operator_summary)
      const rationale = textOf(prop.payload?.rationale) ?? textOf(prop.payload?.summary)
      const note = summary ?? rationale
      const detail = summary && rationale && rationale !== summary ? rationale : null
      const validatedChatRec = resolveValidatedRecommendedOption({
        sanitizedLegacy: isInternalSupervisoryMenuOptions(dec.options ?? []),
        options: dec.options ?? [],
        requestInputDigest: dec.input_digest,
        requestSuggestedOptionId: null,
        proposalRecommendation: textOf(prop.payload?.recommendation),
        proposalOptionId:
          textOf(prop.payload?.answer_option_id) ?? textOf(prop.payload?.recommended_option_id),
        proposalRationale: rationale,
        proposalInputDigest: textOf(prop.payload?.input_digest) ?? textOf(prop.input_digest),
        fallbackSummary: summary,
      })
      const recLabel = validatedChatRec?.option_text ?? null
      messages.push({
        id: `chat-prop-${prop.id}`,
        senderKind: 'tianwen',
        senderName: '天问',
        stageTag: '分析建议',
        timeIso: isoText(prop.created_at) ?? '',
        text: note ?? (recLabel ? `建议选择「${recLabel}」。` : '已提交分析建议。'),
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
        timeIso: isoText(res.resolved_at) ?? '',
        text: replyText || '已确认决策。',
        isMe: isHuman,
        tone: 'success',
      })
    }
  }

  messages.sort((a, b) => {
    const aMs = Date.parse(a.timeIso)
    const bMs = Date.parse(b.timeIso)
    if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) return aMs - bMs
    return a.id.localeCompare(b.id)
  })

  const folded = foldConsecutiveErrorMessages(messages)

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
    folded.push({
      id: 'chat-live-tianwen',
      senderKind: 'tianwen',
      senderName: '天问',
      stageTag: '思考中',
      timeIso: isoText(activeDec?.updated_at) ?? isoText(ticket.updated_at) ?? '',
      text: '正在分析当前决策上下文并权衡风险，稍后给出建议…',
      isLive: true,
      tone: 'neutral',
    })
  } else if (ticket.status === 'RUNNING') {
    const progressText =
      typeof lastProgressMsg?.payload?.message === 'string'
        ? lastProgressMsg.payload.message.trim()
        : null
    folded.push({
      id: 'chat-live-running',
      senderKind: currentAgent.kind,
      senderName: currentAgent.name,
      stageTag: '正在处理',
      timeIso: isoText(lastProgressMsg?.occurred_at) ?? isoText(ticket.updated_at) ?? '',
      text: progressText
        ? `正在执行${currentAgent.label}：${progressText}`
        : `正在全力推进${currentAgent.label}阶段…`,
      isLive: true,
      tone: 'neutral',
    })
  } else if (folded.length === 0) {
    folded.push({
      id: 'chat-empty-intro',
      senderKind: 'plan',
      senderName: '规划代理',
      stageTag: humanStatusLabel(ticket.status, meta, {
        completionTarget: ticket.completion_target,
      }),
      timeIso: isoText(ticket.created_at) ?? '',
      text: `工作项已就绪，当前处于${currentAgent.label}阶段（${humanStatusLabel(ticket.status, meta, { completionTarget: ticket.completion_target })}）。`,
      tone: 'neutral',
    })
  }

  return folded
}

/** 为父 Issue（多子任务 Workflow）构建全局汇总群聊流。 */
export function buildWorkflowChatMessages(
  data: WorkflowDetailInput,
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
      timeIso: isoText(wf.created_at) ?? isoText(wf.updated_at) ?? '',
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
    timeIso:
      isoText(data.graph?.committed_at) ?? isoText(wf.created_at) ?? isoText(wf.updated_at) ?? '',
    text: `已将 ${wfRef} 拆分为 ${nodes.length} 个子任务（${subLabels}${nodes.length > 6 ? ' 等' : ''}），交付目标：${completionTargetLabel(wf.completion_target)}。`,
    tone: 'neutral',
  })

  const validEvidence = [...evidence]
    .filter((ev) => ev.status === 'VALID' || ev.status === '有效')
    .sort(
      (a, b) =>
        (Date.parse(isoText(a.created_at) ?? '') || 0) -
        (Date.parse(isoText(b.created_at) ?? '') || 0),
    )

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
      timeIso: isoText(ev.created_at) ?? isoText(wf.updated_at) ?? '',
      text: summaryText,
      tone:
        receipt.tone === 'danger' ? 'danger' : receipt.tone === 'warning' ? 'warning' : 'success',
      ...(node?.ticket_task_id
        ? { jumpTaskId: node.ticket_task_id, jumpLabel: `查看 ${subRef}` }
        : {}),
    })
  }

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
        timeIso:
          isoText(node.activity_at) ?? isoText(node.updated_at) ?? isoText(wf.updated_at) ?? '',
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
        timeIso:
          isoText(node.activity_at) ?? isoText(node.updated_at) ?? isoText(wf.updated_at) ?? '',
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
        timeIso:
          isoText(node.activity_at) ?? isoText(node.updated_at) ?? isoText(wf.updated_at) ?? '',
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
      timeIso: isoText(wf.updated_at) ?? '',
      text: `${wfRef} 下的 ${nodes.length} 个子任务已全部完成并归档。`,
      tone: 'success',
    })
  }

  return messages
}
