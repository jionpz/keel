import type { ConsoleMeta, LivenessTone } from '../types.js'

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

const INTERNAL_ERROR_LABELS: Readonly<Record<string, string>> = {
  HARNESS_UNAVAILABLE: 'AI 编程工具暂不可用（未安装或未就绪）',
  HARNESS_TIMEOUT: 'AI 编程工具响应超时',
  LEASE_EXPIRED: '任务执行中断，等待自动恢复',
  BUDGET_EXHAUSTED: '已达到最大重试上限',
  REDLINE_DOWNGRADE: '命中安全红线，需人工拍板',
  ELEVATED_DOWNGRADE: '命中高危文件加审要求，需人工拍板',
  COMMIT_POLICY_DOWNGRADE: '提交规范检查未通过，需人工拍板',
  SPEC_SUPPLEMENT_LIMIT: '补充需求超限，需人工拍板',
  PR_REVIEW_LIMIT: '外部评审返工已达上限',
  CHECK_RED: '必检 CI 用例未通过',
  CHECK_TIMEOUT: 'CI 检查等待超时',
  CHECK_NOT_TRIGGERED: '远端必检 CI 未触发',
  PR_CLOSED: '远端 PR 已关闭',
  PR_CONFLICT: '远端 PR 存在合并冲突',
  HEAD_DRIFT: '远端 PR 分支有新提交，与本地不一致',
  OUTBOX_UNCERTAIN: 'PR 远端状态待核对',
  SYSTEMIC_ISSUE_WAIT: '等待系统故障上游修复发布',
  SYSTEMIC_EXTERNAL_WAIT: '外部依赖异常等待恢复',
  SYSTEMIC_ISOLATED: '系统故障连续自愈失败已隔离',
}

const WORKER_COMPONENT_LABELS: Readonly<Record<string, string>> = {
  service: '主调度服务',
  ingress: 'Issue 自动接单',
  managed: '任务执行引擎',
  outbox: 'PR / Git 同步',
  checks: 'CI 状态巡检',
  tianwen: 'AI 顾问服务',
  scheduler: '任务调度器',
}

/** 将后台服务组件内部名转为业务可读名称。 */
export function workerComponentLabel(name: string): string {
  return WORKER_COMPONENT_LABELS[name] ?? name
}

/** 将后台服务状态码转为中文可读文案（避免向用户暴露 DEGRADED / STOPPED 等裸状态码）。 */
export function workerHealthStatusLabel(status: string, stale?: boolean): string {
  if (stale) return '心跳超时'
  switch (status) {
    case 'OK':
      return '正常'
    case 'RUNNING':
      return '运行中'
    case 'STARTING':
      return '启动中'
    case 'STOPPING':
      return '停止中'
    case 'STOPPED':
      return '已停止'
    case 'DEGRADED':
      return '运行异常'
    case 'BLOCKED':
      return '已阻塞'
    case 'STALE':
      return '心跳超时'
    case 'MISSING':
      return '未启动'
    default:
      return '状态未知'
  }
}

/** 将 AI 编程工具能力等级（L0/L1/L2）转为可读标签与说明。 */
export function harnessTierLabel(tier: string): { readonly label: string; readonly tip: string } {
  if (tier === 'L2') {
    return {
      label: '完整支持',
      tip: '能力等级 L2：支持完整自动开发、断点续跑与结构化结果校验',
    }
  }
  if (tier === 'L1') {
    return {
      label: '基础支持',
      tip: '能力等级 L1：支持核心自动开发与兼容运行模式',
    }
  }
  if (tier === 'L0') {
    return {
      label: '能力受限',
      tip: '能力等级 L0：仅支持有限基础操作',
    }
  }
  return { label: tier, tip: `能力等级 ${tier}` }
}

/**
 * 主界面只展示统一的人话状态；原始状态码只允许出现在「技术详情」。
 * 已知状态优先本地词表，未知状态才回退 meta 文案，最后给中性占位，避免泄漏内部代码。
 */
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

export type StatusTone = 'running' | 'waiting' | 'done' | 'failed' | 'paused' | 'neutral'

/** 统一工作项状态与视觉语义色映射，确保所有视图同一状态同一颜色。 */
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
  if (key === 'PAUSED') {
    return 'paused'
  }
  if (key === 'WAITING_HUMAN') {
    return 'waiting'
  }
  if (key === 'PENDING' || key === 'READY') {
    return 'neutral'
  }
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

export function antdTagColor(tone: StatusTone): string {
  switch (tone) {
    case 'waiting':
      return 'warning'
    case 'failed':
      return 'error'
    case 'done':
      return 'success'
    case 'running':
      return 'processing'
    default:
      return 'default'
  }
}

/** 把错误文案中的英文内部错误码与状态前缀换成人话，其余上下文保留。 */
export function humanizeStatusPrefix(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return text
  const exactCode = INTERNAL_ERROR_LABELS[trimmed]
  if (exactCode) return exactCode
  if (/^owner lease expired$/i.test(trimmed)) {
    return '任务执行中断，等待自动恢复'
  }
  const match = /^([A-Z][A-Z0-9_]*|S-[A-Z_]+):\s*([\s\S]+)$/.exec(trimmed)
  if (match?.[1] && match[2]) {
    const codeLabel = INTERNAL_ERROR_LABELS[match[1]]
    if (codeLabel) return `${codeLabel}：${match[2]}`
    const label = humanStatusLabel(match[1])
    if (label !== '状态未知') return `${label}：${match[2]}`
  }
  return trimmed.replace(/\bHARNESS_UNAVAILABLE\b/g, 'AI 编程工具暂不可用')
}

const REDLINE_CATEGORIES = new Set([
  'merge_pr',
  'merge_pr.redline',
  'merge_pr.elevated_review',
  'merge_pr.commit_policy',
  'merge_pr.spec_supplement_limit',
  'pr_review_rework_limit',
  'destructive',
  'production',
  'security',
])

export function isRedlineCategory(category: string | null | undefined): boolean {
  if (!category) return false
  const normalized = category.trim()
  return REDLINE_CATEGORIES.has(normalized) || normalized.startsWith('merge_pr.')
}

const ACTIVE_SILENCE_MS = 90_000
// 卡住判定的下限：即使刚刚查看过，也至少沉默这么久才算卡住
const STUCK_SILENCE_MS = 300_000

/**
 * 计算运行中任务的活跃度。
 * 沉默不足下限一律不算卡住；超过下限时，只有最后进展落在「上次查看之后、本次打开之前」
 * （用户离开期间有过进展、还没看到）才降为 silent。本次会话内新发生的停滞照常按下限判定，
 * 不会因为标签页开得久而迟迟不报。
 */
export function computeLivenessTone(
  status: string,
  lastProgressAt: string | null | undefined,
  fallbackAt: string | null | undefined,
  nowMs: number = Date.now(),
  lastViewedMs: number | null = null,
  sessionStartMs: number = nowMs,
): LivenessTone {
  if (status !== 'RUNNING' && status !== 'WAITING_GATEWAY' && status !== 'MERGING') {
    return 'none'
  }
  const refIso = lastProgressAt || fallbackAt
  if (!refIso) return 'silent'
  const ts = Date.parse(refIso)
  if (!Number.isFinite(ts)) return 'silent'
  const elapsed = Math.max(0, nowMs - ts)
  if (elapsed < ACTIVE_SILENCE_MS) return 'active'
  if (elapsed < STUCK_SILENCE_MS) return 'silent'
  const progressedWhileAway =
    lastViewedMs !== null &&
    Number.isFinite(lastViewedMs) &&
    ts > lastViewedMs &&
    ts < sessionStartMs
  return progressedWhileAway ? 'silent' : 'stuck'
}
