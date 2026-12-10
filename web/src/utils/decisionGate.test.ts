import { beforeEach, describe, expect, it, vi } from 'vitest'

const postAction = vi.fn()
vi.mock('../api.js', () => ({ postAction: (...args: unknown[]) => postAction(...args) }))

const { DuplicateDecisionSubmissionError, decisionSubmissionKey, submitDecisionGateOnce } =
  await import('./decisionGate.js')

function gate(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'managed_decision',
    requestId: `req-${Math.random()}`,
    revision: 1,
    options: [{ id: 'a' }, { id: 'b' }],
    suggestedOptionId: 'a',
    ...overrides,
  } as never
}

describe('submitDecisionGateOnce 共享提交登记', () => {
  beforeEach(() => postAction.mockReset())

  it('在途期间拒绝同一决定的重复提交', async () => {
    let release: () => void = () => {}
    postAction.mockReturnValueOnce(new Promise<void>((r) => (release = r)))
    const g = gate()
    const first = submitDecisionGateOnce('t1', g, 'a', '')
    await expect(submitDecisionGateOnce('t1', g, 'a', '')).rejects.toBeInstanceOf(
      DuplicateDecisionSubmissionError,
    )
    release()
    await first
    expect(postAction).toHaveBeenCalledTimes(1)
  })

  it('成功后仍拒绝重复提交', async () => {
    postAction.mockResolvedValue({ ok: true })
    const g = gate()
    await submitDecisionGateOnce('t1', g, 'a', '')
    await expect(submitDecisionGateOnce('t1', g, 'a', '')).rejects.toBeInstanceOf(
      DuplicateDecisionSubmissionError,
    )
    expect(postAction).toHaveBeenCalledTimes(1)
  })

  it('失败后清除登记，允许重试', async () => {
    postAction.mockRejectedValueOnce(new Error('403')).mockResolvedValueOnce({ ok: true })
    const g = gate()
    await expect(submitDecisionGateOnce('t1', g, 'a', '')).rejects.toThrow('403')
    await submitDecisionGateOnce('t1', g, 'a', '')
    expect(postAction).toHaveBeenCalledTimes(2)
  })

  it('PR 决策 head_sha 变化视为新决定', () => {
    const base = { kind: 'managed_pr_decision', requestId: 'r', revision: 1 }
    expect(decisionSubmissionKey('t1', gate({ ...base, headSha: 'aaa' }))).not.toBe(
      decisionSubmissionKey('t1', gate({ ...base, headSha: 'bbb' })),
    )
  })
})
