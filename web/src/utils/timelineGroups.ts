import type { TimelineEntry } from './detailViewModel.js'
import type { StageReceipt } from './stageReceipt.js'

const STAGE_TITLES: Readonly<Record<string, string>> = {
  environment: '执行环境',
  plan: '计划',
  execute: '开发',
  verify: '验证',
  review: '评审',
  land: '交付',
  archive: '归档',
  other: '其他事件',
}

const STAGE_ORDERS: Readonly<Record<string, number>> = {
  environment: 0,
  plan: 1,
  execute: 2,
  verify: 3,
  review: 4,
  land: 5,
  archive: 6,
  other: 99,
}

const TERMINAL_TYPES = new Set([
  'ManagedTicketStageCompleted',
  'ManagedTicketStageFailed',
  'ManagedTicketReworkRequested',
  'ManagedTicketCompleted',
])

export type TimelineStageTone = 'success' | 'failed' | 'rework' | 'running' | 'info'

export interface TimelineStageGroup {
  readonly id: string
  readonly stage: string
  readonly label: string
  readonly order: number
  readonly entries: readonly TimelineEntry[]
  readonly firstIso: string
  readonly lastIso: string
  readonly attempts: readonly number[]
  readonly attemptSummary: string
  readonly findingsCount: number
  readonly tone: TimelineStageTone
  readonly statusLabel: string
  readonly receipt: StageReceipt | null
  readonly highlights: readonly string[]
}

function numeric(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) {
    return Number(value)
  }
  return null
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function stageOf(entry: TimelineEntry): string {
  if (entry.rawType === 'ManagedTicketBound') return 'environment'
  const stage = text(entry.payload?.stage)
  if (stage) return stage
  if (entry.rawType === 'ManagedTicketCompleted') return 'land'
  return 'other'
}

function terminalOf(entries: readonly TimelineEntry[]): TimelineEntry | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (entry && TERMINAL_TYPES.has(entry.rawType)) return entry
  }
  return null
}

function stageTone(
  last: TimelineEntry | null,
  entries: readonly TimelineEntry[],
  stepStatus?: string,
): TimelineStageTone {
  if (!last) {
    if (stepStatus === 'cancelled' || stepStatus === 'paused') return 'info'
    if (stepStatus === 'done') return 'success'
    if (stepStatus === 'failed') return 'failed'
    if (stepStatus === 'active' || stepStatus === 'waiting') {
      return entries.some((entry) => entry.rawType === 'ManagedTicketStageStarted')
        ? 'running'
        : 'info'
    }
    return entries.some((entry) => entry.rawType === 'ManagedTicketStageStarted')
      ? 'running'
      : 'info'
  }
  if (last.rawType === 'ManagedTicketStageFailed') return 'failed'
  if (last.rawType === 'ManagedTicketReworkRequested') return 'rework'
  if (last.rawType === 'ManagedTicketStageCompleted' || last.rawType === 'ManagedTicketCompleted') {
    return 'success'
  }
  return 'info'
}

function toneLabel(tone: TimelineStageTone, stage: string): string {
  if (stage === 'environment') return '已就绪'
  if (tone === 'success') return '最终通过'
  if (tone === 'failed') return '最终失败'
  if (tone === 'rework') return '待返工'
  if (tone === 'running') return '执行中'
  return '记录'
}

function highlightsFor(stage: string, last: TimelineEntry | null, findingsCount: number): string[] {
  if (stage === 'environment') {
    return (last?.facts ?? [])
      .filter((fact) => fact.label === '基线' || fact.label === '交付目标')
      .map((fact) => `${fact.label} ${fact.value}`)
  }
  if (!last) return []
  if (stage === 'review' && last.rawType === 'ManagedTicketStageCompleted') {
    return []
  }
  const checks = last.checks ?? []
  if (checks.length > 0) {
    const passed = checks.filter((check) => check.passed).length
    return [`${passed}/${checks.length} 检查通过`]
  }
  if (last.rawType === 'ManagedTicketCompleted') {
    return (last.facts ?? [])
      .filter((fact) => fact.label === '交付分支' || fact.label === '提交')
      .map((fact) => `${fact.label} ${fact.value}`)
  }
  if (last.rawType === 'ManagedTicketReworkRequested' && findingsCount > 0) {
    return [`${findingsCount} 条评审意见`]
  }
  return last.summary ? [last.summary] : []
}

function attemptSummary(
  attempts: readonly number[],
  failedAttempts: readonly number[],
  reworkAttempts: readonly number[],
  entryCount: number,
): string {
  if (attempts.length === 0) return `${entryCount} 条记录`
  const parts = [`${attempts.length} 次尝试`]
  if (failedAttempts.length > 0) parts.push(`${failedAttempts.length} 次失败`)
  if (reworkAttempts.length > 0) parts.push(`${reworkAttempts.length} 次打回`)
  return parts.join(' · ')
}

export function groupTimelineByStage(
  entries: readonly TimelineEntry[],
  steps?: readonly { readonly key: string; readonly status: string }[],
): TimelineStageGroup[] {
  const stepStatusByStage = new Map<string, string>()
  if (steps) {
    for (const step of steps) stepStatusByStage.set(step.key, step.status)
  }
  const byStage = new Map<string, TimelineEntry[]>()
  for (const entry of entries) {
    const stage = stageOf(entry)
    const list = byStage.get(stage)
    if (list) list.push(entry)
    else byStage.set(stage, [entry])
  }

  return [...byStage.entries()]
    .map(([stage, stageEntries]) => {
      let activeAttempt: number | null = null
      const attempts = new Set<number>()
      const failedAttempts = new Set<number>()
      const reworkAttempts = new Set<number>()

      for (const entry of stageEntries) {
        const explicit = numeric(entry.payload?.attempt)
        if (explicit !== null) activeAttempt = explicit
        const attempt = explicit ?? activeAttempt
        if (entry.rawType === 'ManagedTicketStageStarted' && attempt !== null) {
          attempts.add(attempt)
        }
        if (entry.rawType === 'ManagedTicketStageFailed' && attempt !== null) {
          attempts.add(attempt)
          failedAttempts.add(attempt)
        }
        if (entry.rawType === 'ManagedTicketStageCompleted' && attempt !== null) {
          attempts.add(attempt)
        }
        if (entry.rawType === 'ManagedTicketReworkRequested' && attempt !== null) {
          attempts.add(attempt)
          reworkAttempts.add(attempt)
        }
        if (entry.rawType === 'ManagedTicketCompleted' && attempt !== null) {
          attempts.add(attempt)
        }
      }

      const sortedAttempts = [...attempts].sort((a, b) => a - b)
      const latestAttemptNum = sortedAttempts.at(-1) ?? null
      let entriesForTone = stageEntries
      if (latestAttemptNum !== null) {
        let curAttempt: number | null = null
        const latestSlice: TimelineEntry[] = []
        for (const entry of stageEntries) {
          const explicit = numeric(entry.payload?.attempt)
          if (explicit !== null) curAttempt = explicit
          const attempt = explicit ?? curAttempt
          if (attempt === latestAttemptNum) latestSlice.push(entry)
        }
        if (latestSlice.length > 0) entriesForTone = latestSlice
      }

      const last = terminalOf(entriesForTone)
      const latest = stageEntries[stageEntries.length - 1] ?? null
      const tone = stageTone(last, entriesForTone, stepStatusByStage.get(stage))
      const findingsCount = stageEntries.reduce(
        (count, entry) => count + (entry.findings?.length ?? 0),
        0,
      )
      let receipt: StageReceipt | null = null
      for (const entry of stageEntries) {
        if (entry.stageReceipt) receipt = entry.stageReceipt
      }
      return {
        id: `stage-${stage}`,
        stage,
        label: STAGE_TITLES[stage] ?? stage,
        order: STAGE_ORDERS[stage] ?? 50,
        entries: stageEntries,
        firstIso: stageEntries[0]?.timeIso ?? '',
        lastIso: stageEntries[stageEntries.length - 1]?.timeIso ?? '',
        attempts: sortedAttempts,
        attemptSummary: attemptSummary(
          sortedAttempts,
          [...failedAttempts],
          [...reworkAttempts],
          stageEntries.length,
        ),
        findingsCount,
        tone,
        statusLabel: toneLabel(tone, stage),
        receipt,
        highlights: highlightsFor(stage, last ?? latest, findingsCount),
      }
    })
    .sort((a, b) => a.order - b.order || a.firstIso.localeCompare(b.firstIso))
}
