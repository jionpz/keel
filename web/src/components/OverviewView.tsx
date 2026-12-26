import {
  BranchesOutlined,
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
  StatsFunnel,
  StatsResponse,
  WorkItem,
} from '../types.js'
import { fmtCost, fmtListTime, shortRepo } from '../utils/format.js'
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
import type { TriageLane } from '../utils/triage.js'
import {
  isTerminalWorkItem,
  isWorkItemCompleted,
  recordIsRedline,
  recordNeedsHuman,
  statusDisplayLabel,
} from '../utils/workItems.js'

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
  let stopped = 0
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
      if (it.status === 'CANCELLED' || it.status === 'PAUSED') stopped += 1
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
    stopped,
  }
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
  // 旧服务端只给合集，不推测其中失败与停止的比例。
  const stopped = funnel.stopped
  const splitStops = stopped !== undefined && stopped >= 0 && stopped <= funnel.failed
  const failures = splitStops ? funnel.failed - stopped : funnel.failed
  const stoppedCount = splitStops ? stopped : 0
  const failureTone = splitStops ? 'failed' : 'waiting'

  const serviceHealth = stats?.service_health ?? []
  const unhealthyWorkers = useMemo(
    () =>
      serviceHealth.filter(
        (w) => w.status === 'DEGRADED' || w.status === 'STOPPED' || w.stale === true,
      ),
    [serviceHealth],
  )
  const runtimeTampered = stats?.runtime?.manifest_status === 'tampered'
  const doctorBlockers = useMemo(
    () => (doctor && (!doctor.ok || doctor.blockers.length > 0) ? doctor.blockers : []),
    [doctor],
  )
  const repoBlockers = useMemo(
    () => (doctor?.autonomy_readiness?.repos ?? []).filter((r) => r.status === 'blocker'),
    [doctor],
  )
  const hasSystemAlert =
    runtimeTampered ||
    unhealthyWorkers.length > 0 ||
    doctorBlockers.length > 0 ||
    repoBlockers.length > 0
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

        {hasSystemAlert && (
          <Alert
            type="error"
            showIcon
            data-testid="overview-system-alert"
            title="运行环境或后台服务异常"
            description={
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {runtimeTampered && <div>运行包完整性校验异常，建议重新构建或升级 Keel。</div>}
                {doctorBlockers.length > 0 && (
                  <div>本机环境阻断：{doctorBlockers.map(humanizeStatusPrefix).join('；')}</div>
                )}
                {unhealthyWorkers.length > 0 && (
                  <div>
                    后台服务异常：
                    {unhealthyWorkers
                      .map(
                        (w) =>
                          `${workerComponentLabel(w.name)}（${workerHealthStatusLabel(w.status, w.stale)}${w.last_error ? `：${humanizeStatusPrefix(w.last_error)}` : ''}）`,
                      )
                      .join('；')}
                  </div>
                )}
                {repoBlockers.length > 0 && (
                  <div>
                    仓库配置阻断：
                    {repoBlockers
                      .map((r) => {
                        const facts = r.findings
                          .filter((f) => f.severity === 'blocker')
                          .map((f) => f.fact)
                          .join('、')
                        return `${shortRepo(r.remote_url)}${facts ? `（${facts}）` : ''}`
                      })
                      .join('；')}
                  </div>
                )}
              </div>
            }
            action={
              onRefreshDoctor ? (
                <Button
                  size="small"
                  icon={<ReloadOutlined spin={doctorLoading} />}
                  loading={doctorLoading}
                  onClick={() => void onRefreshDoctor()}
                >
                  重新检测
                </Button>
              ) : undefined
            }
          />
        )}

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
                { key: 'failed', count: failures, cls: failureTone },
                { key: 'stopped', count: stoppedCount, cls: 'neutral' },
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
                    label: splitStops ? '明确失败' : '暂停 / 取消 / 失败',
                    count: failures,
                    tone: failureTone,
                    triageLane: splitStops ? ('failed' as TriageLane) : ('all' as TriageLane),
                  },
                  {
                    label: '暂停 / 取消',
                    count: stoppedCount,
                    tone: 'neutral',
                    triageLane: null,
                  },
                ] as const
              )
                .filter((cell) => splitStops || cell.label !== '暂停 / 取消')
                .map((cell) => {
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
                        <span className="tabular" style={{ color: 'var(--keel-blue-ink)' }}>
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
      </div>
    </main>
  )
}
