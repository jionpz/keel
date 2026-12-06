import { describe, expect, it } from 'vitest'
import {
  buildExecuteCheckpoint,
  buildReworkHandoffPatch,
  isHumanApprovedRecoveryOption,
  readActiveReworkEnvelope,
} from './ticket-rework.js'

describe('ticket rework envelope and recovery auth', () => {
  it('builds and reads unified rework_envelope across rework kinds', () => {
    const head = 'b'.repeat(40)
    const base = 'a'.repeat(40)

    const ciPatch = buildReworkHandoffPatch(
      {
        kind: 'ci_checks',
        base_sha: base,
        head_sha: head,
        round: 1,
        limit: 3,
        feedback_facts: { failed_checks: [{ name: 'test' }] },
        requested_at: '2026-12-07T00:00:00.000Z',
      },
      { ci_rework: { head_sha: head, round: 1, limit: 3 } },
    )
    const ciEnvelope = readActiveReworkEnvelope(ciPatch, head)
    expect(ciEnvelope).toMatchObject({
      kind: 'ci_checks',
      base_sha: base,
      head_sha: head,
      round: 1,
      limit: 3,
    })
    expect(readActiveReworkEnvelope(ciPatch, 'c'.repeat(40))).toBeNull()

    const prPatch = buildReworkHandoffPatch({
      kind: 'pr_review',
      base_sha: base,
      head_sha: head,
      round: 2,
      limit: 4,
      feedback_facts: { reviewer: 'alice', feedback: 'fix edge case' },
    })
    expect(readActiveReworkEnvelope(prPatch, head)?.kind).toBe('pr_review')

    const commitPatch = buildReworkHandoffPatch({
      kind: 'commit_policy',
      base_sha: base,
      head_sha: head,
      round: 1,
      limit: 3,
      feedback_facts: { detail: 'missing feat: prefix' },
    })
    expect(readActiveReworkEnvelope(commitPatch, head)?.kind).toBe('commit_policy')

    const conflictPatch = buildReworkHandoffPatch({
      kind: 'merge_sync_conflict',
      base_sha: base,
      head_sha: head,
      round: 1,
      limit: 2,
      feedback_facts: { conflict_files: ['src/index.ts'] },
    })
    expect(readActiveReworkEnvelope(conflictPatch, head)?.kind).toBe('merge_sync_conflict')
  })

  it('falls back to legacy ci_rework, pr_rework, and merge_sync_conflict keys', () => {
    const head = 'b'.repeat(40)
    const base = 'a'.repeat(40)

    const legacyCi = {
      ci_rework: {
        target_id: 'target-1',
        pr_number: 12,
        pr_url: 'https://example.test/pr/12',
        head_sha: head,
        round: 1,
        limit: 3,
        failed_checks: [],
      },
    }
    expect(readActiveReworkEnvelope(legacyCi, head)).toMatchObject({
      kind: 'ci_checks',
      head_sha: head,
      round: 1,
      limit: 3,
    })

    const legacyPr = {
      pr_rework: {
        pr_number: 12,
        pr_url: 'https://example.test/pr/12',
        head_sha: head,
        round: 2,
        limit: 5,
        source: 'human_decision',
        reviewer: 'owner',
        feedback: 'handle error',
      },
    }
    expect(readActiveReworkEnvelope(legacyPr, head)).toMatchObject({
      kind: 'pr_review',
      head_sha: head,
      round: 2,
      limit: 5,
    })

    const legacyConflict = {
      merge_sync_conflict: {
        count: 1,
        base_branch: 'main',
        base_sha: base,
        head_sha: head,
        conflict_files: ['a.ts'],
      },
    }
    expect(readActiveReworkEnvelope(legacyConflict, head)).toMatchObject({
      kind: 'merge_sync_conflict',
      base_sha: base,
      head_sha: head,
      round: 1,
    })
  })

  it('builds ExecuteCheckpoint with optional fields cleanly', () => {
    const head = 'b'.repeat(40)
    const expected = 'a'.repeat(40)
    expect(
      buildExecuteCheckpoint({
        source: 'interrupted_execute',
        stageId: 'stage-1',
        attempt: 2,
        expectedInput: expected,
        headCommit: head,
        clean: false,
        error: 'RUN_TIMEOUT',
      }),
    ).toEqual({
      source: 'interrupted_execute',
      stage_id: 'stage-1',
      attempt: 2,
      expected_input: expected,
      head_commit: head,
      clean: false,
      error: 'RUN_TIMEOUT',
    })
    expect(
      buildExecuteCheckpoint({
        source: 'decision_recovery',
        attempt: 3,
        expectedInput: expected,
        headCommit: head,
        clean: true,
      }),
    ).toEqual({
      source: 'decision_recovery',
      attempt: 3,
      expected_input: expected,
      head_commit: head,
      clean: true,
    })
  })

  it('authorizes human recovery semantically by option text instead of hardcoded option-2 id', () => {
    const options = [
      { id: 'opt-stop', text: '停止并等待人工处理' },
      { id: 'opt-approve', text: '批准按恢复边界继续执行' },
      { id: 'option-2', text: 'cancel and abort execution' },
    ]

    expect(isHumanApprovedRecoveryOption(options, 'opt-approve')).toBe(true)
    expect(isHumanApprovedRecoveryOption(options, 'option-2')).toBe(false)
    expect(isHumanApprovedRecoveryOption(options, 'opt-stop')).toBe(false)
    expect(isHumanApprovedRecoveryOption(options, 'missing-id')).toBe(false)

    // options 列表缺失或未匹配时可从 answerText 语义判断，拒绝对无正文的 option-2 盲放行
    expect(isHumanApprovedRecoveryOption(null, 'custom-id', '批准继续重构')).toBe(true)
    expect(isHumanApprovedRecoveryOption(null, 'custom-id', '拒绝恢复请求')).toBe(false)
    expect(isHumanApprovedRecoveryOption(null, 'option-2', null)).toBe(false)
  })
})
