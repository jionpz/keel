import { describe, expect, it } from 'vitest'
import type { TimelineEntry } from './detailViewModel.js'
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
    stageHeadline: overrides.stageHeadline ?? null,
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

  it('阶段 headline 优先作为阶段卡摘要', () => {
    const groups = groupTimelineByStage([
      entry({
        id: 'exec-done',
        rawType: 'ManagedTicketStageCompleted',
        payload: { stage: 'execute', attempt: 1 },
        summary: '开发完成',
        stageHeadline: '实现阶段摘要契约，改动 4 个文件',
      }),
    ])
    expect(groups[0]?.headline).toBe('实现阶段摘要契约，改动 4 个文件')
    expect(groups[0]?.highlights).toEqual(['实现阶段摘要契约，改动 4 个文件'])
  })

  it('返工时 headline 与 open finding 数量同时保留', () => {
    const groups = groupTimelineByStage([
      entry({
        id: 'review-rework',
        rawType: 'ManagedTicketReworkRequested',
        payload: { stage: 'review' },
        summary: '评审打回',
        findings: ['文档和实现不一致', 'legacy 路径没有上限'],
        stageHeadline: '评审打回，2 条 open finding',
      }),
    ])
    expect(groups[0]?.headline).toBe('评审打回，2 条 open finding')
    expect(groups[0]?.highlights).toEqual(['评审打回，2 条 open finding', '2 条 open finding'])
  })
})
