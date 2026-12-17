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

// 这里只描述可供讨论的方向，不是上面那组已经发生的动作回执。
const OWNER_DIRECTIONS: Readonly<Record<string, readonly [string, string]>> = {
  reverify: ['重新检查已有改动', '如果上次检查只是被打断，可以选这个方向，不必先重写代码。'],
  targeted_investigate: [
    '先查为什么卡住',
    '同一步已经反复卡住时，先找出最后有结果的一步，再决定是否重试。',
  ],
  reobserve_checks: ['再看一次 PR 的检查结果', '当远端检查可能已经跑完，但这里仍是旧状态时。'],
  rework: ['回去修改代码', '当检查已找到需要修改的具体问题时。'],
  adopt_commit: [
    '用已有提交继续检查',
    '当工作区已有成品、不希望重做时；仍需核对提交是否符合这张任务。',
  ],
  reset_worktree: ['备份现场后重新开始', '当工作区无法接着用时；真正执行会重置工作区。'],
  expand_scope: ['调整允许修改的文件范围', '当原范围不足以完成这张任务时；需先核对新增文件范围。'],
  switch_diagnostic_profile: ['换一套已获准的诊断配置', '当问题可能出在当前模型或运行方式时。'],
  cooldown_reschedule: ['等一段时间再重试', '当服务暂时不可用或限流时。'],
  coordinate_dependency: ['等前面的任务先完成', '当这张任务确实需要另一张任务的结果时。'],
  revise_plan_split: ['把任务拆开再做', '当一个任务过大或步骤相互妨碍时；原有验收要求仍要满足。'],
  isolate_cancel: ['希望停止这张单，不挡住其他任务', '当你不打算在这张单上继续尝试时。'],
  terminate_failed: ['希望按失败结束这张单', '当无法完成、也不准备继续恢复时。'],
  escalate_human: ['请负责人处理', '当有一项决定不能由系统替你作主时。'],
}

type ChoiceEffect = 'business_choice' | 'approve_once' | 'stop_and_wait'

/**
 * 面向所有者的答复可能只是模型引用了另一个菜单（例如 action (option-8): ...）。
 * 此处只解释显示，不把文字解析成可执行动作；调用方始终使用原请求和真实选项编号。
 */
export function ownerRecoveryChoiceCopy(
  category: string | undefined,
  text: string,
  effect?: ChoiceEffect,
  mode?: 'reference-only',
): { readonly label: string; readonly consequence: string } | null {
  if (category !== 'supervisor_recovery' && !category?.startsWith('owner_')) return null
  const ref =
    /^([a-z][a-z0-9_]{0,63})\s*(?:\(\s*option-\d+\s*\)|（\s*option-\d+\s*）)\s*[:：]\s*([\s\S]*)$/u.exec(
      text.trim(),
    )
  if (!ref?.[1]) {
    if (mode === 'reference-only') return null
    // 常规文案仍保留，不能靠模型是否碰巧使用内部编号来决定是否解释控制效果。
    const original = text.trim() || '当前选项'
    const direction = Object.hasOwn(OWNER_DIRECTIONS, original)
      ? OWNER_DIRECTIONS[original]
      : undefined
    if (effect === undefined)
      return direction === undefined
        ? null
        : {
            label: direction[0],
            consequence: `${direction[1]} 这只是处理建议；请在控制台核对答复的实际效果。`,
          }
    const label = direction?.[0] ?? original
    if (effect === 'stop_and_wait')
      return {
        label: '停止当前任务',
        consequence: `提交后停止这张任务。原选项：${original}`,
      }
    if (effect === 'approve_once')
      return {
        label: `同意本次请求：${label}`,
        consequence: '只确认这一次，不代表操作已经开始，也不增加其他权限。',
      }
    return {
      label,
      consequence: '这是你选择的处理方向，不代表操作已经开始，也不增加权限。',
    }
  }
  const action = ref[1]
  const original = ref[2]?.trim()
  const direction = Object.hasOwn(OWNER_DIRECTIONS, action) ? OWNER_DIRECTIONS[action] : undefined
  const [purpose, when] = direction ?? ['其他处理建议', '没有足够信息判断这条建议具体会做什么。']
  // 只有请求中原有的控制语义可描述为一次性同意或停止；写回只收到字符串时不猜。
  const chosenPurpose = !direction && original ? `其他处理建议：${original}` : purpose
  const detail = direction ? (original ? `原说明：${original}` : '') : `原选项：${text.trim()}`
  if (effect === 'stop_and_wait') {
    return {
      label: '停止当前任务',
      consequence: ['提交后停止这张任务，不会继续排查。', detail].filter(Boolean).join(' '),
    }
  }
  const label = effect === 'approve_once' ? `同意本次请求：${chosenPurpose}` : chosenPurpose
  const meaning =
    effect === 'approve_once'
      ? '只确认这一次，不代表所提操作已经开始，也不增加其他权限。'
      : effect === 'business_choice'
        ? '这是你希望的处理方向，答复不等于操作已启动，也不会增加权限。'
        : '这段文字只是在描述建议，不能说明答复的实际效果；请在控制台核对后再选。'
  return { label, consequence: [when, meaning, detail].filter(Boolean).join(' ') }
}

/** 推荐先由调用方按当前请求、修订和证据核实；显示层不会建立或修正绑定。 */
export function ownerRecommendedChoiceLabel(
  category: string,
  options: readonly { readonly id: string; readonly control_effect?: ChoiceEffect }[],
  validated: { readonly option_id: string; readonly option_text: string } | null,
): string | null {
  if (!validated) return null
  const option = options.find((o) => o.id === validated.option_id)
  return option
    ? (ownerRecoveryChoiceCopy(
        category,
        validated.option_text,
        option.control_effect,
        'reference-only',
      )?.label ?? validated.option_text)
    : null
}
