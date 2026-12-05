import { ArrowRightOutlined, QuestionCircleOutlined, WarningOutlined } from '@ant-design/icons'
import { Alert, Card, Col, Empty, Row, Segmented, Statistic, Table, Tag, Tooltip } from 'antd'
import { useMemo, useState } from 'react'
import type {
  ConsoleMeta,
  DoctorReportResponse,
  ProjectGroup,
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
import { isTerminalWorkItem, recordNeedsHuman, statusDisplayLabel } from '../utils/workItems.js'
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

  const activeItems = useMemo(
    () => items.filter((it) => !isTerminalWorkItem(it)).slice(0, 12),
    [items],
  )

  const periodStats = useMemo(() => sliceStatsForPeriod(stats?.days ?? [], period), [stats, period])

  const maxRuns = useMemo(
    () => Math.max(1, ...periodStats.days.map((d) => Number(d.runs || 0))),
    [periodStats.days],
  )

  return (
    <div className="keel-page-scroll keel-view-enter">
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

        {doctor !== null && Array.isArray(doctor.harnesses) && (
          <HarnessStatusPanel
            doctor={doctor}
            loading={doctorLoading}
            {...(onRefreshDoctor === undefined ? {} : { onRefresh: onRefreshDoctor })}
          />
        )}

        {periodStats.days.length > 0 && (
          <Card size="small" title={periodTrendTitle(period)}>
            <div
              className="keel-trend-grid"
              style={{
                gridTemplateColumns: `repeat(${periodStats.days.length}, minmax(0, 1fr))`,
              }}
            >
              {periodStats.days.map((d, idx) => {
                const runs = Number(d.runs || 0)
                const ratio = runs > 0 ? Math.max(0.08, Math.min(1, runs / maxRuns)) : 0.02
                const tone =
                  runs === 0 ? 'empty' : d.runs_failed > 0 && d.runs_ok === 0 ? 'failed' : 'ok'
                const showDenseLabel = periodStats.days.length <= 7 || idx % 2 === 0
                return (
                  <Tooltip
                    key={d.date}
                    title={`${d.date}：${runs} 次（成功 ${d.runs_ok} / 失败 ${d.runs_failed}）`}
                  >
                    <div className="keel-trend-col">
                      <div className="keel-trend-track">
                        <div
                          className={`keel-trend-bar ${tone}`}
                          style={{ transform: `scaleY(${ratio})` }}
                        />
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
              <div style={{ marginTop: 8, fontSize: 12, color: 'var(--keel-ink-3)' }}>
                {overviewPeriodLabel(period)}暂无执行记录
              </div>
            )}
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
                  pagination={false}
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
                    className="keel-relation-pill keel-pressable"
                    style={{ justifyContent: 'space-between', padding: '10px 12px' }}
                    onClick={() => onSelectProject(p.repo)}
                  >
                    <div style={{ textAlign: 'left', minWidth: 0 }}>
                      <div style={{ fontWeight: 600, color: 'var(--keel-ink)' }}>{p.shortName}</div>
                      <div style={{ fontSize: 12, color: 'var(--keel-ink-3)' }}>
                        累计 {p.counts.all} 项 · {p.counts.stage} 进行中 · {p.counts.done} 已完成
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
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
    </div>
  )
}
