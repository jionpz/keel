import { beforeEach, describe, expect, it, vi } from 'vitest'

const postAction = vi.fn()
vi.mock('../api.js', () => ({ postAction: (...args: unknown[]) => postAction(...args) }))

const {
  DuplicateDecisionSubmissionError,
  decisionSubmissionCount,
  decisionSubmissionKey,
  getGateReasonError,
  reconcileDecisionSubmissions,
  resolveDefaultGateOption,
  submitDecisionGateOnce,
} = await import('./decisionGate.js')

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

it('待处理建议若对应停止选项或没有对应项，不替用户默认选择', () => {
  const options = [{ id: 'go' }, { id: 'stop', controlEffect: 'stop_and_wait' }]
  expect(resolveDefaultGateOption(gate({ options, suggestedOptionId: 'stop' }))).toBe('')
  expect(resolveDefaultGateOption(gate({ options, suggestedOptionId: 'old' }))).toBe('')
  expect(resolveDefaultGateOption(gate({ options, suggestedOptionId: 'go' }))).toBe('go')
})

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

  it('服务端确认 gate 关闭或替换后回收 done 登记，当前 gate 与在途登记保留', async () => {
    postAction.mockResolvedValue({ ok: true })
    const before = decisionSubmissionCount()
    const done = gate()
    await submitDecisionGateOnce('t-gc', done, 'a', '')
    const doneKey = decisionSubmissionKey('t-gc', done)

    // 服务端仍显示同一 gate（尚未同步）：保留，继续拒绝重复提交
    reconcileDecisionSubmissions('t-gc', doneKey)
    await expect(submitDecisionGateOnce('t-gc', done, 'a', '')).rejects.toBeInstanceOf(
      DuplicateDecisionSubmissionError,
    )

    // 在途的另一项不受影响
    let release: () => void = () => {}
    postAction.mockReturnValueOnce(new Promise<void>((r) => (release = r)))
    const other = gate()
    const inflight = submitDecisionGateOnce('t-other', other, 'a', '')

    // 服务端确认 gate 已关闭：回收
    reconcileDecisionSubmissions('t-gc', null)
    reconcileDecisionSubmissions('t-other', null)
    expect(decisionSubmissionCount()).toBe(before + 1)
    release()
    await inflight
    reconcileDecisionSubmissions('t-other', null)
    expect(decisionSubmissionCount()).toBe(before)
  })

  it('gate 关闭时仍在途的登记在 POST 成功后直接回收，不残留 done', async () => {
    const before = decisionSubmissionCount()
    let release: () => void = () => {}
    postAction.mockReturnValueOnce(new Promise<void>((r) => (release = r)))
    const g = gate()
    const inflight = submitDecisionGateOnce('t-stale', g, 'a', '')
    reconcileDecisionSubmissions('t-stale', null)
    expect(decisionSubmissionCount()).toBe(before + 1)
    release()
    await inflight
    expect(decisionSubmissionCount()).toBe(before)
  })

  it('在途期间 gate 变走又恢复时，成功登记仍阻止重复提交', async () => {
    let release: () => void = () => {}
    postAction.mockReturnValueOnce(new Promise<void>((r) => (release = r)))
    const g = gate()
    const key = decisionSubmissionKey('t-back', g)
    const inflight = submitDecisionGateOnce('t-back', g, 'a', '')
    reconcileDecisionSubmissions('t-back', null)
    reconcileDecisionSubmissions('t-back', key)
    release()
    await inflight
    await expect(submitDecisionGateOnce('t-back', g, 'a', '')).rejects.toBeInstanceOf(
      DuplicateDecisionSubmissionError,
    )
  })

  it('PR 决策 head_sha 或 observedHeadSha 变化视为新决定，且 adopt_head 免填理由并提交最新 observedHeadSha', async () => {
    const base = { kind: 'managed_pr_decision', requestId: 'r', revision: 1 }
    expect(decisionSubmissionKey('t1', gate({ ...base, headSha: 'aaa' }))).not.toBe(
      decisionSubmissionKey('t1', gate({ ...base, headSha: 'bbb' })),
    )
    expect(
      decisionSubmissionKey('t1', gate({ ...base, headSha: 'aaa', observedHeadSha: 'ccc' })),
    ).not.toBe(
      decisionSubmissionKey('t1', gate({ ...base, headSha: 'aaa', observedHeadSha: 'ddd' })),
    )
    const g = gate({
      ...base,
      headSha: 'a'.repeat(40),
      observedHeadSha: 'b'.repeat(40),
    })
    expect(getGateReasonError(g, 'adopt_head', '')).toEqual({ required: false, error: null })
    expect(getGateReasonError(g, 'reject', '').error).toBeTruthy()
    await submitDecisionGateOnce('t-adopt', g, 'adopt_head', '')
    expect(postAction).toHaveBeenCalledWith('/api/tickets/t-adopt/pr-decision', {
      decision: 'adopt_head',
      head_sha: 'b'.repeat(40),
    })
  })
})
