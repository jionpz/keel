import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import {
  createJspaceOneWayArchiver,
  type JspaceArchiveConfig,
  type JspaceArchiveEntry,
  resolveJspaceArchiveConfig,
} from './jspace-archive.js'

const ENTRY: JspaceArchiveEntry = {
  taskId: '11111111-1111-4111-8111-111111111111',
  repoId: 'repo-1',
  remoteUrl: 'https://github.com/acme/demo.git',
  ticketTitle: '修复超时泄漏 postgresql://keel:topsecret@db:5432/keel',
  terminalStatus: 'DONE',
  commitSha: 'a'.repeat(40),
  prUrl: 'https://github.com/acme/demo/pull/42',
  humanDecisionSummary: '批准采用方案 A，凭据 token=ghp_1234567890abcdefghij1234567890',
  lessons: ['子进程需独立 setsid 回收'],
  evidenceRefs: ['run-1/stdout:0:128'],
  completedAt: '2026-12-08T12:00:00.000Z',
}

function enabledConfig(overrides: Partial<JspaceArchiveConfig> = {}): JspaceArchiveConfig {
  return {
    enabled: true,
    workbenchDir: '/tmp/jspace-wb',
    bin: 'jspace',
    projectMap: { 'repo-1': 'keel' },
    applyAfterStage: false,
    maxRetries: 3,
    baseBackoffMs: 1000,
    ...overrides,
  }
}

describe('JSpace 可选单向归档适配', () => {
  it('未配置时零依赖无动作，未映射仓库安全跳过', async () => {
    const disabledCfg = resolveJspaceArchiveConfig({})
    expect(disabledCfg.enabled).toBe(false)

    const execFn = vi.fn()
    const archiverDisabled = createJspaceOneWayArchiver({ config: disabledCfg, execFn })
    expect(await archiverDisabled.archive(ENTRY)).toEqual({ status: 'disabled' })
    expect(execFn).not.toHaveBeenCalled()

    const archiverUnmapped = createJspaceOneWayArchiver({
      config: enabledConfig({ projectMap: { 'other-repo': 'demo' } }),
      execFn,
    })
    expect(await archiverUnmapped.archive(ENTRY)).toEqual({
      status: 'unmapped_repo',
      repoId: 'repo-1',
    })
    expect(execFn).not.toHaveBeenCalled()
  })

  it('按 jspace pending stage 真实 CLI 契约脱敏单向归档，并幂等去重不重复写入', async () => {
    let capturedContent = ''
    let capturedTempFile = ''
    const execFn = vi.fn(async (_bin: string, args: readonly string[]) => {
      const contentIdx = args.indexOf('--content')
      capturedTempFile = contentIdx >= 0 ? (args[contentIdx + 1] ?? '') : ''
      capturedContent = readFileSync(capturedTempFile, 'utf8')
      return { stdout: 'staged', stderr: '' }
    })

    const archiver = createJspaceOneWayArchiver({ config: enabledConfig(), execFn })
    const first = await archiver.archive(ENTRY)
    expect(first.status).toBe('archived')
    expect(execFn).toHaveBeenCalledTimes(1)
    expect(existsSync(capturedTempFile)).toBe(false)
    expect(capturedContent).toContain('# [DONE]')
    expect(capturedContent).toContain('## Human Decision')
    expect(capturedContent).toContain('## Reusable Lessons')
    expect(capturedContent).toContain('## Evidence Pointers')
    expect(capturedContent).not.toContain('topsecret')
    expect(capturedContent).not.toContain('ghp_1234567890abcdefghij1234567890')

    const callArgs = execFn.mock.calls[0]?.[1] ?? []
    expect(callArgs[0]).toBe('pending')
    expect(callArgs[1]).toBe('stage')
    expect(callArgs).toContain('--producer')
    expect(callArgs).toContain('tool_output')

    // 二次调用精确幂等，不再起子进程
    const dup = await archiver.archive(ENTRY)
    expect(dup.status).toBe('already_archived')
    expect(execFn).toHaveBeenCalledTimes(1)
  })

  it('外部 CLI 失败不阻断 Keel，可观测待重试并支持后续重放成功，超限进入 failed', async () => {
    let now = 10_000
    let shouldFail = true
    const execFn = vi.fn(async () => {
      if (shouldFail) {
        throw new Error('gbrain lock conflict postgresql://user:leakme@host:5432/db')
      }
      return { stdout: 'ok', stderr: '' }
    })

    const archiver = createJspaceOneWayArchiver({
      config: enabledConfig({ maxRetries: 2 }),
      execFn,
      nowMs: () => now,
    })

    const r1 = await archiver.archive(ENTRY)
    expect(r1.status).toBe('pending_retry')
    if (r1.status === 'pending_retry') {
      expect(r1.attempts).toBe(1)
      expect(r1.error).not.toContain('leakme')
    }
    expect(archiver.inspectPending()).toHaveLength(1)

    now += 2000
    shouldFail = false
    const r2 = await archiver.archive(ENTRY)
    expect(r2.status).toBe('archived')
    expect(archiver.inspectPending()).toHaveLength(0)

    // 新条目连续失败达到 maxRetries -> failed
    shouldFail = true
    const entry2 = { ...ENTRY, taskId: '22222222-2222-4222-8222-222222222222' }
    expect((await archiver.archive(entry2)).status).toBe('pending_retry')
    const exhausted = await archiver.archive(entry2)
    expect(exhausted.status).toBe('failed')
  })
})
