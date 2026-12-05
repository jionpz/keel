import { describe, expect, it } from 'vitest'
import type { TimelineEntry } from './detailViewModel.js'
import type { StageReceipt } from './stageReceipt.js'
import { groupTimelineByStage } from './timelineGroups.js'

function entry(
  overrides: Partial<TimelineEntry> & Pick<TimelineEntry, 'id' | 'rawType'>,
): TimelineEntry {
  return {
    id: overrides.id,
    timeIso: overrides.timeIso ?? '2026-11-18T03:00:00+08:00',
    actorName: '控制平面',
    actorKind: 'system',
    tagLabel: '状态',
    summary: overrides.summary ?? '',
    isToolEvent: false,
    rawType: overrides.rawType,
    payload: overrides.payload ?? {},
    facts: overrides.facts ?? [],
    checks: overrides.checks ?? [],
    findings: overrides.findings ?? [],
    files: overrides.files ?? [],
    stageReceipt: overrides.stageReceipt ?? null,
  }
}

function receipt(overrides: Partial<StageReceipt>): StageReceipt {
  return {
    stage: 'execute',
    stageLabel: '开发',
    attempt: 1,
    status: 'SUCCEEDED',
    title: '开发 · 已完成（第 1 次尝试）',
    claim: null,
    facts: [],
    next: '进入验证',
    tone: 'success',
    ...overrides,
  }
}

describe('阶段分组', () => {
  const entries: TimelineEntry[] = [
    entry({
      id: 'bound',
      rawType: 'ManagedTicketBound',
      facts: [
        { label: '基线', value: '278d92e' },
        { label: '交付目标', value: '只交付分支' },
      ],
    }),
    entry({
      id: 'exec-1-start',
      rawType: 'ManagedTicketStageStarted',
      payload: { stage: 'execute', attempt: 1 },
    }),
    entry({
      id: 'exec-1-fail',
      rawType: 'ManagedTicketStageFailed',
      payload: { stage: 'execute', attempt: 1 },
      summary: '开发失败 · 执行超时',
    }),
    entry({
      id: 'exec-2-start',
      rawType: 'ManagedTicketStageStarted',
      payload: { stage: 'execute', attempt: 2 },
    }),
    entry({
      id: 'exec-2-done',
      rawType: 'ManagedTicketStageCompleted',
      payload: { stage: 'execute', attempt: 2 },
      summary: '开发完成 · 2/2 项检查通过',
      checks: [
        { command: 'pnpm test', passed: true, detail: null },
        { command: 'pnpm typecheck', passed: true, detail: null },
      ],
    }),
    entry({
      id: 'review-3-start',
      rawType: 'ManagedTicketStageStarted',
      payload: { stage: 'review', attempt: 3 },
    }),
    entry({
      id: 'review-3-rework',
      rawType: 'ManagedTicketReworkRequested',
      payload: { stage: 'review' },
      summary: '评审打回 · 2 项问题',
      findings: ['文档和实现不一致', 'legacy 路径没有上限'],
    }),
    entry({
      id: 'review-4-start',
      rawType: 'ManagedTicketStageStarted',
      payload: { stage: 'review', attempt: 4 },
    }),
    entry({
      id: 'review-4-done',
      rawType: 'ManagedTicketStageCompleted',
      payload: { stage: 'review', attempt: 4 },
      summary: '评审完成 · 1/1 项检查通过',
      checks: [{ command: 'review', passed: true, detail: null }],
    }),
    entry({
      id: 'land-start',
      rawType: 'ManagedTicketStageStarted',
      payload: { stage: 'land', attempt: 5 },
    }),
    entry({
      id: 'land-done',
      rawType: 'ManagedTicketCompleted',
      payload: { stage: 'land' },
      facts: [
        { label: '交付分支', value: 'ai/demo' },
        { label: '提交', value: '384bddb' },
      ],
    }),
  ]

  it('按执行环境、开发、评审、交付收敛阶段，并保留尝试编号', () => {
    const groups = groupTimelineByStage(entries).filter((group) => group.stage !== 'verify')
    expect(groups.map((group) => group.label)).toEqual(['执行环境', '开发', '评审', '交付'])
    expect(groups[0]?.highlights).toEqual(['基线 278d92e', '交付目标 只交付分支'])
    expect(groups[0]?.attemptSummary).toBe('1 条记录')
    expect(groups[1]?.attempts).toEqual([1, 2])
    expect(groups[1]?.attemptSummary).toBe('2 次尝试 · 1 次失败')
    expect(groups[1]?.tone).toBe('success')
    expect(groups[1]?.highlights).toEqual(['2/2 检查通过'])
    expect(groups[2]?.attemptSummary).toBe('2 次尝试 · 1 次打回')
    expect(groups[2]?.findingsCount).toBe(2)
    expect(groups[2]?.highlights).toEqual([])
    expect(groups[3]?.highlights).toEqual(['交付分支 ai/demo', '提交 384bddb'])
  })

  it('只有开始事件时按执行中处理，并给出最近一句事实', () => {
    const groups = groupTimelineByStage([
      entry({
        id: 'verify-start',
        rawType: 'ManagedTicketStageStarted',
        payload: { stage: 'verify', attempt: 1 },
        summary: '开始验证 · 第 1 次尝试',
      }),
    ])
    expect(groups[0]?.tone).toBe('running')
    expect(groups[0]?.statusLabel).toBe('执行中')
    expect(groups[0]?.attemptSummary).toBe('1 次尝试')
    expect(groups[0]?.highlights).toEqual(['开始验证 · 第 1 次尝试'])
  })

  it('阶段收据作为阶段卡主摘要，claim 与 facts 分开', () => {
    const groups = groupTimelineByStage([
      entry({
        id: 'exec-done',
        rawType: 'ManagedTicketStageCompleted',
        payload: { stage: 'execute', attempt: 1 },
        summary: '开发完成',
        stageReceipt: receipt({
          claim: '把阶段结论改为结构化收据',
          facts: [{ label: '提交', value: '84a18b2', mono: true }],
        }),
      }),
    ])
    expect(groups[0]?.receipt?.claim).toBe('把阶段结论改为结构化收据')
    expect(groups[0]?.receipt?.facts).toEqual([{ label: '提交', value: '84a18b2', mono: true }])
    expect(groups[0]?.receipt?.next).toBe('进入验证')
  })

  it('返工时 claim 与 open finding 事实同时保留', () => {
    const groups = groupTimelineByStage([
      entry({
        id: 'review-rework',
        rawType: 'ManagedTicketReworkRequested',
        payload: { stage: 'review' },
        summary: '评审打回',
        findings: ['文档和实现不一致', 'legacy 路径没有上限'],
        stageReceipt: receipt({
          stage: 'review',
          stageLabel: '评审',
          status: 'REWORK',
          tone: 'warning',
          claim: '评审要求补充边界说明',
          facts: [{ label: '评审', value: '2 条待处理意见' }],
          next: '回到开发',
        }),
      }),
    ])
    expect(groups[0]?.receipt?.claim).toBe('评审要求补充边界说明')
    expect(groups[0]?.receipt?.facts).toEqual([{ label: '评审', value: '2 条待处理意见' }])
    expect(groups[0]?.receipt?.next).toBe('回到开发')
  })
})
