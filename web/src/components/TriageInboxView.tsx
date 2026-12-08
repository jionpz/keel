import {
  AlertOutlined,
  BranchesOutlined,
  CheckCircleOutlined,
  ClockCircleOutlined,
  ExclamationCircleOutlined,
  FireOutlined,
  ReloadOutlined,
  RightOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  SyncOutlined,
} from '@ant-design/icons'
import { Alert, Button, Card, Empty, message, Space, Table, Tag, Typography } from 'antd'
import { useMemo, useState } from 'react'
import { postAction } from '../api.js'
import type { ConsoleMeta, DoctorReportResponse, WorkerHealthItem, WorkItem } from '../types.js'
import { shortRepoTitle } from '../utils/format.js'
import {
  humanizeStatusPrefix,
  workerComponentLabel,
  workerHealthStatusLabel,
} from '../utils/statusText.js'
import { fmtCompactRelative } from '../utils/statusTransitions.js'
import {
  recordHasUncertainGateway,
  recordIsRedline,
  recordNeedsHuman,
  statusDisplayLabel,
} from '../utils/workItems.js'

type TriageLane = 'all' | 'redline' | 'human' | 'anomaly' | 'failed'

interface TriageEntry {
  readonly item: WorkItem
  readonly lane: Exclude<TriageLane, 'all'>
  readonly priority: number
  readonly badgeLabel: string
  readonly badgeColor: string
  readonly reasonText: string
}

interface TriageInboxViewProps {
  readonly items: readonly WorkItem[]
  readonly meta: ConsoleMeta | null
  readonly doctor: DoctorReportResponse | null
  readonly serviceHealth?: readonly WorkerHealthItem[]
  readonly onSelectItem: (item: WorkItem) => void
  readonly onOpenOverview: () => void
  readonly onActionSuccess: () => void
}

function classifyTriageEntry(item: WorkItem, meta: ConsoleMeta | null): TriageEntry | null {
  if (item.item_type !== 'ticket') {
    if (item.status === 'FAILED') {
      return {
        item,
        lane: 'failed',
        priority: 40,
        badgeLabel: '工作流失败',
        badgeColor: 'error',
        reasonText: humanizeStatusPrefix(item.ticket_error || '工作流规划或执行失败'),
      }
    }
    return null
  }

  if (recordIsRedline(item)) {
    return {
      item,
      lane: 'redline',
      priority: 10,
      badgeLabel: '红线待拍板',
      badgeColor: 'error',
      reasonText:
        item.decision_question ||
        '命中保护路径、大范围改动或高危合并红线，已暂停自动合并等待人工拍板。',
    }
  }

  if (recordNeedsHuman(item)) {
    return {
      item,
      lane: 'human',
      priority: 20,
      badgeLabel: '待人工确认',
      badgeColor: 'warning',
      reasonText: item.decision_question || 'AI 顾问（天问）已升级该问题，等待你确认下一步方案。',
    }
  }

  if (recordHasUncertainGateway(item)) {
    return {
      item,
      lane: 'anomaly',
      priority: 25,
      badgeLabel: 'PR 状态待核对',
      badgeColor: 'error',
      reasonText: '推送或合并 PR 时未收到明确回执，请先核对远端状态，避免重复操作。',
    }
  }

  if (item.liveness_tone === 'stuck') {
    return {
      item,
      lane: 'anomaly',
      priority: 30,
      badgeLabel: '超 5 分钟无进展',
      badgeColor: 'warning',
      reasonText: humanizeStatusPrefix(
        item.ticket_error || `${statusDisplayLabel(item, meta)} 已超过 5 分钟无最新进展`,
      ),
    }
  }

  if (item.status === 'PR_CHECKS_FAILED') {
    return {
      item,
      lane: 'failed',
      priority: 35,
      badgeLabel: 'CI 未通过',
      badgeColor: 'error',
      reasonText: humanizeStatusPrefix(item.ticket_error || '远端必检 CI 用例未通过'),
    }
  }

  if (item.status === 'FAILED') {
    return {
      item,
      lane: 'failed',
      priority: 40,
      badgeLabel: '执行失败',
      badgeColor: 'error',
      reasonText: humanizeStatusPrefix(item.ticket_error || '任务执行异常终止'),
    }
  }

  if (item.status === 'PAUSED') {
    const errText = (item.ticket_error ?? '').trim()
    if (
      errText.startsWith('SYSTEMIC_ISSUE_WAIT:#') ||
      errText.startsWith('SYSTEMIC_EXTERNAL_WAIT:')
    ) {
      return null
    }
    if (errText.startsWith('SYSTEMIC_ISOLATED:')) {
      return {
        item,
        lane: 'failed',
        priority: 30,
        badgeLabel: '系统故障已隔离',
        badgeColor: 'error',
        reasonText: humanizeStatusPrefix(errText),
      }
    }
    if (errText.startsWith('PAUSED:')) {
      return {
        item,
        lane: 'human',
        priority: 22,
        badgeLabel: '人工已暂停',
        badgeColor: 'warning',
        reasonText: humanizeStatusPrefix(
          item.ticket_error || '任务已由操作者显式暂停，等待人工恢复或诊断。',
        ),
      }
    }
    return {
      item,
      lane: 'anomaly',
      priority: 28,
      badgeLabel: '系统暂停待救援',
      badgeColor: 'error',
      reasonText: humanizeStatusPrefix(
        item.ticket_error || '任务处于暂停且缺少自动出口，可触发天问诊断救援。',
      ),
    }
  }

  return null
}

export function TriageInboxView({
  items,
  meta,
  doctor,
  serviceHealth = [],
  onSelectItem,
  onOpenOverview,
  onActionSuccess,
}: TriageInboxViewProps) {
  const [lane, setLane] = useState<TriageLane>('all')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [actionFeedback, setActionFeedback] = useState<{
    kind: 'success' | 'error'
    text: string
  } | null>(null)
  const [msgApi, contextHolder] = message.useMessage()

  const entries = useMemo(() => {
    const list: TriageEntry[] = []
    for (const item of items) {
      const classified = classifyTriageEntry(item, meta)
      if (classified) list.push(classified)
    }
    list.sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority
      const aMs = a.item.updated_at ? Date.parse(a.item.updated_at) : 0
      const bMs = b.item.updated_at ? Date.parse(b.item.updated_at) : 0
      return (Number.isFinite(bMs) ? bMs : 0) - (Number.isFinite(aMs) ? aMs : 0)
    })
    return list
  }, [items, meta])

  const counts = useMemo(() => {
    let redline = 0
    let human = 0
    let anomaly = 0
    let failed = 0
    for (const e of entries) {
      if (e.lane === 'redline') redline += 1
      else if (e.lane === 'human') human += 1
      else if (e.lane === 'anomaly') anomaly += 1
      else if (e.lane === 'failed') failed += 1
    }
    return { all: entries.length, redline, human, anomaly, failed }
  }, [entries])

  const visibleEntries = useMemo(
    () => (lane === 'all' ? entries : entries.filter((e) => e.lane === lane)),
    [entries, lane],
  )

  const unhealthyWorkers = useMemo(
    () =>
      serviceHealth.filter(
        (w) => w.status === 'DEGRADED' || w.status === 'STOPPED' || w.stale === true,
      ),
    [serviceHealth],
  )

  const handleQuickAction = async (
    ticketTaskId: string,
    endpoint: 'reconcile-pr' | 'reobserve-checks' | 'supervise',
    successMsg: string,
  ) => {
    setBusyId(`${ticketTaskId}:${endpoint}`)
    setActionFeedback(null)
    try {
      await postAction(`/api/tickets/${encodeURIComponent(ticketTaskId)}/${endpoint}`, {})
      setActionFeedback({ kind: 'success', text: successMsg })
      msgApi.success(successMsg)
      onActionSuccess()
    } catch (err) {
      const errText = err instanceof Error ? err.message : '操作失败'
      setActionFeedback({ kind: 'error', text: errText })
      msgApi.error(errText)
    } finally {
      setBusyId(null)
    }
  }

  const hasInfraAlert = Boolean((doctor && !doctor.ok) || unhealthyWorkers.length > 0)

  return (
    <main
      className="keel-scroll-page keel-view-enter"
      data-testid="triage-inbox-view"
      aria-label="待拍板与异常处理"
    >
      {contextHolder}
      <div className="keel-page-inner">
        <div className="keel-page-head">
          <div>
            <h1 className="keel-page-title">待拍板与异常处理</h1>
            <div className="keel-page-sub">
              汇总所有需要人工拍板、触发安全红线或执行异常的任务，其余任务在后台自动推进
            </div>
          </div>
          <Space size={10} style={{ fontSize: 11.5, color: 'var(--keel-ink-3)' }}>
            <span>
              <Typography.Text keyboard>N</Typography.Text> 跳下一待处理
            </span>
            <span>
              <Typography.Text keyboard>J</Typography.Text>/
              <Typography.Text keyboard>K</Typography.Text> 上下切换
            </span>
          </Space>
        </div>

        {hasInfraAlert && (
          <Alert
            type="error"
            showIcon
            title="运行环境或后台服务异常"
            description={
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  flexWrap: 'wrap',
                }}
              >
                <div>
                  {doctor && !doctor.ok && doctor.blockers.length > 0 ? (
                    <div>本机 AI 工具：{doctor.blockers.join('；')}</div>
                  ) : null}
                  {unhealthyWorkers.length > 0 ? (
                    <div>
                      后台服务异常：
                      {unhealthyWorkers
                        .map(
                          (w) =>
                            `${workerComponentLabel(w.name)}（${workerHealthStatusLabel(w.status, w.stale)}${w.last_error ? `：${w.last_error}` : ''}）`,
                        )
                        .join('；')}
                    </div>
                  ) : null}
                </div>
                <Button size="small" onClick={onOpenOverview}>
                  前往总览排查
                </Button>
              </div>
            }
          />
        )}

        {/* 五联一体式安灯分诊带 */}
        <div className="keel-andon-strip" role="tablist" aria-label="待处理分类">
          {(
            [
              {
                key: 'all',
                label: '全部待处理',
                count: counts.all,
                tone: 'neutral',
                icon: <SafetyCertificateOutlined />,
              },
              {
                key: 'redline',
                label: '安全红线待批',
                count: counts.redline,
                tone: 'danger',
                icon: <FireOutlined />,
              },
              {
                key: 'human',
                label: '待人工确认',
                count: counts.human,
                tone: 'warning',
                icon: <ExclamationCircleOutlined />,
              },
              {
                key: 'anomaly',
                label: '同步异常 / 卡住',
                count: counts.anomaly,
                tone: 'danger',
                icon: <ClockCircleOutlined />,
              },
              {
                key: 'failed',
                label: 'CI 或执行失败',
                count: counts.failed,
                tone: 'danger',
                icon: <AlertOutlined />,
              },
            ] as const
          ).map((card) => {
            const active = lane === card.key
            return (
              <button
                key={card.key}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`triage-lane-${card.key}`}
                className={`keel-andon-cell ${card.tone}${active ? ' active' : ''}${
                  card.count > 0 ? ' has-items' : ''
                }`}
                onClick={() => setLane(card.key)}
              >
                <span className="keel-andon-label">
                  <span>{card.icon}</span>
                  <span>{card.label}</span>
                </span>
                <strong className="keel-andon-val tabular">{card.count}</strong>
              </button>
            )
          })}
        </div>

        {actionFeedback && (
          <Alert
            type={actionFeedback.kind}
            showIcon
            closable
            onClose={() => setActionFeedback(null)}
            title={actionFeedback.text}
          />
        )}

        <Card
          size="small"
          styles={{ body: { padding: visibleEntries.length > 0 ? 0 : '24px 16px' } }}
        >
          {visibleEntries.length === 0 ? (
            <Empty
              image={
                lane === 'all' && hasInfraAlert ? (
                  <ExclamationCircleOutlined
                    style={{ fontSize: 32, color: 'var(--keel-amber)' }}
                    aria-hidden="true"
                  />
                ) : (
                  <CheckCircleOutlined
                    style={{ fontSize: 32, color: 'var(--keel-emerald)' }}
                    aria-hidden="true"
                  />
                )
              }
              styles={{ image: { height: 36, marginBottom: 8 } }}
              description={
                lane === 'all' && hasInfraAlert ? (
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 13.5, color: 'var(--keel-ink)' }}>
                      当前无待拍板或异常工作项
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--keel-ink-3)', marginTop: 4 }}>
                      任务队列已清空，但上方存在运行环境或后台服务异常，建议先前往总览排查。
                    </div>
                  </div>
                ) : (
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 13.5, color: 'var(--keel-ink)' }}>
                      {lane === 'all' ? '所有任务都在自动正常推进' : '该分类下暂无待处理任务'}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--keel-ink-3)', marginTop: 4 }}>
                      {lane === 'all'
                        ? '暂无需要你拍板或处理的异常，系统会自动完成剩余工作。'
                        : '可切换其他分类查看，或返回工作台。'}
                    </div>
                  </div>
                )
              }
            />
          ) : (
            <Table<TriageEntry>
              size="small"
              pagination={{
                pageSize: 25,
                hideOnSinglePage: true,
                showSizeChanger: false,
              }}
              scroll={{ x: 'max-content' }}
              rowKey={(record) => record.item.id}
              dataSource={visibleEntries}
              onRow={(record) =>
                ({
                  'data-testid': `triage-row-${record.item.shortRef}`,
                }) as React.HTMLAttributes<HTMLTableRowElement>
              }
              columns={[
                {
                  title: '分类',
                  key: 'lane',
                  width: 120,
                  render: (_v, r) => (
                    <Tag
                      color={r.badgeColor}
                      className="keel-compact-tag"
                      style={{ fontWeight: 600 }}
                    >
                      {r.badgeLabel}
                    </Tag>
                  ),
                },
                {
                  title: '仓库 / 工作项与阻断原因',
                  key: 'workitem',
                  render: (_v, r) => (
                    <div
                      style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 260 }}
                    >
                      <Space size={6} wrap>
                        <span className="keel-meta-pill">{shortRepoTitle(r.item.repo)}</span>
                        <strong className="mono" style={{ fontSize: 12 }}>
                          {r.item.shortRef}
                        </strong>
                        <span style={{ fontWeight: 550, color: 'var(--keel-ink)' }}>
                          {r.item.title}
                        </span>
                        {r.item.pr_number != null && (
                          <span className="keel-mono-chip">
                            <BranchesOutlined />
                            <span>PR #{r.item.pr_number}</span>
                          </span>
                        )}
                      </Space>
                      <div style={{ fontSize: 11.5, color: 'var(--keel-ink-3)' }}>
                        {r.reasonText}
                      </div>
                    </div>
                  ),
                },
                {
                  title: '更新',
                  key: 'updated',
                  width: 76,
                  render: (_v, r) => (
                    <span
                      className="tabular"
                      style={{ fontSize: 11.5, color: 'var(--keel-ink-3)' }}
                    >
                      {fmtCompactRelative(r.item.updated_at) || '—'}
                    </span>
                  ),
                },
                {
                  title: '操作',
                  key: 'actions',
                  width: 248,
                  align: 'right',
                  render: (_v, r) => {
                    const { item, lane: itemLane } = r
                    const ticketTaskId = item.ticket_task_id
                    return (
                      <Space size={5} wrap style={{ justifyContent: 'flex-end' }}>
                        {item.pr_url ? (
                          <Button size="small" href={item.pr_url} target="_blank" rel="noreferrer">
                            查看 PR
                          </Button>
                        ) : null}
                        {ticketTaskId && recordHasUncertainGateway(item) ? (
                          <Button
                            size="small"
                            icon={<SyncOutlined />}
                            loading={busyId === `${ticketTaskId}:reconcile-pr`}
                            onClick={() =>
                              void handleQuickAction(
                                ticketTaskId,
                                'reconcile-pr',
                                '已触发远端 PR 状态对账',
                              )
                            }
                          >
                            核对远端 PR
                          </Button>
                        ) : null}
                        {ticketTaskId && item.status === 'PR_CHECKS_FAILED' ? (
                          <Button
                            size="small"
                            icon={<ReloadOutlined />}
                            loading={busyId === `${ticketTaskId}:reobserve-checks`}
                            onClick={() =>
                              void handleQuickAction(
                                ticketTaskId,
                                'reobserve-checks',
                                '已重新拉取远端 CI 检查状态',
                              )
                            }
                          >
                            重新检查 CI
                          </Button>
                        ) : null}
                        {ticketTaskId &&
                        (itemLane === 'anomaly' ||
                          item.status === 'PAUSED' ||
                          item.status === 'PR_CHECKS_FAILED') ? (
                          <Button
                            size="small"
                            icon={<RobotOutlined />}
                            loading={busyId === `${ticketTaskId}:supervise`}
                            onClick={() =>
                              void handleQuickAction(
                                ticketTaskId,
                                'supervise',
                                '已触发天问主动监督诊断与救援',
                              )
                            }
                          >
                            天问诊断救援
                          </Button>
                        ) : null}
                        <Button
                          type={
                            itemLane === 'redline' || itemLane === 'human' ? 'primary' : 'default'
                          }
                          danger={itemLane === 'redline'}
                          size="small"
                          onClick={() => onSelectItem(item)}
                        >
                          {itemLane === 'redline'
                            ? '审阅红线并拍板'
                            : itemLane === 'human'
                              ? '立即处理'
                              : '打开排查'}
                          <RightOutlined style={{ fontSize: 10 }} />
                        </Button>
                      </Space>
                    )
                  },
                },
              ]}
            />
          )}
        </Card>
      </div>
    </main>
  )
}
