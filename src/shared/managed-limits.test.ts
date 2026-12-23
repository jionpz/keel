import { describe, expect, it } from 'vitest'
import {
  DEFAULT_CHECK_TIMEOUT_MS,
  MAX_CHECK_TIMEOUT_MS,
  maxActiveCheckWaitMs,
  resolveCheckTimeoutMs,
} from './managed-limits.js'

describe('resolveCheckTimeoutMs & maxActiveCheckWaitMs（#686-17 / #687-1）', () => {
  it('按 repo > env > 默认 30 分钟优先级解析', () => {
    expect(resolveCheckTimeoutMs(null, {})).toBe(DEFAULT_CHECK_TIMEOUT_MS)
    expect(resolveCheckTimeoutMs(null, { KEEL_CHECK_TIMEOUT_MS: String(45 * 60_000) })).toBe(
      45 * 60_000,
    )
    expect(resolveCheckTimeoutMs(90 * 60_000, { KEEL_CHECK_TIMEOUT_MS: String(45 * 60_000) })).toBe(
      90 * 60_000,
    )
  })

  it('忽略越界或非法的 env 与 repo 配置，回退安全默认', () => {
    expect(resolveCheckTimeoutMs(1000, { KEEL_CHECK_TIMEOUT_MS: 'bad' })).toBe(
      DEFAULT_CHECK_TIMEOUT_MS,
    )
    expect(resolveCheckTimeoutMs(null, { KEEL_CHECK_TIMEOUT_MS: '5000' })).toBe(
      DEFAULT_CHECK_TIMEOUT_MS,
    )
    expect(
      resolveCheckTimeoutMs(MAX_CHECK_TIMEOUT_MS + 1, {
        KEEL_CHECK_TIMEOUT_MS: String(60 * 60_000),
      }),
    ).toBe(60 * 60_000)
  })

  it('活跃检查总等待上限至少 90 分钟且封顶 6 小时', () => {
    expect(maxActiveCheckWaitMs(30 * 60_000)).toBe(90 * 60_000)
    expect(maxActiveCheckWaitMs(60 * 60_000)).toBe(180 * 60_000)
    expect(maxActiveCheckWaitMs(4 * 3600_000)).toBe(MAX_CHECK_TIMEOUT_MS)
  })
})
