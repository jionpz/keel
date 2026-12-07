import {
  AlertOutlined,
  BranchesOutlined,
  CheckCircleOutlined,
  ClockCircleOutlined,
  ExclamationCircleOutlined,
  FireOutlined,
  ReloadOutlined,
  RightOutlined,
  SafetyCertificateOutlined,
  SyncOutlined,
} from '@ant-design/icons'
import { Alert, Button, message, Space, Tag } from 'antd'
import { useMemo, useState } from 'react'
import { postAction } from '../api.js'
import type { ConsoleMeta, DoctorReportResponse, WorkerHealthItem, WorkItem } from '../types.js'
import { shortRepoTitle } from '../utils/format.js'
import { humanizeStatusPrefix } from '../utils/statusText.js'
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
      badgeLabel: '待人工裁决',
      badgeColor: 'warning',
      reasonText: item.decision_question || '天问已升级该决策，等待你确认下一步方案。',
    }
  }

  if (recordHasUncertainGateway(item)) {
    return {
      item,
      lane: 'anomaly',
      priority: 25,
      badgeLabel: '远端网关待核',
      badgeColor: 'error',
      reasonText: 'PR 推送或合并动作处于 UNCERTAIN 状态，需核对远端真实结果以防重复执行。',
    }
  }

  if (item.liveness_tone === 'stuck') {
    return {
      item,
      lane: 'anomaly',
      priority: 30,
      badgeLabel: '疑似卡死 (>5m)',
      badgeColor: 'volcano',
      reasonText: humanizeStatusPrefix(
        item.ticket_error || `${statusDisplayLabel(item, meta)} 已超过 5 分钟无最新进展事件`,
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
    endpoint: 'reconcile-pr' | 'reobserve-checks',
    successMsg: string,
  ) => {
    setBusyId(`${ticketTaskId}:${endpoint}`)
    try {
      await postAction(`/api/tickets/${encodeURIComponent(ticketTaskId)}/${endpoint}`, {})
      msgApi.success(successMsg)
      onActionSuccess()
    } catch (err) {
      msgApi.error(err instanceof Error ? err.message : '操作失败')
    } finally {
      setBusyId(null)
    }
  }

  const hasInfraAlert = Boolean((doctor && !doctor.ok) || unhealthyWorkers.length > 0)

  return (
    <main
      className="keel-scroll-page keel-view-enter"
      data-testid="triage-inbox-view"
      aria-label="红线拍板与无人值守分诊台"
    >
      {contextHolder}
      <div className="keel-page-inner">
        <div className="keel-triage-header">
          <div>
            <h1 className="keel-page-title">红线拍板与无人值守分诊台</h1>
            <div className="keel-page-sub">
              跨仓库聚合全部需人工介入事项 · 正常流转的千级任务静默自愈，仅红线、待决与阻断进入此处
            </div>
          </div>
          <div className="keel-triage-shortcuts">
            <span>
              快捷键 <kbd className="keel-kbd">N</kbd> 跳下一待决
            </span>
            <span>
              <kbd className="keel-kbd">J</kbd>/<kbd className="keel-kbd">K</kbd> 上下切换
            </span>
          </div>
        </div>

        {hasInfraAlert && (
          <Alert
            type="error"
            showIcon
            title="无人值守基础设施存在阻断项"
            description={
              <div className="keel-triage-infra-alert">
                <div>
                  {doctor && !doctor.ok && doctor.blockers.length > 0 ? (
                    <div>宿主 Harness：{doctor.blockers.join('；')}</div>
                  ) : null}
                  {unhealthyWorkers.length > 0 ? (
                    <div>
                      守护进程异常：
                      {unhealthyWorkers
                        .map(
                          (w) =>
                            `${w.name}（${w.stale ? '心跳超时' : w.status}${w.last_error ? `：${w.last_error}` : ''}）`,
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

        <div className="keel-triage-lanes" role="tablist" aria-label="分诊队列分类">
          {(
            [
              {
                key: 'all',
                label: '全部待分诊',
                count: counts.all,
                tone: 'neutral',
                icon: <SafetyCertificateOutlined />,
              },
              {
                key: 'redline',
                label: '红线待拍板',
                count: counts.redline,
                tone: 'danger',
                icon: <FireOutlined />,
              },
              {
                key: 'human',
                label: '人工澄清 / 裁决',
                count: counts.human,
                tone: 'warning',
                icon: <ExclamationCircleOutlined />,
              },
              {
                key: 'anomaly',
                label: '网关待核 / 卡死',
                count: counts.anomaly,
                tone: 'danger',
                icon: <ClockCircleOutlined />,
              },
              {
                key: 'failed',
                label: 'CI / 执行失败',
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
                className={`keel-triage-lane-card keel-pressable${active ? ' active' : ''}${
                  card.count > 0 ? ' has-items' : ''
                } ${card.tone}`}
                onClick={() => setLane(card.key)}
              >
                <div className="keel-triage-lane-top">
                  <span className="keel-triage-lane-icon">{card.icon}</span>
                  <span className="keel-triage-lane-label">{card.label}</span>
                </div>
                <div className="keel-triage-lane-val tabular">{card.count}</div>
              </button>
            )
          })}
        </div>

        <div className="keel-card" style={{ padding: 0, overflow: 'hidden' }}>
          {visibleEntries.length === 0 ? (
            <div className="keel-triage-empty">
              {lane === 'all' && hasInfraAlert ? (
                <>
                  <ExclamationCircleOutlined
                    style={{ fontSize: 34, color: 'var(--keel-amber)' }}
                    aria-hidden="true"
                  />
                  <div className="keel-triage-empty-title">当前无待拍板或异常工作项</div>
                  <div className="keel-triage-empty-desc">
                    工单队列已清空，但上方存在宿主或守护进程阻断项，建议先前往总览完成排查。
                  </div>
                </>
              ) : (
                <>
                  <CheckCircleOutlined
                    style={{ fontSize: 34, color: 'var(--keel-emerald)' }}
                    aria-hidden="true"
                  />
                  <div className="keel-triage-empty-title">
                    {lane === 'all' ? '全量流水线无人值守正常推进中' : '该分类下暂无待处理工作项'}
                  </div>
                  <div className="keel-triage-empty-desc">
                    {lane === 'all'
                      ? '当前零红线、零待拍板、零异常阻断，系统将持续自动推进。'
                      : '可切换其他分诊泳道查看或返回工作台。'}
                  </div>
                </>
              )}
            </div>
          ) : (
            <div className="keel-triage-list">
              {visibleEntries.map(
                ({ item, lane: itemLane, badgeLabel, badgeColor, reasonText }) => {
                  const ticketTaskId = item.ticket_task_id
                  const relTime = fmtCompactRelative(item.updated_at)
                  return (
                    <div
                      key={item.id}
                      className={`keel-triage-row lane-${itemLane}`}
                      data-testid={`triage-row-${item.shortRef}`}
                    >
                      <div className="keel-triage-row-main">
                        <div className="keel-triage-row-head">
                          <Tag color={badgeColor} style={{ margin: 0, fontWeight: 600 }}>
                            {badgeLabel}
                          </Tag>
                          <span className="keel-triage-repo">{shortRepoTitle(item.repo)}</span>
                          <strong className="keel-issue-ref">{item.shortRef}</strong>
                          <span className="keel-triage-title">{item.title}</span>
                          {item.pr_number != null && (
                            <span className="keel-inline-chip pr tabular">
                              <BranchesOutlined /> PR #{item.pr_number}
                            </span>
                          )}
                          {relTime ? (
                            <span className="keel-triage-time tabular">{relTime}</span>
                          ) : null}
                        </div>
                        <div className="keel-triage-reason">{reasonText}</div>
                      </div>

                      <Space size={8} wrap className="keel-triage-actions">
                        {item.pr_url ? (
                          <a
                            href={item.pr_url}
                            target="_blank"
                            rel="noreferrer"
                            className="keel-btn-ghost-link"
                          >
                            查看 PR
                          </a>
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
                            重检 CI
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
                              ? '立即裁决'
                              : '进入工作台排查'}
                          <RightOutlined style={{ fontSize: 10 }} />
                        </Button>
                      </Space>
                    </div>
                  )
                },
              )}
            </div>
          )}
        </div>
      </div>
    </main>
  )
}
