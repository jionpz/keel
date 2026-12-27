import { describe, expect, it } from 'vitest'
import {
  DEFAULT_CHECK_TIMEOUT_MS,
  DEFAULT_GIT_REMOTE_TIMEOUT_MS,
  MAX_CHECK_TIMEOUT_MS,
  MAX_GIT_REMOTE_TIMEOUT_MS,
  MIN_GIT_REMOTE_TIMEOUT_MS,
  managedActionExecutionLeaseMs,
  maxActiveCheckWaitMs,
  resolveCheckTimeoutMs,
  resolveGitHttpLowSpeedTimeSeconds,
  resolveGitMirrorLockTimeoutMs,
  resolveGitRemoteTimeoutMs,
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

describe('resolveGitRemoteTimeoutMs 及联动锁/低速/租约派生', () => {
  it('按 repo.git_remote_timeout_ms > KEEL_GIT_REMOTE_TIMEOUT_MS > 默认 10 分钟解析', () => {
    expect(resolveGitRemoteTimeoutMs(null, {})).toBe(DEFAULT_GIT_REMOTE_TIMEOUT_MS)
    expect(resolveGitRemoteTimeoutMs(undefined, {})).toBe(10 * 60_000)
    expect(
      resolveGitRemoteTimeoutMs(null, { KEEL_GIT_REMOTE_TIMEOUT_MS: String(15 * 60_000) }),
    ).toBe(15 * 60_000)
    expect(
      resolveGitRemoteTimeoutMs(25 * 60_000, {
        KEEL_GIT_REMOTE_TIMEOUT_MS: String(15 * 60_000),
      }),
    ).toBe(25 * 60_000)
  })

  it('忽略越界（<10s 或 >60m）与非整数配置，回退下一级安全值', () => {
    expect(
      resolveGitRemoteTimeoutMs(MIN_GIT_REMOTE_TIMEOUT_MS - 1, {
        KEEL_GIT_REMOTE_TIMEOUT_MS: 'bad',
      }),
    ).toBe(DEFAULT_GIT_REMOTE_TIMEOUT_MS)
    expect(resolveGitRemoteTimeoutMs(null, { KEEL_GIT_REMOTE_TIMEOUT_MS: '9999' })).toBe(
      DEFAULT_GIT_REMOTE_TIMEOUT_MS,
    )
    expect(
      resolveGitRemoteTimeoutMs(MAX_GIT_REMOTE_TIMEOUT_MS + 1, {
        KEEL_GIT_REMOTE_TIMEOUT_MS: String(20 * 60_000),
      }),
    ).toBe(20 * 60_000)
  })

  it('联动派生同仓镜像锁等待、HTTP 低速时间窗口与 Outbox EXECUTING 租约', () => {
    expect(resolveGitMirrorLockTimeoutMs(10 * 60_000)).toBe(10 * 60_000 + 30_000)
    expect(resolveGitHttpLowSpeedTimeSeconds(10_000)).toBe(30)
    expect(resolveGitHttpLowSpeedTimeSeconds(10 * 60_000)).toBe(300)
    expect(resolveGitHttpLowSpeedTimeSeconds(60 * 60_000)).toBe(600)
    expect(managedActionExecutionLeaseMs(10_000)).toBe(300_000)
    expect(managedActionExecutionLeaseMs(20 * 60_000)).toBe(21 * 60_000)
  })
})
