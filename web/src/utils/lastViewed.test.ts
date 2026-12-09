import { describe, expect, it } from 'vitest'
import type { WorkItem } from '../types.js'
import { computeLivenessTone } from './statusText.js'
import { applyLastViewedLiveness } from './workItems.js'

const NOW = Date.parse('2026-12-09T12:00:00Z')
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString()
const MIN = 60_000
const HOUR = 60 * MIN

describe('computeLivenessTone 相对上次查看', () => {
  it('无查看记录时沿用固定 5 分钟', () => {
    expect(computeLivenessTone('RUNNING', iso(6 * MIN), null, NOW)).toBe('stuck')
    expect(computeLivenessTone('RUNNING', iso(2 * MIN), null, NOW)).toBe('silent')
  })

  it('上次查看之后有进展则不算卡住', () => {
    const lastViewed = NOW - 8 * HOUR
    expect(computeLivenessTone('RUNNING', iso(2 * HOUR), null, NOW, lastViewed)).toBe('silent')
  })

  it('自上次查看以来无进展则卡住', () => {
    const lastViewed = NOW - 8 * HOUR
    expect(computeLivenessTone('RUNNING', iso(9 * HOUR), null, NOW, lastViewed)).toBe('stuck')
  })

  it('刚查看过时仍保留 5 分钟下限', () => {
    const lastViewed = NOW - 30_000
    expect(computeLivenessTone('RUNNING', iso(2 * MIN), null, NOW, lastViewed)).toBe('silent')
    expect(computeLivenessTone('RUNNING', iso(6 * MIN), null, NOW, lastViewed)).toBe('stuck')
  })

  it('标签长开时，本次会话内发生的停滞超过 5 分钟即判卡住', () => {
    const lastViewed = NOW - 8 * HOUR
    const sessionStart = NOW - HOUR
    expect(computeLivenessTone('RUNNING', iso(30 * MIN), null, NOW, lastViewed, sessionStart)).toBe(
      'stuck',
    )
    expect(computeLivenessTone('RUNNING', iso(2 * MIN), null, NOW, lastViewed, sessionStart)).toBe(
      'silent',
    )
  })

  it('离开期间有进展、打开后仍无新进展时为 silent', () => {
    const lastViewed = NOW - 8 * HOUR
    const sessionStart = NOW - HOUR
    expect(computeLivenessTone('RUNNING', iso(3 * HOUR), null, NOW, lastViewed, sessionStart)).toBe(
      'silent',
    )
  })

  it('非运行状态始终为 none', () => {
    expect(computeLivenessTone('DONE', iso(9 * HOUR), null, NOW, NOW - HOUR)).toBe('none')
  })
})

describe('applyLastViewedLiveness', () => {
  const base = { id: 'a', updated_at: null, liveness_tone: 'stuck' } as unknown as WorkItem

  it('无查看记录时原样返回', () => {
    const items = [base]
    expect(applyLastViewedLiveness(items, null, NOW)).toBe(items)
  })

  it('服务端 stuck 但上次查看后有进展时降为 silent', () => {
    const item = { ...base, last_progress_at: iso(HOUR) }
    const [out] = applyLastViewedLiveness([item], NOW - 8 * HOUR, NOW)
    expect(out?.liveness_tone).toBe('silent')
  })

  it('上次查看后无进展时保持 stuck，非 stuck 项不动', () => {
    const stuck = { ...base, last_progress_at: iso(9 * HOUR) }
    const active = { ...base, id: 'b', liveness_tone: 'active' } as WorkItem
    const out = applyLastViewedLiveness([stuck, active], NOW - 8 * HOUR, NOW)
    expect(out[0]?.liveness_tone).toBe('stuck')
    expect(out[1]).toBe(active)
  })
})
