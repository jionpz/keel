import { describe, expect, it } from 'vitest'
import {
  type ControlReceiptVerificationFacts,
  type ExecutionReceiptV1,
  verifyExecutionReceiptV1,
} from './execution-receipt.js'
import { tryRepairCosmeticStageReceipt } from './ticket-protocol.js'

const COMMIT_SHA = 'a'.repeat(40)
const TREE_SHA = 'b'.repeat(40)
const PKG_DIGEST = 'c'.repeat(64)

function hasUnpairedSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i += 1
      continue
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true
  }
  return false
}

function baseReceipt(overrides: Partial<ExecutionReceiptV1> = {}): ExecutionReceiptV1 {
  return {
    schema: 'keel-execution-receipt/v1',
    delivery_kind: 'jstack_managed',
    task_id: 'task-1',
    attempt: 2,
    stage: 'execute',
    package_digest: PKG_DIGEST,
    commit_sha: COMMIT_SHA,
    tree_sha: TREE_SHA,
    verify_results: [{ command: 'pnpm test', exit_code: 0 }],
    artifact_paths: ['src/control/managed/execution-receipt.ts'],
    raw_log_ref: 'run-1/stdout:0:0',
    ...overrides,
  }
}

function baseFacts(
  overrides: Partial<ControlReceiptVerificationFacts> = {},
): ControlReceiptVerificationFacts {
  return {
    expectedTaskId: 'task-1',
    expectedAttempt: 2,
    expectedStage: 'execute',
    expectedPackageDigest: PKG_DIGEST,
    observedCommitSha: COMMIT_SHA,
    observedTreeSha: TREE_SHA,
    allowedScopePaths: ['src/control/managed'],
    requireJstackDelivery: true,
    requireVerifiedChecks: true,
    ...overrides,
  }
}

describe('Execution Receipt v1 与 cosmetic 多字节修复', () => {
  it('校验合法 jstack_managed 回执，拒绝 generic_shell 冒充工程交付', () => {
    expect(verifyExecutionReceiptV1(baseReceipt(), baseFacts()).ok).toBe(true)

    const shellReceipt = baseReceipt({ delivery_kind: 'generic_shell' })
    const denied = verifyExecutionReceiptV1(
      shellReceipt,
      baseFacts({ requireJstackDelivery: true }),
    )
    expect(denied.ok).toBe(false)
    if (!denied.ok) expect(denied.error.kind).toBe('STAGE_GATE_FAILED')

    expect(
      verifyExecutionReceiptV1(shellReceipt, baseFacts({ requireJstackDelivery: false })).ok,
    ).toBe(true)
  })

  it('拒绝 7 位短 SHA、错误 tree_sha/package_digest、越界路径以及 worker 自报假绿', () => {
    const shortCommit = verifyExecutionReceiptV1(
      baseReceipt({ commit_sha: 'abcdef1' }),
      baseFacts(),
    )
    expect(shortCommit.ok).toBe(false)

    const wrongTree = verifyExecutionReceiptV1(
      baseReceipt({ tree_sha: 'f'.repeat(40) }),
      baseFacts(),
    )
    expect(wrongTree.ok).toBe(false)

    const wrongDigest = verifyExecutionReceiptV1(
      baseReceipt({ package_digest: 'd'.repeat(64) }),
      baseFacts(),
    )
    expect(wrongDigest.ok).toBe(false)

    const escapePath = verifyExecutionReceiptV1(
      baseReceipt({ artifact_paths: ['../secrets.txt'] }),
      baseFacts(),
    )
    expect(escapePath.ok).toBe(false)

    // 即使 worker 自报 passed=true，但 verify_results 失败或为空，Control 必须拒绝
    const forgedPassEmpty = verifyExecutionReceiptV1(
      baseReceipt({ verify_results: [], worker_claimed_gate_summary: { passed: true } }),
      baseFacts(),
    )
    expect(forgedPassEmpty.ok).toBe(false)

    const forgedPassFail = verifyExecutionReceiptV1(
      baseReceipt({
        verify_results: [{ command: 'pnpm test', exit_code: 1 }],
        worker_claimed_gate_summary: { passed: true },
      }),
      baseFacts(),
    )
    expect(forgedPassFail.ok).toBe(false)
  })

  it('tryRepairCosmeticStageReceipt 截断超长多字节 summary 时不破坏 UTF-16 代理对', () => {
    const longEmoji = '摘要🚀测试🧪'.repeat(3000)
    const repaired = tryRepairCosmeticStageReceipt({
      schema_version: '1.0',
      stage: 'execute',
      status: 'completed',
      summary: longEmoji,
      commit: COMMIT_SHA,
    })
    expect(repaired).not.toBeNull()
    const summary = String(repaired?.repaired.summary ?? '')
    expect(summary.length).toBeLessThanOrEqual(16000)
    expect(hasUnpairedSurrogate(summary)).toBe(false)
    expect(summary).toContain('...[cosmetic summary bounded]...')
  })
})
