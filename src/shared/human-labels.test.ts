import { describe, expect, it } from 'vitest'
import {
  actionCategoryLabel,
  autonomyPresetLabel,
  decisionDispositionLabel,
  decisionKindLabel,
  environmentLabel,
  findingSeverityLabel,
  humanizeErrorText,
  humanizeLivenessAction,
  humanizeLivenessOwner,
  humanizeLivenessReason,
  humanStageLabel,
  humanStatusLabel,
  isManualPauseError,
  isRedlineCategory,
  provenanceLabel,
  reversibilityLabel,
  workerComponentLabel,
  workerHealthStatusLabel,
} from './human-labels.js'

describe('human-labels 统一词表与人话转换', () => {
  it('统一托管状态与阶段中文名（含交付目标和天问处理中口径）', () => {
    expect(humanStatusLabel('WAITING_HUMAN')).toBe('待你处理')
    expect(humanStatusLabel('WAITING_HUMAN', { decisionStatus: 'PROCESSING' })).toBe('天问处理中')
    expect(humanStatusLabel('PR_READY', { completionTarget: 'merged' })).toBe('待自动合并')
    expect(humanStatusLabel('PR_READY', { completionTarget: 'pr_ready' })).toBe('已完成')
    expect(humanStatusLabel('PR_CONFLICT')).toBe('PR 合并冲突')
    expect(humanStageLabel('execute')).toBe('开发')
    expect(humanStageLabel('archive')).toBe('归档')
  })

  it('将内部错误码与状态前缀转为可读中文并保留上下文', () => {
    expect(humanizeErrorText('RUN_TIMEOUT')).toBe('执行超时')
    expect(humanizeErrorText('HARNESS_UNAVAILABLE: claude not found')).toBe(
      'AI 编程工具暂不可用（未安装或未就绪）：claude not found',
    )
    expect(humanizeErrorText('PAUSED: 控制台人工暂停')).toBe('已暂停：控制台人工暂停')
    expect(humanizeErrorText('owner lease expired')).toBe('任务执行中断，等待自动恢复')
  })

  it('正确识别人工暂停与红线审批类别', () => {
    expect(isManualPauseError('PAUSED: 操作者手工暂停')).toBe(true)
    expect(isManualPauseError('PAUSED_BY_USER')).toBe(true)
    expect(isManualPauseError('UNEXPECTED_STALL')).toBe(false)
    expect(isRedlineCategory('merge_pr.redline')).toBe(true)
    expect(isRedlineCategory('merge_pr.spec_supplement_limit')).toBe(true)
    expect(isRedlineCategory('preference')).toBe(false)
  })

  it('清洗活性状态、服务组件、决策元数据中的英文枚举', () => {
    expect(workerComponentLabel('managed-runner')).toBe('任务执行引擎')
    expect(workerComponentLabel('check-observer')).toBe('CI 状态巡检')
    expect(workerHealthStatusLabel('DEGRADED')).toBe('运行异常')
    expect(workerHealthStatusLabel('RUNNING', true)).toBe('心跳超时')
    expect(decisionKindLabel('approval')).toBe('风险审批')
    expect(environmentLabel('production')).toBe('生产环境')
    expect(reversibilityLabel('irreversible')).toBe('不可撤回')
    expect(actionCategoryLabel('merge_pr.spec_supplement_limit')).toBe('补充需求返工上限')
    expect(decisionDispositionLabel('delegated')).toBe('按项目规则自动采用')
    expect(autonomyPresetLabel('conservative')).toBe('保守模式')
    expect(findingSeverityLabel('degraded')).toBe('降级')
    expect(provenanceLabel('production')).toBe('生产真实数据')
    expect(humanizeLivenessOwner('human_operator')).toBe('等待你处理')
    expect(humanizeLivenessAction('fence_heartbeat_only_stall')).toContain('长时间无实质进展')
    expect(humanizeLivenessAction('wait_for_something_custom')).toBe('等待后续推进')
    expect(humanizeLivenessReason('正在执行 execute 阶段，等待 managed_check_target')).toBe(
      '正在开发，等待 PR 检查任务',
    )
  })
})
