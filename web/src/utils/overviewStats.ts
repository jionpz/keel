import type { StatsResponse } from '../types.js'

export type OverviewPeriod = 'yesterday' | 'today' | '7d' | '14d'

export type StatsDay = StatsResponse['days'][number]

export interface PeriodStats {
  readonly days: readonly StatsDay[]
  readonly runs: number
  readonly ok: number
  readonly failed: number
  readonly done: number
  readonly cost: number
  readonly costUnknown: boolean
  readonly hasPartialUnknownCost: boolean
}

export const OVERVIEW_PERIOD_OPTIONS: readonly { label: string; value: OverviewPeriod }[] = [
  { label: '昨天', value: 'yesterday' },
  { label: '今天', value: 'today' },
  { label: '近 7 天', value: '7d' },
  { label: '近 14 天', value: '14d' },
]

export function overviewPeriodLabel(period: OverviewPeriod): string {
  if (period === 'yesterday') return '昨日'
  if (period === 'today') return '今日'
  if (period === '7d') return '近 7 天'
  return '近 14 天'
}

export function sliceStatsForPeriod(
  days: readonly StatsDay[],
  period: OverviewPeriod,
): PeriodStats {
  const slice =
    period === 'today'
      ? days.slice(-1)
      : period === 'yesterday'
        ? days.slice(-2, -1)
        : period === '7d'
          ? days.slice(-7)
          : days
  const totals = slice.reduce(
    (acc, day) => ({
      runs: acc.runs + Number(day.runs || 0),
      ok: acc.ok + Number(day.runs_ok || 0),
      failed: acc.failed + Number(day.runs_failed || 0),
      done: acc.done + day.work_completed,
      cost: acc.cost + (Number(day.cost_usd || 0) || 0),
      hasUnknown: acc.hasUnknown || day.cost_unknown === true || day.has_unobservable_cost === true,
    }),
    { runs: 0, ok: 0, failed: 0, done: 0, cost: 0, hasUnknown: false },
  )
  return {
    days: slice,
    runs: totals.runs,
    ok: totals.ok,
    failed: totals.failed,
    done: totals.done,
    cost: totals.cost,
    costUnknown: totals.hasUnknown && totals.cost === 0,
    hasPartialUnknownCost: totals.hasUnknown && totals.cost > 0,
  }
}

export function periodCardTitle(
  metric: 'runs' | 'success' | 'done' | 'cost',
  period: OverviewPeriod,
): string {
  const label = overviewPeriodLabel(period)
  if (metric === 'runs') return `${label}执行次数`
  if (metric === 'success') return `${label}成功 / 失败`
  if (metric === 'done') return `${label}完成任务`
  return `${label} AI 花费`
}

export function periodTrendTitle(period: OverviewPeriod): string {
  return `${overviewPeriodLabel(period)}任务完成趋势`
}
