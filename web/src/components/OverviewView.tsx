import { ArrowRightOutlined, WarningOutlined } from '@ant-design/icons'
import { Alert, Card, Col, Empty, Row, Segmented, Statistic, Table, Tag } from 'antd'
import { useMemo, useState } from 'react'
import type { ConsoleMeta, ProjectGroup, StatsResponse, WorkItem } from '../types.js'
import { fmtCost, fmtListTime } from '../utils/format.js'
import { isTerminalWorkItem, recordNeedsHuman, statusDisplayLabel } from '../utils/workItems.js'

interface OverviewViewProps {
  readonly stats: StatsResponse | null
  readonly statsError: boolean
  readonly items: readonly WorkItem[]
  readonly projects: readonly ProjectGroup[]
  readonly meta: ConsoleMeta | null
  readonly onSelectItem: (item: WorkItem) => void
  readonly onSelectProject: (repo: string) => void
}

export function OverviewView({
  stats,
  statsError,
  items,
  projects,
  meta,
  onSelectItem,
  onSelectProject,
}: OverviewViewProps) {
  const [period, setPeriod] = useState<'yesterday' | 'today' | '7d' | '14d'>('yesterday')

  const activeItems = useMemo(
    () => items.filter((it) => !isTerminalWorkItem(it)).slice(0, 12),
    [items],
  )

  const periodStats = useMemo(() => {
    const days = stats?.days ?? []
    if (days.length === 0) {
      return { runs: 0, ok: 0, failed: 0, done: 0, cost: 0 }
    }
    const slice =
      period === 'today'
        ? days.slice(-1)
        : period === 'yesterday'
          ? days.slice(-2, -1)
          : period === '7d'
            ? days.slice(-7)
            : days
    return slice.reduce(
      (acc, d) => ({
        runs: acc.runs + Number(d.runs || 0),
        ok: acc.ok + Number(d.runs_ok || 0),
        failed: acc.failed + Number(d.runs_failed || 0),
        done: acc.done + Number(d.tasks_done || 0),
        cost: acc.cost + (Number(d.cost_usd || 0) || 0),
      }),
      { runs: 0, ok: 0, failed: 0, done: 0, cost: 0 },
    )
  }, [stats, period])

  const maxRuns = useMemo(() => {
    const days = stats?.days ?? []
    return Math.max(1, ...days.map((d) => Number(d.runs || 0)))
  }, [stats])

  return (
    <div className="keel-page-scroll">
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
              全项目工作项实时进展与近 14 天执行统计
            </div>
          </div>
          <Segmented
            value={period}
            onChange={(v) => setPeriod(v as typeof period)}
            options={[
              { label: '昨天', value: 'yesterday' },
              { label: '今天', value: 'today' },
              { label: '近 7 天', value: '7d' },
              { label: '近 14 天', value: '14d' },
            ]}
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
            <Card size="small">
              <Statistic title="执行轮次（旧版 Run）" value={periodStats.runs} />
            </Card>
          </Col>
          <Col xs={12} md={6}>
            <Card size="small">
              <Statistic title="成功 / 失败" value={`${periodStats.ok} / ${periodStats.failed}`} />
            </Card>
          </Col>
          <Col xs={12} md={6}>
            <Card size="small">
              <Statistic title="完成任务" value={periodStats.done} />
            </Card>
          </Col>
          <Col xs={12} md={6}>
            <Card size="small">
              <Statistic title="累计成本" value={fmtCost(periodStats.cost)} />
            </Card>
          </Col>
        </Row>

        {stats && stats.days.length > 0 && (
          <Card size="small" title="近 14 天执行趋势">
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: `repeat(${stats.days.length}, minmax(0, 1fr))`,
                gap: 6,
                alignItems: 'end',
                height: 110,
                paddingTop: 12,
              }}
            >
              {stats.days.map((d) => {
                const h = Math.max(4, Math.round((Number(d.runs || 0) / maxRuns) * 80))
                return (
                  <div
                    key={d.date}
                    title={`${d.date}：${d.runs} 次（成功 ${d.runs_ok} / 失败 ${d.runs_failed}）`}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      gap: 4,
                    }}
                  >
                    <div
                      style={{
                        width: '100%',
                        maxWidth: 26,
                        height: h,
                        borderRadius: 4,
                        background:
                          d.runs_failed > 0 && d.runs_ok === 0
                            ? 'var(--keel-red)'
                            : 'var(--keel-emerald)',
                        opacity: d.runs === 0 ? 0.18 : 0.88,
                      }}
                    />
                    <span
                      className="tabular"
                      style={{ fontSize: 10.5, color: 'var(--keel-ink-3)' }}
                    >
                      {d.date.slice(5)}
                    </span>
                  </div>
                )
              })}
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
                  pagination={false}
                  rowKey="id"
                  dataSource={activeItems}
                  onRow={(record) => ({
                    style: { cursor: 'pointer' },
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
                      render: (_v, r) => (
                        <Tag color={recordNeedsHuman(r) ? 'warning' : 'green'}>
                          {statusDisplayLabel(r, meta)}
                        </Tag>
                      ),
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
                    className="keel-relation-pill"
                    style={{ justifyContent: 'space-between', padding: '10px 12px' }}
                    onClick={() => onSelectProject(p.repo)}
                  >
                    <div style={{ textAlign: 'left', minWidth: 0 }}>
                      <div style={{ fontWeight: 600, color: 'var(--keel-ink)' }}>{p.shortName}</div>
                      <div style={{ fontSize: 12, color: 'var(--keel-ink-3)' }}>
                        {p.counts.all} 项 · {p.counts.stage} 进行中 · {p.counts.done} 完成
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
