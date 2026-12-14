/**
 * 故障触发原因、天问恢复动作与结果的统一中文映射（供报告与控制台群聊共用）。
 */

const TRIGGER_LABELS: Readonly<Record<string, string>> = {
  ready_repeated_failure: '重复失败',
  repeated_failure: '重复失败',
  ATTEMPT_LIMIT_REACHED: '尝试次数耗尽',
  ready_budget_exhausted: '尝试次数耗尽',
  expired_lease_stall: '租约过期停滞',
  heartbeat_only_stall: '仅心跳无进展',
  pr_checks_failed: 'PR CI 检查失败',
  stale_check_target: 'CI 观测过期',
  missing_check_target: '缺少 CI 检查目标',
  worktree_anomaly: '工作树状态异常',
  model_or_harness_fault: '模型或 Harness 故障',
  repeated_stage_failure: '阶段连续失败',
  stalled_paused: '暂停态停滞',
  OWNER_BUDGET_EXHAUSTED: '所有者总预算耗尽',
}

const ACTION_LABELS: Readonly<Record<string, string>> = {
  reobserve_checks: '重观测 CI 检查',
  reverify: '重新执行验证',
  rework: '携带指导返工修复',
  adopt_commit: '接纳工作树有效提交',
  reset_worktree: '备份并重置工作树',
  expand_scope: '扩展授权作用域',
  switch_diagnostic_profile: '切换诊断模型配置',
  targeted_investigate: '定向排查根因',
  cooldown_reschedule: '冷却重排重试',
  coordinate_dependency: '等待前置依赖解锁',
  revise_plan_split: '受控重规划拆票',
  isolate_cancel: '隔离取消任务',
  terminate_failed: '诚实终结为 FAILED',
  escalate_human: '升级人工裁决',
}

/** 规范化触发原因展示文案。 */
export function supervisorTriggerLabel(raw: string | null | undefined): string {
  if (!raw || raw.trim() === '') return '执行异常'
  const key = raw.trim()
  return TRIGGER_LABELS[key] ?? key
}

/** 规范化天问救援动作展示文案。 */
export function supervisorActionLabel(action: string | null | undefined): string {
  if (!action || action.trim() === '') return '监督恢复'
  const key = action.trim()
  return ACTION_LABELS[key] ?? key
}
