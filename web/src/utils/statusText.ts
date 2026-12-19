import type { ConsoleMeta } from '../types.js'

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
  PR_READY: 'PR 检查已通过',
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
  RUN_TIMEOUT: '执行超时',
  RUN_TURN_LIMIT: '单次执行轮数已用尽',
  RUN_FAILED: '执行失败',
  STAGE_TIMEOUT: '阶段执行超时',
  HARNESS_UNAVAILABLE: 'AI 编程工具暂不可用（未安装或未就绪）',
  HARNESS_TIMEOUT: 'AI 编程工具响应超时',
  LEASE_EXPIRED: '任务执行中断，等待自动恢复',
  TEST_FAILED: '验证测试未通过',
  STAGE_GATE_FAILED: '阶段门禁检查未通过',
  STALE_EVIDENCE: '代码已更新，旧的检查或评审记录已失效',
  WORKSPACE_ERROR: '本地代码目录状态异常',
  WORKTREE_DIRTY: '本地工作区存在未提交改动',
  WORKTREE_DRIFT: '本地工作区提交与预期不一致',
  SCOPE_VIOLATION: '改动超出了允许修改的文件范围',
  MUST_STOP: '触发必须人工确认的停止条件',
  UNAUTHORIZED_ACTION: '未获授权的高风险操作已拦截',
  AUTH_BLOCKED: '缺少有效授权，操作已暂停',
  AUTHORIZATION_UNAVAILABLE: '原授权已失效，需要重新确认',
  BUDGET_EXHAUSTED: '已达到最大重试上限',
  OWNER_BUDGET_EXHAUSTED: '已达到单任务重试预算上限',
  ATTEMPT_LIMIT: '已达到最大尝试次数上限',
  REWORK_LIMIT: '返工次数已达上限',
  CI_REWORK_LIMIT: 'CI 失败自动修复次数已达上限',
  PR_REWORK_LIMIT: '外部评审返工次数已达上限',
  PR_REVIEW_LIMIT: '外部评审返工已达上限',
  PR_REVIEW_REWORK_LIMIT: '外部评审返工已达上限（待人工拍板）',
  REDLINE_DOWNGRADE: '命中安全红线，需人工拍板',
  ELEVATED_DOWNGRADE: '命中高危文件加审要求，需人工拍板',
  COMMIT_POLICY_DOWNGRADE: '提交规范检查未通过，需人工拍板',
  SPEC_SUPPLEMENT_LIMIT: '补充需求返工次数超限，需人工拍板',
  CHECK_RED: '必检 CI 用例未通过',
  CHECK_TIMEOUT: '等待远端 CI 检查超时',
  CHECK_NOT_TRIGGERED: '远端必检 CI 未触发',
  CHECK_REOBSERVE_EXHAUSTED: 'CI 重新检查次数已用尽',
  PR_CLOSED: '远端 PR 已关闭',
  PR_CLOSED_UNMERGED: '远端 PR 已关闭且未合并',
  PR_CONFLICT: '远端 PR 存在合并冲突',
  MERGE_CONFLICT: 'PR 存在合并冲突',
  PR_MERGED_EVIDENCE_MISSING: '远端 PR 已合并，缺少本地 CI 记录',
  HEAD_DRIFT: '远端 PR 分支有新提交，与本地不一致',
  HEAD_DRIFT_LIMIT: '远端 PR 分支变动次数已达上限',
  OUTBOX_UNCERTAIN: 'PR 远端状态待核对',
  DEPENDENCY_WAIT: '等待前置任务完成',
  PAUSED_BY_USER: '已由人工暂停',
  MANUALLY_PAUSED: '已由人工暂停',
  STOPPED_BY_DECISION: '已按决策停止继续执行',
  HUMAN_OVERRODE_ACTIVE_STAGE: '已由人工覆盖当前决策',
  ROOT_VERIFY_ESCALATED: '整体集成验证未通过，需人工确认',
  ROOT_VERIFY_UNRECOVERABLE: '整体集成验证无法自动恢复',
}

const WORKER_COMPONENT_LABELS: Readonly<Record<string, string>> = {
  service: '主调度服务',
  ingress: 'Issue 自动接单',
  managed: '任务执行引擎',
  'managed-runner': '任务执行引擎',
  outbox: 'PR / Git 同步',
  checks: 'CI 状态巡检',
  'check-observer': 'CI 状态巡检',
  tianwen: '天问监督服务',
  scheduler: '任务调度器',
}

const DECISION_KIND_LABELS: Readonly<Record<string, string>> = {
  clarification: '需求澄清',
  preference: '方案偏好',
  design: '设计方案',
  approval: '风险审批',
  recovery: '异常恢复',
  budget: '预算确认',
  blocker: '阻塞裁决',
  must_stop: '安全门禁',
}

const ENVIRONMENT_LABELS: Readonly<Record<string, string>> = {
  local: '本地开发',
  staging: '预发环境',
  production: '生产环境',
  dev: '开发环境',
  test: '测试环境',
}

const REVERSIBILITY_LABELS: Readonly<Record<string, string>> = {
  reversible: '可撤回',
  partially_reversible: '部分可撤回',
  irreversible: '不可撤回',
}

const DECISION_DISPOSITION_LABELS: Readonly<Record<string, string>> = {
  delegated: '按项目规则自动采用',
  human_confirmed: '人工确认',
  overridden: '人工覆盖',
  denied: '已拒绝',
  rejected: '已拒绝',
  auto_resumed: '同步唤醒',
}

const ACTION_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  merge_pr: 'PR 合并审批',
  'merge_pr.redline': '安全红线审批',
  'merge_pr.elevated_review': '高危文件加审审批',
  'merge_pr.commit_policy': '提交规范审批',
  'merge_pr.review_rework_limit': '外部评审返工上限',
  'merge_pr.spec_supplement_limit': '补充需求返工上限',
  pr_review_rework_limit: '外部评审返工上限',
  check_reobservation: 'CI 检查复核',
  scope_expansion: '修改范围调整',
  supervisor_recovery: '异常恢复策略',
  destructive: '高危破坏性操作',
  production: '生产变更确认',
  security: '安全敏感操作',
  ui: '交互与界面方案',
  budget: '预算与成本确认',
}

const AUTONOMY_PRESET_LABELS: Readonly<Record<string, string>> = {
  high_autonomy: '高自治模式',
  'high-autonomy': '高自治模式',
  balanced: '平衡模式',
  conservative: '保守模式',
  manual: '人工审批模式',
  manual_confirm: '人工审批模式',
  supervised: '监督模式',
}

const FINDING_SEVERITY_LABELS: Readonly<Record<string, string>> = {
  blocker: '阻断',
  degraded: '降级',
  warning: '提醒',
  unverified: '未核验',
  optional_unavailable: '可选未配置',
  ready: '就绪',
  ok: '正常',
}

const PROVENANCE_LABELS: Readonly<Record<string, string>> = {
  production: '生产真实数据',
  synthetic: '模拟演练数据',
  replay: '历史回放数据',
  mixed: '混合来源数据',
  unknown: '来源未标注',
}

const OBSERVATION_STATUS_LABELS: Readonly<Record<string, string>> = {
  healthy: '连续正常',
  certified: '观测达标',
  degraded: '存在中断',
  gap_detected: '存在观测空窗',
  gap_or_starvation: '存在观测空窗或中断',
  missing_observation: '暂无观测记录',
  contaminated: '观测受干扰',
  insufficient: '观测样本不足',
  unverified: '尚未核验',
}

const LIVENESS_OWNER_LABELS: Readonly<Record<string, string>> = {
  ticket_worker: '任务执行引擎',
  action_gateway: 'PR / Git 同步网关',
  check_gateway: 'CI 状态巡检',
  merge_controller: '合并调度',
  workflow_archive: '归档服务',
  tianwen_decision: '天问决策顾问',
  tianwen_supervisor: '天问监督服务',
  human_operator: '等待你处理',
  owner: '等待你处理',
  keel: 'Keel 自动推进',
  none: '已完成',
}

const LIVENESS_ACTION_LABELS: Readonly<Record<string, string>> = {
  continue_stage_execution: '继续当前阶段执行',
  claim_stage: '等待调度认领执行',
  wait_for_human_decision: '等待你拍板确认',
  wait_for_tianwen_decision: '天问正在分析方案',
  wait_for_checks: '等待远端 CI 检查完成',
  observe_checks: '自动读取远端 CI 结果',
  reobserve_checks: '重新读取远端 CI 结果',
  wait_for_merge: '等待 PR 合并完成',
  wait_for_outbox: '等待远端 Git/PR 操作完成',
  reconcile_uncertain_outbox: '核对远端 PR 同步状态',
  reconcile_pr: '核对远端 PR 状态',
  fence_heartbeat_only_stall: '检测到长时间无实质进展，待自动恢复',
  recover_expired_lease: '任务执行中断，等待自动重新认领',
  supervise_recovery: '触发天问诊断与恢复',
  retry_workflow: '等待重新调度工作流',
  archive_completed: '正在完成收尾归档',
  archive_merged_node: '等待自动归档已合并节点',
  wait_for_dependency: '等待前置任务完成',
  explicit_ticket_resume_or_cancel_after_verifying_dependency: '确认前置依赖后恢复或取消任务',
  explicit_ticket_resume_or_cancel: '等待人工恢复或取消任务',
  none: '无需操作',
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

export function decisionKindLabel(kind: string | null | undefined): string {
  if (!kind) return '通用决策'
  return DECISION_KIND_LABELS[kind.trim().toLowerCase()] ?? kind
}

export function environmentLabel(env: string | null | undefined): string {
  if (!env) return '未指定'
  return ENVIRONMENT_LABELS[env.trim().toLowerCase()] ?? env
}

export function reversibilityLabel(rev: string | null | undefined): string {
  if (!rev) return '未标注'
  return REVERSIBILITY_LABELS[rev.trim().toLowerCase()] ?? rev
}

export function actionCategoryLabel(category: string | null | undefined): string {
  if (!category) return '常规操作'
  const key = category.trim()
  return ACTION_CATEGORY_LABELS[key] ?? ACTION_CATEGORY_LABELS[key.toLowerCase()] ?? key
}

export function decisionDispositionLabel(disposition: string | null | undefined): string {
  if (!disposition) return '已处理'
  return DECISION_DISPOSITION_LABELS[disposition.trim().toLowerCase()] ?? disposition
}

export function autonomyPresetLabel(preset: string | null | undefined): string {
  if (!preset) return '默认策略'
  return AUTONOMY_PRESET_LABELS[preset.trim().toLowerCase()] ?? preset
}

export function findingSeverityLabel(severity: string | null | undefined): string {
  if (!severity) return '提示'
  return FINDING_SEVERITY_LABELS[severity.trim().toLowerCase()] ?? severity
}

export function provenanceLabel(provenance: string | null | undefined): string {
  if (!provenance) return '来源未标注'
  return PROVENANCE_LABELS[provenance.trim().toLowerCase()] ?? provenance
}

export function observationStatusLabel(status: string | null | undefined): string {
  if (!status) return '状态未知'
  return OBSERVATION_STATUS_LABELS[status.trim().toLowerCase()] ?? status
}

export function humanizeLivenessOwner(owner: string | null | undefined): string {
  if (!owner) return '系统自动推进'
  return LIVENESS_OWNER_LABELS[owner.trim()] ?? owner
}

export function humanizeLivenessAction(action: string | null | undefined): string {
  if (!action) return ''
  const key = action.trim()
  const mapped = LIVENESS_ACTION_LABELS[key]
  if (mapped) return mapped
  if (/^[a-z][a-z0-9_]+$/.test(key)) {
    if (key.includes('resume') || key.includes('cancel')) return '等待人工恢复或取消任务'
    if (key.includes('reconcile')) return '核对远端状态'
    if (key.includes('check') || key.includes('reobserve')) return '检查远端 CI 状态'
    if (key.includes('supervis') || key.includes('recover')) return '待系统诊断恢复'
    if (key.includes('archive')) return '正在完成收尾归档'
    if (key.includes('wait')) return '等待后续推进'
  }
  return key
}

export function humanizeLivenessReason(reason: string | null | undefined): string {
  if (!reason) return ''
  let text = humanizeStatusPrefix(reason.trim())
  const replacements: ReadonlyArray<readonly [RegExp, string]> = [
    [/\bDecisionRequest\b/g, '待确认决策'],
    [/\bWAITING_HUMAN\b/g, '等待人工确认'],
    [/\bWAITING_GATEWAY\b/g, '推送交付中'],
    [/\bPR_CHECKS_FAILED\b/g, 'CI 未通过'],
    [/\bPR_READY\b/g, 'PR 检查已通过'],
    [/\bPR_OPENED\b/g, 'PR 已创建'],
    [/\bCHECKING\b/g, 'CI 检查中'],
    [/\bMERGING\b/g, '正在合并'],
    [/\bRUNNING\b/g, '进行中'],
    [/\bPAUSED\b/g, '已暂停'],
    [/\bPROCESSING\b/g, '天问分析中'],
    [/\bPENDING outbox\b/gi, '远端同步排队中'],
    [/\boutbox LEASED\b/gi, '远端同步执行中'],
    [/\boutbox UNCERTAIN\b/gi, '远端状态待核对'],
    [/\bmanaged_check_target\b/g, 'PR 检查任务'],
    [/\bcheck target\b/gi, 'PR 检查'],
    [/\bPR required checks\b/gi, 'PR 必需 CI 检查'],
    [/\bworkflow_archive\b/g, '归档服务'],
    [/\bDEPENDENCY_WAIT\b/g, '等待前置任务'],
    [/\bpr_ready\b/g, 'PR 检查通过'],
    [/\bexpires_at\b/g, '截止时间'],
    [/正在执行\s+execute\s+阶段/g, '正在开发'],
    [/正在执行\s+verify\s+阶段/g, '正在验证'],
    [/正在执行\s+review\s+阶段/g, '正在评审'],
    [/正在执行\s+land\s+阶段/g, '正在交付'],
    [/[（(]UNKNOWN[）)]/g, '（原因待查）'],
    [/\bUNKNOWN\b/g, '原因未知'],
    [/\bworker\b/gi, '执行服务'],
  ]
  for (const [pattern, replacement] of replacements) {
    text = text.replace(pattern, replacement)
  }
  return text.replace(/\s{2,}/g, ' ').trim()
}

export function isManualPauseError(errorText: string | null | undefined): boolean {
  const trimmed = (errorText ?? '').trim()
  if (!trimmed) return false
  return (
    trimmed.startsWith('PAUSED:') ||
    trimmed.startsWith('PAUSED_BY_USER') ||
    trimmed.startsWith('MANUALLY_PAUSED')
  )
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
  if (key === 'PR_READY') {
    if (opts?.completionTarget === 'merged') return '待自动合并'
    if (opts?.completionTarget === 'pr_ready' || opts?.completionTarget === 'branch_ready') {
      return '已完成'
    }
    return 'PR 检查已通过'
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
  return trimmed
    .replace(/\bHARNESS_UNAVAILABLE\b/g, 'AI 编程工具暂不可用')
    .replace(/\bPR_READY\s*\+\s*WAITING_HUMAN\b/g, '已暂停自动合并，等待人工确认')
    .replace(/\bMISSING_OBSERVATION\b/g, '暂无观测记录')
    .replace(/\bGAP_OR_STARVATION\b/g, '存在观测空窗或中断')
    .replace(/\btransient_ops:budget\b/g, '预算超限确认')
    .replace(/\btransient_ops:ui\b/g, '交互方案确认')
    .replace(/\btransient_ops:/g, '临时决策：')
    .replace(/\bprovenance=synthetic\b/g, '模拟演练数据')
    .replace(/\bProjectDecision\b/g, '项目决定')
    .replace(/\bDelegationPolicy\b/g, '自动委托策略')
    .replace(/[（(]UNKNOWN[）)]/g, '（原因待查）')
}

const REDLINE_CATEGORIES = new Set([
  'merge_pr',
  'merge_pr.redline',
  'merge_pr.elevated_review',
  'merge_pr.commit_policy',
  'merge_pr.spec_supplement_limit',
  'merge_pr.review_rework_limit',
  'pr_review_rework_limit',
  'scope_expansion',
  'destructive',
  'production',
  'security',
])

export function isRedlineCategory(category: string | null | undefined): boolean {
  if (!category) return false
  const normalized = category.trim().toLowerCase()
  if (!normalized) return false
  return (
    REDLINE_CATEGORIES.has(normalized) ||
    normalized.startsWith('merge_pr.') ||
    normalized.includes('redline') ||
    normalized.includes('must_stop')
  )
}
