import { describe, expect, it } from 'vitest'
import { ownerRecoveryChoiceCopy } from './rescue-causality-labels.js'

describe('恢复文字只用于展示', () => {
  const text = 'reverify (option-2): 仅核对记录，不同意重新运行'
  it('保留原有限定；停止、一次性同意和未知控制效果绝不从文字猜测', () => {
    expect(
      ownerRecoveryChoiceCopy('owner_decision', text, 'business_choice')?.consequence,
    ).toContain('不同意重新运行')
    expect(ownerRecoveryChoiceCopy('owner_decision', text, 'stop_and_wait')?.label).toBe(
      '停止当前任务',
    )
    expect(ownerRecoveryChoiceCopy('owner_decision', text, 'approve_once')?.label).toContain(
      '同意本次请求',
    )
    expect(ownerRecoveryChoiceCopy('owner_decision', text)?.consequence).toContain(
      '不能说明答复的实际效果',
    )
    expect(
      ownerRecoveryChoiceCopy('owner_decision', 'future_action (option-8):', 'business_choice')
        ?.consequence,
    ).toContain('没有足够信息')
  })
  it('未知代号可能是业务名词：保留原选项供核对，不解释成系统动作', () => {
    const raw = 'cad_v2 (option-8): 保留原始图层'
    const view = ownerRecoveryChoiceCopy('owner_business_tradeoff', raw, 'business_choice')
    expect(view?.consequence).toContain(raw)
    expect(view?.consequence).toContain('没有足够信息')
    expect(view?.label).toContain('保留原始图层')
  })
  it('正常业务文字、参数说明及其他请求中碰巧提到的内部编号均原样保留', () => {
    for (const input of [
      '停止支持旧格式',
      '允许继续兼容 reverify (option-2): 这个格式',
      '重新检查这一份提交',
    ]) {
      expect(
        ownerRecoveryChoiceCopy('owner_business_tradeoff', input, 'business_choice'),
      ).toBeNull()
    }
    expect(ownerRecoveryChoiceCopy('ticket_stage', text, 'business_choice')).toBeNull()
  })
})
