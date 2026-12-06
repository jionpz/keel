import { describe, expect, it } from 'vitest'
import type { TicketStageRecord } from '../types.js'
import { claimFromResult, receiptFromEvidence, receiptFromStage } from './stageReceipt.js'

function stage(
  overrides: Partial<TicketStageRecord> & Pick<TicketStageRecord, 'stage'>,
): TicketStageRecord {
  return {
    id: `s-${overrides.stage}`,
    task_id: 't',
    stage: overrides.stage,
    attempt: overrides.attempt ?? 1,
    status: overrides.status ?? 'SUCCEEDED',
    baseline_commit: '75c5fd2',
    input_commit: '75c5fd2',
    output_commit: overrides.output_commit ?? null,
    result: overrides.result ?? null,
    evidence: overrides.evidence ?? null,
    usage: overrides.usage ?? null,
    error: overrides.error ?? null,
    started_at: overrides.started_at ?? '2026-11-28T09:00:00Z',
    ended_at: overrides.ended_at ?? '2026-11-28T09:01:05Z',
  }
}

describe('阶段收据投影', () => {
  it('execute 收据：claim 只作说明，提交和耗时由事实渲染', () => {
    const receipt = receiptFromStage(
      stage({
        stage: 'execute',
        result: { claim: '把阶段结论改为结构化收据', commit: '84a18b2' },
        output_commit: '84a18b2',
      }),
    )
    expect(receipt.title).toBe('开发 · 已完成（第 1 次尝试）')
    expect(receipt.claim).toBe('把阶段结论改为结构化收据')
    expect(receipt.facts).toContainEqual({ label: '提交', value: '84a18b2', mono: true })
    expect(receipt.facts).toContainEqual({ label: '耗时', value: '1m 5s' })
    expect(receipt.next).toBe('进入验证')
  })

  it('verify 只从 checks 计算通过数，不从 claim 读结论', () => {
    const receipt = receiptFromStage(
      stage({
        stage: 'verify',
        result: {
          claim: '验证收据投影与窄屏布局',
          checks: [
            {
              command: 'pnpm test',
              exit_code: 0,
              passed: true,
              output_digest: 'a'.repeat(64),
              output_excerpt: 'ok',
            },
            {
              command: 'pnpm typecheck',
              exit_code: 0,
              passed: true,
              output_digest: 'b'.repeat(64),
              output_excerpt: 'ok',
            },
          ],
        },
      }),
    )
    expect(receipt.claim).toBe('验证收据投影与窄屏布局')
    expect(receipt.facts).toContainEqual({ label: '检查', value: '2/2 通过' })
    expect(receipt.next).toBe('进入评审')
  })

  it('review 返工：status 决定 tone 与下一步，open finding 由 review 计算', () => {
    const receipt = receiptFromStage(
      stage({
        stage: 'review',
        status: 'REWORK',
        result: {
          claim: '评审要求补充边界说明',
          review: {
            reviewed_commit: '384bddb',
            diff_digest: 'a'.repeat(64),
            findings: [
              { id: 'f1', severity: 'high', summary: '一', disposition: 'open', reason: 'x' },
              { id: 'f2', severity: 'low', summary: '二', disposition: 'open', reason: 'y' },
            ],
          },
        },
      }),
    )
    expect(receipt.tone).toBe('warning')
    expect(receipt.facts).toContainEqual({ label: '评审', value: '2 条待处理意见' })
    expect(receipt.next).toBe('回到开发')
  })

  it('review 通过且无 open finding 时显示无未决问题', () => {
    const receipt = receiptFromStage(
      stage({
        stage: 'review',
        status: 'SUCCEEDED',
        result: {
          claim: '代码评审通过',
          review: {
            reviewed_commit: '384bddb',
            diff_digest: 'a'.repeat(64),
            findings: [],
          },
        },
      }),
    )
    expect(receipt.facts).toContainEqual({ label: '评审', value: '无未决问题' })
    expect(receipt.facts).toContainEqual({ label: '评审提交', value: '384bddb', mono: true })
  })

  it('land 收据显示分支与提交，下一步等待最终归档', () => {
    const receipt = receiptFromStage(
      stage({
        stage: 'land',
        result: {
          claim: '交付控制台阶段收据，保留分支回滚点',
          land: {
            branch: 'ai/keel-194',
            commit: '84a18b2',
            action_intent: { kind: 'push_and_pr', remote: 'origin', pr_title: 't', pr_body: 'b' },
          },
        },
      }),
    )
    expect(receipt.facts).toContainEqual({ label: '分支', value: 'ai/keel-194', mono: true })
    expect(receipt.facts).toContainEqual({ label: '提交', value: '84a18b2', mono: true })
    expect(receipt.next).toBe('等待最终归档')
  })

  it('失败收据不依赖 claim，error_kind 生成人话且 status 优先', () => {
    const receipt = receiptFromStage(
      stage({
        stage: 'land',
        status: 'FAILED',
        error: 'LAND_BRANCH_MISSING',
        result: { claim: '分支已经准备好' },
      }),
    )
    expect(receipt.title).toBe('交付 · 未通过（第 1 次尝试）')
    expect(receipt.tone).toBe('danger')
    expect(receipt.claim).toBe('分支已经准备好')
    expect(receipt.facts).toContainEqual({ label: '错误', value: 'LAND_BRANCH_MISSING' })
    expect(receipt.next).toBe('等待人工处理')
  })

  it('verify 失败且已安排 reverify 时保留失败证据并提示等待系统自动重验', () => {
    const receipt = receiptFromStage(
      stage({
        stage: 'verify',
        status: 'FAILED',
        error: 'CHECKS_FAILED',
        result: {
          claim: '运行仓库检查',
          checks: [
            { command: 'pnpm lint', exit_code: 0, passed: true },
            { command: 'pnpm test', exit_code: 1, passed: false },
          ],
        },
        evidence: {
          recovery: { selection: { action: 'reverify', budget: 'verification' } },
        },
      }),
    )
    expect(receipt.tone).toBe('danger')
    expect(receipt.facts).toContainEqual({ label: '检查', value: '1/2 通过 · 1 失败' })
    expect(receipt.facts).toContainEqual({ label: '错误', value: 'CHECKS_FAILED' })
    expect(receipt.next).toBe('等待系统自动重验')
  })

  it('旧 headline 只读回退为 claim；运行中不生成结论', () => {
    expect(claimFromResult({ headline: '旧版阶段结论' })).toBe('旧版阶段结论')
    expect(claimFromResult({ claim: '新版执行意图' })).toBe('新版执行意图')
    expect(claimFromResult({ claim: '新'.repeat(200) })).toBe(`${'新'.repeat(157)}…`)

    const running = receiptFromStage(
      stage({ stage: 'execute', status: 'RUNNING', ended_at: null, result: { claim: '不该出现' } }),
    )
    expect(running.claim).toBeNull()
    expect(running.facts).toEqual([])
    expect(running.next).toBeNull()
  })

  it('工作流证据行复用同一收据投影，status 优先于 VALID 有效性', () => {
    const valid = receiptFromEvidence({
      id: 'e-1',
      stage: 'verify',
      status: 'VALID',
      attempt: 2,
      input_commit: 'cccccccccccc',
      created_at: '2026-11-28T10:06:00Z',
      result: {
        claim: '验证收据投影与窄屏布局',
        checks: [
          {
            command: 'pnpm test',
            exit_code: 0,
            passed: true,
            output_digest: 'a'.repeat(64),
            output_excerpt: 'ok',
          },
        ],
      },
    })
    expect(valid.title).toBe('验证 · 已完成（第 2 次尝试）')
    expect(valid.claim).toBe('验证收据投影与窄屏布局')
    expect(valid.facts).toContainEqual({ label: '检查', value: '1/1 通过' })

    const rework = receiptFromEvidence({
      id: 'e-2',
      stage: 'review',
      status: 'VALID',
      result: { claim: '评审要求补充边界说明', status: 'rework' },
    })
    expect(rework.status).toBe('REWORK')
    expect(rework.tone).toBe('warning')
    expect(rework.next).toBe('回到开发')

    const invalid = receiptFromEvidence({
      id: 'e-3',
      stage: 'execute',
      status: 'INVALIDATED',
      result: { claim: '旧收据' },
    })
    expect(invalid.status).toBe('FAILED')
    expect(invalid.tone).toBe('danger')
  })

  it('0 本地检查但存在远端检查的 verify 与 adopt-commit execute 如实渲染收据来源 (#350)', () => {
    const adoptExecute = receiptFromStage(
      stage({
        stage: 'execute',
        result: { commit: '84a18b2', summary: '控制面校验并采纳已提交成品' },
        output_commit: '84a18b2',
        evidence: {
          adopted_commit: { source: 'ticket_resume', adopted_at: '2026-12-06T12:00:00Z' },
        },
      }),
    )
    expect(adoptExecute.facts).toContainEqual({ label: '来源', value: '采纳已有提交' })

    const remoteOnlyVerify = receiptFromStage(
      stage({
        stage: 'verify',
        result: { checks: [] },
        evidence: {
          project_verification: {
            status: 'executed',
            local: [],
            remote: ['ci/test'],
          },
        },
      }),
    )
    expect(remoteOnlyVerify.facts).toContainEqual({
      label: '检查',
      value: '0 条本地 · 待远端核验（1 条）',
    })
  })
})
