import {
  BranchesOutlined,
  CheckCircleFilled,
  CloseCircleFilled,
  HeartOutlined,
  QuestionCircleOutlined,
  ReloadOutlined,
  WarningOutlined,
} from '@ant-design/icons'
import { Alert, Button, Card, Col, Empty, Row, Segmented, Space, Table, Tag, Tooltip } from 'antd'
import { useMemo, useState } from 'react'
import type {
  ConsoleMeta,
  DoctorReportResponse,
  ProjectGroup,
  StatsAutonomySummary,
  StatsFunnel,
  StatsResponse,
  WorkItem,
} from '../types.js'
import { fmtCost, fmtDurationMs, fmtListTime } from '../utils/format.js'
import {
  OVERVIEW_PERIOD_OPTIONS,
  type OverviewPeriod,
  overviewPeriodLabel,
  periodCardTitle,
  periodTrendTitle,
  sliceStatsForPeriod,
} from '../utils/overviewStats.js'
import {
  antdTagColor,
  humanizeStatusPrefix,
  statusToneOf,
  workerComponentLabel,
  workerHealthStatusLabel,
} from '../utils/statusText.js'
import { fmtCompactRelative } from '../utils/statusTransitions.js'
import type { TriageLane } from '../utils/triage.js'
import {
  isTerminalWorkItem,
  isWorkItemCompleted,
  recordIsRedline,
  recordNeedsHuman,
  statusDisplayLabel,
} from '../utils/workItems.js'
import { HarnessStatusPanel } from './HarnessStatusPanel.js'

interface OverviewViewProps {
  readonly stats: StatsResponse | null
  readonly statsError: boolean
  readonly items: readonly WorkItem[]
  readonly projects: readonly ProjectGroup[]
  readonly meta: ConsoleMeta | null
  readonly doctor?: DoctorReportResponse | null
  readonly doctorLoading?: boolean
  readonly period?: OverviewPeriod
  readonly onChangePeriod?: (period: OverviewPeriod) => void
  readonly onRetryStats?: () => void
  readonly onOpenTriageLane?: (lane: TriageLane) => void
  readonly onRefreshDoctor?: () => unknown
  readonly onSelectItem: (item: WorkItem) => void
  readonly onSelectProject: (repo: string) => void
}

function computeClientFallbackFunnel(items: readonly WorkItem[]): StatsFunnel {
  let queued = 0
  let running = 0
  let waitingHuman = 0
  let prChecking = 0
  let completed = 0
  let failed = 0
  for (const it of items) {
    if (it.item_type !== 'ticket') continue
    if (recordNeedsHuman(it)) {
      waitingHuman += 1
    } else if (isWorkItemCompleted(it)) {
      completed += 1
    } else if (
      it.status === 'FAILED' ||
      it.status === 'PR_CHECKS_FAILED' ||
      it.status === 'CANCELLED' ||
      it.status === 'PAUSED'
    ) {
      failed += 1
    } else if (
      it.status === 'PR_OPENED' ||
      it.status === 'CHECKING' ||
      it.status === 'MERGING' ||
      (it.status === 'PR_READY' && it.completion_target === 'merged')
    ) {
      prChecking += 1
    } else if (
      it.status === 'RUNNING' ||
      it.status === 'WAITING_GATEWAY' ||
      (it.status === 'WAITING_HUMAN' &&
        (it.decision_status === 'PROCESSING' || it.decision_status === 'OPEN'))
    ) {
      running += 1
    } else {
      queued += 1
    }
  }
  return {
    queued,
    running,
    waiting_human: waitingHuman,
    pr_checking: prChecking,
    completed,
    failed,
  }
}

function fmtPct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`
}

function fmtStatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  return fmtDurationMs(ms) ?? '—'
}

function AutonomyReadinessPanel({ autonomy }: { readonly autonomy: StatsAutonomySummary }) {
  const { tasks, workflows, interventions, cost_and_latency: cost } = autonomy
  const windowDays = Math.round(autonomy.window.duration_days)
  const unattendedRateText = tasks.unattended_rate === null ? '—' : fmtPct(tasks.unattended_rate)
  const per100Text =
    interventions.human_interventions_per_100 === null
      ? '—'
      : interventions.human_interventions_per_100.toFixed(1)
  const costText = cost.total_cost_usd === null ? '未知' : `$${cost.total_cost_usd.toFixed(2)}`

  return (
    <section className="keel-autonomy-panel" data-testid="autonomy-readiness-panel">
      <div className="keel-autonomy-head">
        <Space size={8} wrap>
          <span className="keel-autonomy-title">自治运行摘要</span>
          <Tag
            color={tasks.failed > 0 ? 'warning' : tasks.matured > 0 ? 'success' : 'default'}
            className="keel-compact-tag"
          >
            {tasks.matured === 0 ? '暂无样本' : `${tasks.done}/${tasks.matured} 已交付`}
          </Tag>
        </Space>
        <span className="mono tabular keel-autonomy-sample">
          近 {windowDays} 天 · 共 {tasks.total} 任务（进行中 {tasks.in_progress}）
        </span>
      </div>

      <div className="keel-autonomy-kpi-grid">
        <div className="keel-autonomy-kpi-cell">
          <span className="keel-kpi-title">无人介入完成率</span>
          <strong className="keel-kpi-value tabular">{unattendedRateText}</strong>
          <span className="keel-autonomy-sub tabular">
            {tasks.unattended_done}/{tasks.matured} · 失败 {tasks.failed} · 待你处理{' '}
            {tasks.waiting_human}
          </span>
        </div>

        <div className="keel-autonomy-kpi-cell">
          <span className="keel-kpi-title">每百任务人工介入</span>
          <strong className="keel-kpi-value tabular">{per100Text}</strong>
          <span className="keel-autonomy-sub tabular">
            人工决议 {interventions.total_human_decisions} 次 · 涉及{' '}
            {interventions.tasks_with_human_intervention} 单
          </span>
        </div>

        <div className="keel-autonomy-kpi-cell">
          <span className="keel-kpi-title">多任务工作流</span>
          <strong className="keel-kpi-value tabular">
            {workflows.done}/{workflows.total}
          </strong>
          <span className="keel-autonomy-sub tabular">
            失败 {workflows.failed} · 待你处理 {workflows.waiting_human} · 进行中{' '}
            {workflows.in_progress}
          </span>
        </div>

        <div className="keel-autonomy-kpi-cell">
          <span className="keel-kpi-title">已观测成本与中位耗时</span>
          <strong className="keel-kpi-value tabular">{costText}</strong>
          <span className="keel-autonomy-sub tabular">
            中位耗时 {fmtStatDuration(cost.median_duration_ms)} · 观测 {cost.tasks_with_cost}
            {cost.tasks_missing_cost > 0 ? ` / 缺失 ${cost.tasks_missing_cost}` : ''}
          </span>
        </div>
      </div>
    </section>
  )
}

export function OverviewView({
  stats,
  statsError,
  items,
  projects,
  meta,
  doctor = null,
  doctorLoading = false,
  period: controlledPeriod,
  onChangePeriod,
  onRetryStats,
  onOpenTriageLane,
  onRefreshDoctor,
  onSelectItem,
  onSelectProject,
}: OverviewViewProps) {
  const [localPeriod, setLocalPeriod] = useState<OverviewPeriod>('14d')
  const period = controlledPeriod ?? localPeriod
  const setPeriod = (next: OverviewPeriod) => {
    if (onChangePeriod) onChangePeriod(next)
    else setLocalPeriod(next)
  }

  const activeItems = useMemo(() => {
    const list = items.filter((it) => !isTerminalWorkItem(it))
    return [...list].sort((a, b) => {
      const ra = recordIsRedline(a) ? 0 : recordNeedsHuman(a) ? 1 : 2
      const rb = recordIsRedline(b) ? 0 : recordNeedsHuman(b) ? 1 : 2
      if (ra !== rb) return ra - rb
      const aMs = a.updated_at ? Date.parse(a.updated_at) : 0
      const bMs = b.updated_at ? Date.parse(b.updated_at) : 0
      return (Number.isFinite(bMs) ? bMs : 0) - (Number.isFinite(aMs) ? aMs : 0)
    })
  }, [items])

  const funnel = useMemo<StatsFunnel>(() => {
    if (stats?.funnel) {
      const sum =
        stats.funnel.queued +
        stats.funnel.running +
        stats.funnel.waiting_human +
        stats.funnel.pr_checking +
        stats.funnel.completed +
        stats.funnel.failed
      if (sum > 0 || items.length === 0) return stats.funnel
    }
    return computeClientFallbackFunnel(items)
  }, [stats?.funnel, items])

  const funnelRawTotal =
    funnel.queued +
    funnel.running +
    funnel.waiting_human +
    funnel.pr_checking +
    funnel.completed +
    funnel.failed
  const funnelTotal = Math.max(1, funnelRawTotal)

  const serviceHealth = stats?.service_health ?? []
  const runtimeIdentity = stats?.runtime
  const periodStats = useMemo(() => sliceStatsForPeriod(stats?.days ?? [], period), [stats, period])
  const maxCompleted = useMemo(
    () => Math.max(1, ...periodStats.days.map((d) => d.work_completed)),
    [periodStats.days],
  )

  return (
    <main className="keel-page-scroll keel-view-enter" aria-label="总览">
      <div className="keel-page-container">
        <div className="keel-page-head">
          <div>
            <Space size={8} wrap>
              <h1 className="keel-page-title">总览</h1>
              {runtimeIdentity && (
                <Tooltip
                  title={
                    runtimeIdentity.runtime_digest
                      ? `版本 v${runtimeIdentity.version} · 摘要 ${runtimeIdentity.runtime_digest.slice(0, 12)}`
                      : `版本 v${runtimeIdentity.version}`
                  }
                >
                  <Tag
                    color={
                      runtimeIdentity.manifest_status === 'verified'
                        ? 'green'
                        : runtimeIdentity.manifest_status === 'tampered'
                          ? 'error'
                          : 'warning'
                    }
                    className="keel-compact-tag mono"
                    data-testid="overview-runtime-identity"
                  >
                    v{runtimeIdentity.version}
                    {runtimeIdentity.manifest_status === 'tampered'
                      ? ' · 清单异常'
                      : runtimeIdentity.manifest_status === 'dev_source'
                        ? ' · 源码运行'
                        : runtimeIdentity.manifest_status === 'missing'
                          ? ' · 缺少清单'
                          : ''}
                  </Tag>
                </Tooltip>
              )}
            </Space>
            <div className="keel-page-sub">
              全项目任务实时进展与{overviewPeriodLabel(period)}执行统计
            </div>
          </div>
          <Tooltip title="筛选下方执行次数、完成任务、AI 花费与每日趋势的统计周期">
            <Segmented
              size="small"
              value={period}
              onChange={(v) => setPeriod(v as OverviewPeriod)}
              options={[...OVERVIEW_PERIOD_OPTIONS]}
            />
          </Tooltip>
        </div>

        {statsError && (
          <Alert
            type="warning"
            showIcon
            icon={<WarningOutlined />}
            title="历史统计加载失败，以下进行中任务与项目列表仍为实时数据。"
            action={
              onRetryStats ? (
                <Button size="small" icon={<ReloadOutlined />} onClick={onRetryStats}>
                  重试
                </Button>
              ) : undefined
            }
          />
        )}

        {/* 统一全舰遥测总表：流水线漏斗 + 四联核心指标带 */}
        <section className="keel-funnel-panel" data-testid="overview-pipeline-funnel">
          <div className="keel-funnel-panel-head">
            <span>任务进度总览</span>
            <span className="mono tabular" style={{ fontSize: 12, color: 'var(--keel-ink-3)' }}>
              共 {funnelRawTotal} 项
            </span>
          </div>
          <div className="keel-funnel-body">
            <div className="keel-funnel-bar" aria-hidden="true">
              {[
                { key: 'queued', count: funnel.queued, cls: 'neutral' },
                { key: 'running', count: funnel.running, cls: 'running' },
                { key: 'waiting', count: funnel.waiting_human, cls: 'waiting' },
                { key: 'pr', count: funnel.pr_checking, cls: 'pr' },
                { key: 'done', count: funnel.completed, cls: 'done' },
                { key: 'failed', count: funnel.failed, cls: 'failed' },
              ]
                .filter((seg) => seg.count > 0)
                .map((seg) => (
                  <span
                    key={seg.key}
                    className={`keel-funnel-seg ${seg.cls}`}
                    style={{ flexGrow: seg.count, width: `${(seg.count / funnelTotal) * 100}%` }}
                  />
                ))}
            </div>
            <div className="keel-funnel-grid">
              {(
                [
                  { label: '排队等待', count: funnel.queued, tone: 'neutral', triageLane: null },
                  { label: '进行中', count: funnel.running, tone: 'running', triageLane: null },
                  {
                    label: '待你处理',
                    count: funnel.waiting_human,
                    tone: 'waiting',
                    // 计入红线待批与普通待确认：若只剩红线则直达红线泳道，混合则进「全部待处理」，避免跳到空泳道
                    triageLane: (() => {
                      const waitingItems = items.filter(recordNeedsHuman)
                      if (waitingItems.length === 0) return 'all' as TriageLane
                      const hasRedline = waitingItems.some((it) => it.is_redline === true)
                      const hasNonRedline = waitingItems.some((it) => it.is_redline !== true)
                      if (hasRedline && !hasNonRedline) return 'redline' as TriageLane
                      if (!hasRedline && hasNonRedline) return 'human' as TriageLane
                      return 'all' as TriageLane
                    })(),
                  },
                  { label: 'PR 检查中', count: funnel.pr_checking, tone: 'pr', triageLane: null },
                  { label: '已完成', count: funnel.completed, tone: 'done', triageLane: null },
                  {
                    label: '暂停 / 失败',
                    count: funnel.failed,
                    tone: 'failed',
                    // 计入失败/CI 失败与异常/人工暂停：仅当全都在 failed 泳道时直达 failed，否则进「全部待处理」
                    triageLane: (() => {
                      const hasPaused = items.some((it) => it.status === 'PAUSED')
                      const hasFailed = items.some(
                        (it) =>
                          it.status === 'FAILED' ||
                          it.status === 'PR_CHECKS_FAILED' ||
                          it.status === 'PR_CONFLICT',
                      )
                      return hasFailed && !hasPaused
                        ? ('failed' as TriageLane)
                        : ('all' as TriageLane)
                    })(),
                  },
                ] as const
              ).map((cell) => {
                const interactive = Boolean(cell.triageLane && cell.count > 0 && onOpenTriageLane)
                const content = (
                  <>
                    <span className="keel-funnel-label">
                      <span className={`keel-funnel-dot ${cell.tone}`} aria-hidden="true" />
                      <span>{cell.label}</span>
                    </span>
                    <strong className="keel-funnel-val tabular">{cell.count}</strong>
                  </>
                )
                if (interactive && cell.triageLane && onOpenTriageLane) {
                  const targetLane = cell.triageLane
                  return (
                    <button
                      key={cell.label}
                      type="button"
                      className={`keel-funnel-cell ${cell.tone} has-value`}
                      style={{
                        cursor: 'pointer',
                        background: 'transparent',
                        border: 0,
                        textAlign: 'left',
                      }}
                      title={`点击前往拍板中心查看「${cell.label}」`}
                      onClick={() => onOpenTriageLane(targetLane)}
                    >
                      {content}
                    </button>
                  )
                }
                return (
                  <div
                    key={cell.label}
                    className={`keel-funnel-cell ${cell.tone}${cell.count > 0 ? ' has-value' : ''}`}
                  >
                    {content}
                  </div>
                )
              })}
            </div>
          </div>

          <div className="keel-kpi-strip">
            <div className="keel-kpi-cell">
              <span className="keel-kpi-title">
                <span>{periodCardTitle('runs', period)}</span>
                <Tooltip title="所选周期内各阶段（开发、验证、评审、交付）的累计执行次数。">
                  <QuestionCircleOutlined style={{ color: 'var(--keel-ink-3)' }} />
                </Tooltip>
              </span>
              <span
                key={`${period}-runs-${String(periodStats.runs)}`}
                className="keel-kpi-value keel-num-tick tabular"
              >
                {periodStats.runs}
              </span>
            </div>
            <div className="keel-kpi-cell">
              <span className="keel-kpi-title">
                <span>{periodCardTitle('success', period)}</span>
                <Tooltip title="所选周期内各阶段执行成功次数与失败次数对比。">
                  <QuestionCircleOutlined style={{ color: 'var(--keel-ink-3)' }} />
                </Tooltip>
              </span>
              <span
                key={`${period}-succ-${periodStats.ok}-${periodStats.failed}`}
                className="keel-kpi-value keel-num-tick tabular"
              >
                {periodStats.ok} / {periodStats.failed}
              </span>
            </div>
            <div className="keel-kpi-cell">
              <span className="keel-kpi-title">
                <span>{periodCardTitle('done', period)}</span>
                <Tooltip title="所选周期内首次完成交付的原始任务数（拆分出的子任务不重复计单）。">
                  <QuestionCircleOutlined style={{ color: 'var(--keel-ink-3)' }} />
                </Tooltip>
              </span>
              <span
                key={`${period}-done-${String(periodStats.done)}`}
                className="keel-kpi-value keel-num-tick tabular"
              >
                {periodStats.done}
              </span>
            </div>
            <div className="keel-kpi-cell">
              <span className="keel-kpi-title">
                <span>{periodCardTitle('cost', period)}</span>
                <Tooltip
                  title={
                    periodStats.hasPartialUnknownCost
                      ? '部分执行轮次使用订阅席位或未回报美元费用，当前金额仅为已统计部分。'
                      : '所选周期内已回报的模型 API 累计花费（美元）。'
                  }
                >
                  <QuestionCircleOutlined style={{ color: 'var(--keel-ink-3)' }} />
                </Tooltip>
              </span>
              <span
                key={`${period}-cost-${String(periodStats.cost)}`}
                className="keel-kpi-value keel-num-tick tabular"
              >
                {periodStats.costUnknown
                  ? '成本未知'
                  : periodStats.hasPartialUnknownCost
                    ? `${fmtCost(periodStats.cost)}+`
                    : fmtCost(periodStats.cost)}
              </span>
            </div>
          </div>
        </section>

        {stats?.autonomy && <AutonomyReadinessPanel autonomy={stats.autonomy} />}

        {serviceHealth.length > 0 && (
          <Card
            size="small"
            title={
              <span>
                <HeartOutlined style={{ marginRight: 6, color: 'var(--keel-emerald)' }} />
                后台服务状态（{serviceHealth.length}）
              </span>
            }
            data-testid="overview-worker-health"
          >
            <div className="keel-worker-grid">
              {serviceHealth.map((w) => {
                const bad = w.status === 'DEGRADED' || w.status === 'STOPPED' || w.stale
                const healthy = !bad && (w.status === 'OK' || w.status === 'RUNNING')
                const seen = fmtCompactRelative(w.last_seen_at)
                const compLabel = workerComponentLabel(w.name)
                return (
                  <div
                    key={w.name}
                    className={`keel-worker-card${bad ? ' bad' : ''}`}
                    title={w.pid ? `${w.name} · PID ${w.pid}` : w.name}
                  >
                    <div className="keel-worker-head">
                      <span style={{ fontWeight: 600, fontSize: 12 }}>{compLabel}</span>
                      <Tag
                        color={bad ? 'error' : healthy ? 'success' : 'default'}
                        className="keel-compact-tag"
                      >
                        {bad ? (
                          <CloseCircleFilled style={{ marginRight: 3 }} />
                        ) : (
                          <CheckCircleFilled style={{ marginRight: 3 }} />
                        )}
                        {workerHealthStatusLabel(w.status, w.stale)}
                      </Tag>
                    </div>
                    <div className="keel-worker-sub">
                      {seen ? <span>最近心跳 {seen}</span> : <span>暂无心跳记录</span>}
                      {bad && w.pid ? <span className="mono">PID {w.pid}</span> : null}
                    </div>
                    {w.last_error ? (
                      <div style={{ fontSize: 11, color: 'var(--keel-red-ink)' }}>
                        {humanizeStatusPrefix(w.last_error)}
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          </Card>
        )}

        {doctor !== null && Array.isArray(doctor.harnesses) && (
          <HarnessStatusPanel
            doctor={doctor}
            loading={doctorLoading}
            {...(onRefreshDoctor === undefined ? {} : { onRefresh: onRefreshDoctor })}
          />
        )}

        {periodStats.days.length > 1 && (
          <Card
            size="small"
            title={periodTrendTitle(period)}
            extra={<span>共完成 {periodStats.done} 单</span>}
          >
            <p className="keel-trend-caption">
              每个原始任务只计一单，拆分的子任务不单算。
              {periodStats.days[0]?.time_zone
                ? `按首次交付日统计（${periodStats.days[0].time_zone}）。`
                : '按首次交付日统计。'}
            </p>
            <div className="keel-trend-wrap">
              <div className="keel-trend-guides" aria-hidden="true">
                <div className="keel-trend-guide-line" />
                <div className="keel-trend-guide-line" />
                <div className="keel-trend-guide-line" />
              </div>
              <div
                className="keel-trend-grid"
                style={{
                  gridTemplateColumns: `repeat(${periodStats.days.length}, minmax(0, 1fr))`,
                }}
              >
                {periodStats.days.map((d, idx) => {
                  const done = d.work_completed
                  const label = `${d.date}：完成 ${done} 单`
                  const showDenseLabel = periodStats.days.length <= 7 || idx % 2 === 0
                  return (
                    <Tooltip key={d.date} title={label}>
                      <div className="keel-trend-col" role="img" aria-label={label}>
                        <div className="keel-trend-track">
                          <div
                            className="keel-trend-bar"
                            style={{ height: `${(done / maxCompleted) * 100}%` }}
                          >
                            <span className="tabular keel-trend-count">{done}</span>
                          </div>
                        </div>
                        <span
                          className={`keel-trend-date tabular${showDenseLabel ? '' : ' keel-trend-date-alt'}`}
                        >
                          {d.date.slice(5)}
                        </span>
                      </div>
                    </Tooltip>
                  )
                })}
              </div>
              {periodStats.done === 0 && (
                <div className="keel-trend-empty-overlay">
                  <span className="keel-trend-empty-pill">
                    {overviewPeriodLabel(period)}没有完成的任务
                  </span>
                </div>
              )}
            </div>
          </Card>
        )}

        <Row gutter={[12, 12]}>
          <Col xs={24} lg={14}>
            <Card
              size="small"
              title={`活跃任务（${activeItems.length}）`}
              styles={{ body: { padding: activeItems.length > 0 ? 0 : '16px 12px' } }}
            >
              {activeItems.length === 0 ? (
                <Empty
                  description="当前没有进行中的任务"
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  styles={{ image: { height: 32, marginBottom: 6 } }}
                />
              ) : (
                <Table
                  size="small"
                  pagination={{
                    pageSize: 15,
                    hideOnSinglePage: true,
                    showSizeChanger: false,
                  }}
                  tableLayout="fixed"
                  rowKey="id"
                  dataSource={activeItems}
                  onRow={(record) => ({
                    className: 'keel-table-row-link',
                    tabIndex: 0,
                    onClick: () => onSelectItem(record),
                    onKeyDown: (e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        onSelectItem(record)
                      }
                    },
                  })}
                  columns={[
                    {
                      title: '任务',
                      key: 'title',
                      ellipsis: true,
                      render: (_v, r) => (
                        <span
                          title={`${r.shortRef} ${r.title}`}
                          style={{
                            display: 'block',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          <strong className="mono" style={{ marginRight: 6 }}>
                            {r.shortRef}
                          </strong>
                          {r.title}
                        </span>
                      ),
                    },
                    {
                      title: 'PR / 风险',
                      key: 'pr',
                      width: 100,
                      render: (_v, r) => (
                        <span className="keel-inline-badges">
                          {recordIsRedline(r) && (
                            <Tag color="error" className="keel-compact-tag">
                              红线
                            </Tag>
                          )}
                          {r.pr_number != null && (
                            <span className="keel-mono-chip">
                              <BranchesOutlined />
                              <span>#{r.pr_number}</span>
                            </span>
                          )}
                          {!recordIsRedline(r) && r.pr_number == null && (
                            <span style={{ color: 'var(--keel-ink-3)' }}>—</span>
                          )}
                        </span>
                      ),
                    },
                    {
                      title: '状态',
                      key: 'status',
                      width: 96,
                      render: (_v, r) => {
                        const tone = statusToneOf(r.status, {
                          needsHuman: recordNeedsHuman(r),
                          decisionStatus: r.decision_status ?? null,
                          controlMode: r.control_mode ?? null,
                          completionTarget: r.completion_target ?? null,
                        })
                        return (
                          <Tag color={antdTagColor(tone)} className="keel-compact-tag">
                            {statusDisplayLabel(r, meta)}
                          </Tag>
                        )
                      },
                    },
                    {
                      title: '更新',
                      dataIndex: 'updated_at',
                      width: 90,
                      render: (val: string | null) => (
                        <span
                          className="tabular"
                          style={{ color: 'var(--keel-ink-3)', fontSize: 11.5 }}
                        >
                          {fmtListTime(val)}
                        </span>
                      ),
                    },
                  ]}
                />
              )}
            </Card>
          </Col>

          <Col xs={24} lg={10}>
            <Card
              size="small"
              title={`项目（${projects.length}）`}
              styles={{ body: { padding: projects.length > 0 ? 0 : '16px 12px' } }}
            >
              {projects.length === 0 ? (
                <Empty
                  description="暂无已接入项目"
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  styles={{ image: { height: 32, marginBottom: 6 } }}
                />
              ) : (
                <Table<ProjectGroup>
                  size="small"
                  pagination={false}
                  rowKey="repo"
                  dataSource={[...projects]}
                  onRow={(record) => ({
                    className: 'keel-table-row-link',
                    tabIndex: 0,
                    onClick: () => onSelectProject(record.repo),
                    onKeyDown: (e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        onSelectProject(record.repo)
                      }
                    },
                  })}
                  columns={[
                    {
                      title: '项目',
                      key: 'name',
                      render: (_v, p) => (
                        <strong style={{ color: 'var(--keel-ink)' }}>{p.shortName}</strong>
                      ),
                    },
                    {
                      title: '进行中',
                      key: 'stage',
                      width: 68,
                      align: 'right',
                      render: (_v, p) => (
                        <span className="tabular" style={{ color: 'var(--keel-emerald-ink)' }}>
                          {p.counts.stage}
                        </span>
                      ),
                    },
                    {
                      title: '待你处理',
                      key: 'needs',
                      width: 82,
                      align: 'right',
                      render: (_v, p) =>
                        p.needsYou > 0 ? (
                          <Tag color="warning" className="keel-compact-tag tabular">
                            {p.needsYou}
                          </Tag>
                        ) : (
                          <span className="tabular" style={{ color: 'var(--keel-ink-3)' }}>
                            0
                          </span>
                        ),
                    },
                    {
                      title: '完成/总计',
                      key: 'total',
                      width: 84,
                      align: 'right',
                      render: (_v, p) => (
                        <span className="tabular" style={{ color: 'var(--keel-ink-2)' }}>
                          {p.counts.done}/{p.counts.all}
                        </span>
                      ),
                    },
                  ]}
                />
              )}
            </Card>
          </Col>
        </Row>
      </div>
    </main>
  )
}
