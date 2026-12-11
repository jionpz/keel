import { describe, expect, it } from 'vitest'
import {
  buildWorkTurnHandoff,
  normalizeWorkTurnFailureClass,
  selectScopedWorkTurnHandoff,
  selectSessionRefForResume,
} from './work-turn-handoff.js'

const BASE_COMMIT = 'a'.repeat(40)
const NEXT_COMMIT = 'b'.repeat(40)

describe('work-turn-handoff (#484)', () => {
  it('把 RUN_TIMEOUT / RUN_TURN_LIMIT / RUN_STALLED 归一为同一 slice_exhausted 指纹并屏蔽 session_ref 变化', () => {
    expect(normalizeWorkTurnFailureClass('RUN_TIMEOUT')).toBe('slice_exhausted')
    expect(normalizeWorkTurnFailureClass('RUN_TURN_LIMIT')).toBe('slice_exhausted')
    expect(normalizeWorkTurnFailureClass('RUN_STALLED')).toBe('slice_exhausted')

    const round1 = buildWorkTurnHandoff({
      prior: null,
      stage: 'execute',
      role: 'developer',
      attempt: 1,
      worktreePath: '/tmp/wt-1',
      inputCommit: BASE_COMMIT,
      headCommit: BASE_COMMIT,
      clean: true,
      effectiveDiffDigest: null,
      errorKind: 'RUN_TIMEOUT',
      errorDetail: 'wall clock timeout token=ghp_1234567890abcdef at /tmp/wt-1/src/a.ts',
      provenance: {
        harness_id: 'claude-code',
        model: 'm1',
        native_session_ref: 'sess-1',
        session_refs_observed: ['sess-1'],
        session_ref_changed: false,
        failover_trace: [],
        turn_observation: {
          read_files: [{ path: '/tmp/wt-1/src/a.ts', range: 'offset=1,limit=50' }],
          command_categories: ['read', 'search'],
          tool_call_count: 10,
          edit_or_write_count: 0,
          last_assistant_text: '已排查 src/a.ts，未修改',
          repeated_probe: null,
        },
      },
    })

    expect(round1.made_progress).toBe(true)
    expect(round1.repeated_failure).toBe(false)
    expect(round1.should_resume_session).toBe(true)
    expect(round1.error_detail).not.toContain('ghp_1234567890abcdef')
    expect(round1.error_detail).not.toContain('/tmp/wt-1/')
    expect(round1.read_files).toEqual([{ path: 'src/a.ts', range: 'offset=1,limit=50' }])

    // 第 2 轮错误码变成 RUN_TURN_LIMIT、session_ref 换了，但读取集合和 git 现场完全相同
    const round2 = buildWorkTurnHandoff({
      prior: round1,
      stage: 'execute',
      role: 'developer',
      attempt: 2,
      worktreePath: '/tmp/wt-1',
      inputCommit: BASE_COMMIT,
      headCommit: BASE_COMMIT,
      clean: true,
      effectiveDiffDigest: null,
      errorKind: 'RUN_TURN_LIMIT',
      errorDetail: 'max_turns=40',
      provenance: {
        harness_id: 'claude-code',
        model: 'm1',
        native_session_ref: 'sess-2',
        session_refs_observed: ['sess-2'],
        session_ref_changed: false,
        failover_trace: [],
        turn_observation: {
          read_files: [{ path: 'src/a.ts', range: 'offset=1,limit=50' }],
          command_categories: ['read'],
          tool_call_count: 8,
          edit_or_write_count: 0,
          last_assistant_text: '仍在读同一处',
          repeated_probe: null,
        },
      },
    })

    expect(round2.failure_fingerprint).toBe(round1.failure_fingerprint)
    expect(round2.consecutive_same_fingerprint).toBe(2)
    expect(round2.repeated_failure).toBe(true)
    expect(round2.should_resume_session).toBe(false)
  })

  it('正常长探索（每轮读取不同文件）每轮都算有效进展，不会被误标为重复失败', () => {
    const r1 = buildWorkTurnHandoff({
      prior: null,
      stage: 'execute',
      role: 'developer',
      attempt: 1,
      worktreePath: '/tmp/wt-1',
      inputCommit: BASE_COMMIT,
      headCommit: BASE_COMMIT,
      clean: true,
      effectiveDiffDigest: null,
      errorKind: 'RUN_TURN_LIMIT',
      errorDetail: 'max_turns=40',
      provenance: {
        harness_id: 'claude-code',
        model: null,
        native_session_ref: 'sess-a',
        session_refs_observed: ['sess-a'],
        session_ref_changed: false,
        failover_trace: [],
        turn_observation: {
          read_files: [{ path: 'packages/a/index.ts' }],
          command_categories: ['read', 'search'],
          tool_call_count: 20,
          edit_or_write_count: 0,
          last_assistant_text: '看完包 A',
          repeated_probe: null,
        },
      },
    })

    const r2 = buildWorkTurnHandoff({
      prior: r1,
      stage: 'execute',
      role: 'developer',
      attempt: 2,
      worktreePath: '/tmp/wt-1',
      inputCommit: BASE_COMMIT,
      headCommit: BASE_COMMIT,
      clean: true,
      effectiveDiffDigest: null,
      errorKind: 'RUN_TURN_LIMIT',
      errorDetail: 'max_turns=40',
      provenance: {
        harness_id: 'claude-code',
        model: null,
        native_session_ref: 'sess-a',
        session_refs_observed: ['sess-a'],
        session_ref_changed: false,
        failover_trace: [],
        turn_observation: {
          read_files: [{ path: 'packages/b/index.ts' }],
          command_categories: ['read', 'search'],
          tool_call_count: 25,
          edit_or_write_count: 0,
          last_assistant_text: '继续看包 B',
          repeated_probe: null,
        },
      },
    })

    expect(r2.made_progress).toBe(true)
    expect(r2.newly_read_files).toEqual([{ path: 'packages/b/index.ts' }])
    expect(r2.cumulative_read_files).toEqual([
      { path: 'packages/a/index.ts' },
      { path: 'packages/b/index.ts' },
    ])
    expect(r2.failure_fingerprint).not.toBe(r1.failure_fingerprint)
    expect(r2.repeated_failure).toBe(false)
    expect(r2.should_resume_session).toBe(true)
  })

  it('触发连续探测（pwd 空转）时不续用原会话；第 2 次同探测判为重复失败', () => {
    const r1 = buildWorkTurnHandoff({
      prior: null,
      stage: 'execute',
      role: 'developer',
      attempt: 1,
      worktreePath: '/tmp/wt-1',
      inputCommit: BASE_COMMIT,
      headCommit: BASE_COMMIT,
      clean: true,
      effectiveDiffDigest: null,
      errorKind: 'RUN_TURN_LIMIT',
      errorDetail: '连续 5 轮成功查询工作区状态',
      provenance: {
        harness_id: 'claude-code',
        model: null,
        native_session_ref: 'sess-spin',
        session_refs_observed: ['sess-spin'],
        session_ref_changed: false,
        failover_trace: [],
        turn_observation: {
          read_files: [],
          command_categories: ['workspace_query'],
          tool_call_count: 5,
          edit_or_write_count: 0,
          last_assistant_text: null,
          repeated_probe: { kind: 'workspace_query', turns: 5 },
        },
      },
    })

    expect(r1.made_progress).toBe(false)
    expect(r1.should_resume_session).toBe(false)

    const r2 = buildWorkTurnHandoff({
      prior: r1,
      stage: 'execute',
      role: 'developer',
      attempt: 2,
      worktreePath: '/tmp/wt-1',
      inputCommit: BASE_COMMIT,
      headCommit: BASE_COMMIT,
      clean: true,
      effectiveDiffDigest: null,
      errorKind: 'RUN_TIMEOUT',
      errorDetail: '连续 7 轮成功查询工作区状态',
      provenance: {
        harness_id: 'claude-code',
        model: null,
        native_session_ref: 'sess-fresh',
        session_refs_observed: ['sess-fresh'],
        session_ref_changed: false,
        failover_trace: [],
        turn_observation: {
          read_files: [{ path: 'README.md' }],
          command_categories: ['workspace_query'],
          tool_call_count: 8,
          edit_or_write_count: 0,
          last_assistant_text: null,
          repeated_probe: { kind: 'workspace_query', turns: 7 },
        },
      },
    })

    expect(r2.repeated_failure).toBe(true)
    expect(r2.should_resume_session).toBe(false)
  })

  it('严格隔离 verify / review / 加审多遍的会话与交接上下文', () => {
    const execRecord = buildWorkTurnHandoff({
      prior: null,
      stage: 'execute',
      role: 'developer',
      attempt: 1,
      worktreePath: '/tmp/wt-1',
      inputCommit: BASE_COMMIT,
      headCommit: BASE_COMMIT,
      clean: true,
      effectiveDiffDigest: null,
      errorKind: 'RUN_TIMEOUT',
      errorDetail: 'timeout',
      provenance: {
        harness_id: 'claude-code',
        model: null,
        native_session_ref: 'exec-sess-1',
        session_refs_observed: ['exec-sess-1'],
        session_ref_changed: false,
        failover_trace: [],
        turn_observation: {
          read_files: [{ path: 'src/a.ts' }],
          command_categories: ['read'],
          tool_call_count: 1,
          edit_or_write_count: 0,
          last_assistant_text: 'secret author note',
          repeated_probe: null,
        },
      },
    })
    const handoff = { work_turn_handoff: execRecord }

    expect(
      selectScopedWorkTurnHandoff({
        handoff,
        stage: 'verify',
        role: 'verifier',
        worktreePath: '/tmp/wt-1',
        inputCommit: NEXT_COMMIT,
      }),
    ).toBeNull()
    expect(
      selectScopedWorkTurnHandoff({
        handoff,
        stage: 'review',
        role: 'reviewer',
        worktreePath: '/tmp/wt-1',
        inputCommit: NEXT_COMMIT,
      }),
    ).toBeNull()
    expect(
      selectSessionRefForResume({
        handoff,
        stage: 'review',
        role: 'reviewer',
        worktreePath: '/tmp/wt-1',
        inputCommit: NEXT_COMMIT,
      }),
    ).toBeUndefined()
    expect(
      selectSessionRefForResume({
        handoff,
        stage: 'execute',
        role: 'developer',
        worktreePath: '/tmp/wt-1',
        inputCommit: BASE_COMMIT,
        harnessId: 'claude-code',
      }),
    ).toBe('exec-sess-1')
    expect(
      selectSessionRefForResume({
        handoff,
        stage: 'execute',
        role: 'developer',
        worktreePath: '/tmp/wt-1',
        inputCommit: BASE_COMMIT,
        harnessId: 'codex',
      }),
    ).toBeUndefined()
  })
})
