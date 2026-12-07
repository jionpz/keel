import {
  ArrowRightOutlined,
  BranchesOutlined,
  CheckCircleFilled,
  CloseCircleFilled,
  HeartOutlined,
  QuestionCircleOutlined,
  WarningOutlined,
} from '@ant-design/icons'
import { Alert, Card, Col, Empty, Row, Segmented, Statistic, Table, Tag, Tooltip } from 'antd'
import { useMemo, useState } from 'react'
import type {
  ConsoleMeta,
  DoctorReportResponse,
  ProjectGroup,
  StatsFunnel,
  StatsResponse,
  WorkItem,
} from '../types.js'
import { fmtCost, fmtListTime } from '../utils/format.js'
import {
  OVERVIEW_PERIOD_OPTIONS,
  type OverviewPeriod,
  overviewPeriodLabel,
  periodCardTitle,
  periodTrendTitle,
  sliceStatsForPeriod,
} from '../utils/overviewStats.js'
import { antdTagColor, statusToneOf } from '../utils/statusText.js'
import { fmtCompactRelative } from '../utils/statusTransitions.js'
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
  readonly onRefreshDoctor?: () => void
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
      it.status === 'CANCELLED'
    ) {
      failed += 1
    } else if (
      it.status === 'PR_OPENED' ||
      it.status === 'CHECKING' ||
      it.status === 'MERGING' ||
      (it.status === 'PR_READY' && it.completion_target === 'merged')
    ) {
      prChecking += 1
    } else if (it.status === 'RUNNING' || it.status === 'WAITING_GATEWAY') {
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

export function OverviewView({
  stats,
  statsError,
  items,
  projects,
  meta,
  doctor = null,
  doctorLoading = false,
  onRefreshDoctor,
  onSelectItem,
  onSelectProject,
}: OverviewViewProps) {
  const [period, setPeriod] = useState<OverviewPeriod>('14d')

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

  const periodStats = useMemo(() => sliceStatsForPeriod(stats?.days ?? [], period), [stats, period])

  const maxRuns = useMemo(
    () => Math.max(1, ...periodStats.days.map((d) => Number(d.runs || 0))),
    [periodStats.days],
  )

  return (
    <main className="keel-page-scroll keel-view-enter" aria-label="运行总览">
      <div className="keel-page-container">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 12,
          }}
        >
          <div>
            <h1 className="keel-center-title" style={{ margin: 0 }}>
              运行总览
            </h1>
            <div style={{ color: 'var(--keel-ink-3)', fontSize: 13, marginTop: 4 }}>
              全项目工作项实时进展与{overviewPeriodLabel(period)}执行统计
            </div>
          </div>
          <Segmented
            value={period}
            onChange={(v) => setPeriod(v as OverviewPeriod)}
            options={[...OVERVIEW_PERIOD_OPTIONS]}
          />
        </div>

        {statsError && (
          <Alert
            type="warning"
            showIcon
            icon={<WarningOutlined />}
            title="历史统计加载失败，以下进行中工作项与项目列表仍为实时数据。"
          />
        )}

        {/* 实时全量任务流水线漏斗 */}
        <Card
          size="small"
          title="全量任务实时流水线漏斗"
          extra={<span className="keel-funnel-total tabular">共 {funnelRawTotal} 项</span>}
          data-testid="overview-pipeline-funnel"
        >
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
            {[
              { label: '排队待调', count: funnel.queued, tone: 'neutral' },
              { label: '代理执行中', count: funnel.running, tone: 'running' },
              { label: '待人工拍板', count: funnel.waiting_human, tone: 'waiting' },
              { label: 'PR / CI 核验中', count: funnel.pr_checking, tone: 'pr' },
              { label: '已交付闭环', count: funnel.completed, tone: 'done' },
              { label: '异常终止', count: funnel.failed, tone: 'failed' },
            ].map((cell) => (
              <div
                key={cell.label}
                className={`keel-funnel-cell ${cell.tone}${cell.count > 0 ? ' has-value' : ''}`}
              >
                <span className="keel-funnel-label">
                  <span className={`keel-funnel-dot ${cell.tone}`} aria-hidden="true" />
                  <span>{cell.label}</span>
                </span>
                <strong className="keel-funnel-val tabular">{cell.count}</strong>
              </div>
            ))}
          </div>
        </Card>

        <Row gutter={[16, 16]}>
          <Col xs={12} md={6}>
            <Card size="small" className="keel-stat-card">
              <Statistic
                title={
                  <span>
                    {periodCardTitle('runs', period)}{' '}
                    <Tooltip title="统计所选周期内各阶段（开发、验证、评审、交付）的累计执行轮次。">
                      <QuestionCircleOutlined style={{ color: 'var(--keel-ink-3)' }} />
                    </Tooltip>
                  </span>
                }
                value={periodStats.runs}
                formatter={(val) => (
                  <span key={`${period}-runs-${String(val)}`} className="keel-num-tick tabular">
                    {val}
                  </span>
                )}
              />
            </Card>
          </Col>
          <Col xs={12} md={6}>
            <Card size="small" className="keel-stat-card">
              <Statistic
                title={periodCardTitle('success', period)}
                value={`${periodStats.ok} / ${periodStats.failed}`}
                formatter={(val) => (
                  <span key={`${period}-succ-${String(val)}`} className="keel-num-tick tabular">
                    {val}
                  </span>
                )}
              />
            </Card>
          </Col>
          <Col xs={12} md={6}>
            <Card size="small" className="keel-stat-card">
              <Statistic
                title={periodCardTitle('done', period)}
                value={periodStats.done}
                formatter={(val) => (
                  <span key={`${period}-done-${String(val)}`} className="keel-num-tick tabular">
                    {val}
                  </span>
                )}
              />
            </Card>
          </Col>
          <Col xs={12} md={6}>
            <Card size="small" className="keel-stat-card">
              <Statistic
                title={periodCardTitle('cost', period)}
                value={fmtCost(periodStats.cost)}
                formatter={(val) => (
                  <span key={`${period}-cost-${String(val)}`} className="keel-num-tick tabular">
                    {val}
                  </span>
                )}
              />
            </Card>
          </Col>
        </Row>

        {serviceHealth.length > 0 && (
          <Card
            size="small"
            title={
              <span>
                <HeartOutlined style={{ marginRight: 6, color: 'var(--keel-emerald)' }} />
                7×24 守护进程心跳（{serviceHealth.length}）
              </span>
            }
            data-testid="overview-worker-health"
          >
            <div className="keel-worker-grid">
              {serviceHealth.map((w) => {
                const bad = w.status === 'DEGRADED' || w.status === 'STOPPED' || w.stale
                const healthy = !bad && (w.status === 'OK' || w.status === 'RUNNING')
                const seen = fmtCompactRelative(w.last_seen_at)
                return (
                  <div key={w.name} className={`keel-worker-card${bad ? ' bad' : ''}`}>
                    <div className="keel-worker-head">
                      <span className="mono" style={{ fontWeight: 600 }}>
                        {w.name}
                      </span>
                      <Tag
                        color={bad ? 'error' : healthy ? 'success' : 'default'}
                        style={{ margin: 0 }}
                      >
                        {bad ? (
                          <CloseCircleFilled style={{ marginRight: 4 }} />
                        ) : (
                          <CheckCircleFilled style={{ marginRight: 4 }} />
                        )}
                        {w.stale
                          ? '心跳超时'
                          : w.status === 'OK'
                            ? '正常'
                            : w.status === 'RUNNING'
                              ? '运行中'
                              : w.status}
                      </Tag>
                    </div>
                    <div className="keel-worker-sub">
                      {seen ? <span>最近心跳 {seen}</span> : <span>暂无心跳时间</span>}
                      {w.pid ? <span className="mono">PID {w.pid}</span> : null}
                    </div>
                    {w.last_error ? <div className="keel-worker-err">{w.last_error}</div> : null}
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

        {periodStats.days.length > 0 && (
          <Card
            size="small"
            title={periodTrendTitle(period)}
            extra={
              <span className="keel-trend-legend">
                <span>
                  <i className="keel-legend-dot ok" /> 成功
                </span>
                <span>
                  <i className="keel-legend-dot failed" /> 失败
                </span>
              </span>
            }
          >
            <div className="keel-trend-wrap">
              <div
                className="keel-trend-grid"
                style={{
                  gridTemplateColumns: `repeat(${periodStats.days.length}, minmax(0, 1fr))`,
                }}
              >
                {periodStats.days.map((d, idx) => {
                  const runs = Number(d.runs || 0)
                  const okCount = Number(d.runs_ok || 0)
                  const failCount = Number(d.runs_failed || 0)
                  const totalHeightPct =
                    runs > 0 ? Math.max(8, Math.min(100, Math.round((runs / maxRuns) * 100))) : 2
                  const failSharePct =
                    runs > 0 && failCount > 0
                      ? Math.round((failCount / Math.max(1, okCount + failCount)) * 100)
                      : 0
                  const showDenseLabel = periodStats.days.length <= 7 || idx % 2 === 0
                  return (
                    <Tooltip
                      key={d.date}
                      title={`${d.date}：${runs} 轮（成功 ${okCount} / 失败 ${failCount} · 完成任务 ${d.tasks_done}）`}
                    >
                      <div className="keel-trend-col">
                        <div className="keel-trend-track">
                          {runs === 0 ? (
                            <div className="keel-trend-bar empty" style={{ height: '2%' }} />
                          ) : (
                            <div
                              className="keel-trend-stack"
                              style={{ height: `${totalHeightPct}%` }}
                            >
                              {failSharePct > 0 && (
                                <span
                                  className="keel-trend-seg failed"
                                  style={{ height: `${failSharePct}%` }}
                                />
                              )}
                              {100 - failSharePct > 0 && (
                                <span
                                  className="keel-trend-seg ok"
                                  style={{ height: `${100 - failSharePct}%` }}
                                />
                              )}
                            </div>
                          )}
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
              {periodStats.runs === 0 && (
                <div className="keel-trend-empty-overlay">
                  <span className="keel-trend-empty-pill">
                    {overviewPeriodLabel(period)}暂无执行记录
                  </span>
                </div>
              )}
            </div>
          </Card>
        )}

        <Row gutter={[16, 16]}>
          <Col xs={24} lg={14}>
            <Card size="small" title={`进行中与待处理工作项 (${activeItems.length})`}>
              {activeItems.length === 0 ? (
                <Empty description="当前没有进行中工作项" image={Empty.PRESENTED_IMAGE_SIMPLE} />
              ) : (
                <Table
                  size="small"
                  pagination={{
                    pageSize: 15,
                    hideOnSinglePage: true,
                    showSizeChanger: false,
                  }}
                  scroll={{ x: 'max-content' }}
                  rowKey="id"
                  dataSource={activeItems}
                  onRow={(record) => ({
                    className: 'keel-table-row-link',
                    onClick: () => onSelectItem(record),
                  })}
                  columns={[
                    {
                      title: '工作项',
                      key: 'title',
                      render: (_v, r) => (
                        <span>
                          <strong style={{ marginRight: 6 }}>{r.shortRef}</strong>
                          {r.title}
                        </span>
                      ),
                    },
                    {
                      title: 'PR / 红线',
                      key: 'pr',
                      width: 120,
                      render: (_v, r) => (
                        <span className="keel-inline-badges">
                          {recordIsRedline(r) && (
                            <span className="keel-inline-chip redline">红线</span>
                          )}
                          {r.pr_number != null && (
                            <span className="keel-inline-chip pr tabular">
                              <BranchesOutlined /> #{r.pr_number}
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
                      width: 120,
                      render: (_v, r) => {
                        const tone = statusToneOf(r.status, {
                          needsHuman: recordNeedsHuman(r),
                          decisionStatus: r.decision_status ?? null,
                          controlMode: r.control_mode ?? null,
                          completionTarget: r.completion_target ?? null,
                        })
                        return <Tag color={antdTagColor(tone)}>{statusDisplayLabel(r, meta)}</Tag>
                      },
                    },
                    {
                      title: '更新',
                      dataIndex: 'updated_at',
                      width: 120,
                      render: (val: string | null) => (
                        <span
                          className="tabular"
                          style={{ color: 'var(--keel-ink-3)', fontSize: 12 }}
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
            <Card size="small" title={`项目 (${projects.length})`}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {projects.map((p) => (
                  <button
                    key={p.repo}
                    type="button"
                    className="keel-project-card keel-pressable"
                    onClick={() => onSelectProject(p.repo)}
                  >
                    <div style={{ textAlign: 'left', minWidth: 0 }}>
                      <div style={{ fontWeight: 600, color: 'var(--keel-ink)' }}>{p.shortName}</div>
                      <div style={{ fontSize: 12, color: 'var(--keel-ink-3)', marginTop: 2 }}>
                        累计 {p.counts.all} 项 · {p.counts.stage} 进行中 · {p.counts.done} 已完成
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                      {p.needsYou > 0 && <Tag color="warning">{p.needsYou} 待处理</Tag>}
                      <ArrowRightOutlined style={{ color: 'var(--keel-ink-3)' }} />
                    </div>
                  </button>
                ))}
              </div>
            </Card>
          </Col>
        </Row>
      </div>
    </main>
  )
}
