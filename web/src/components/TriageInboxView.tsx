import {
  AlertOutlined,
  BranchesOutlined,
  CheckCircleOutlined,
  ClockCircleOutlined,
  ExclamationCircleOutlined,
  ExportOutlined,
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
import { deriveExternalIssueUrl, shortRepoTitle } from '../utils/format.js'
import { workerComponentLabel, workerHealthStatusLabel } from '../utils/statusText.js'
import { fmtCompactRelative } from '../utils/statusTransitions.js'
import { buildTriageEntries, type TriageEntry, type TriageLane } from '../utils/triage.js'
import { recordHasUncertainGateway } from '../utils/workItems.js'

interface TriageInboxViewProps {
  readonly items: readonly WorkItem[]
  readonly meta: ConsoleMeta | null
  readonly doctor: DoctorReportResponse | null
  readonly serviceHealth?: readonly WorkerHealthItem[]
  readonly resolvedInSession?: readonly WorkItem[]
  readonly onOpenDecisionsDrawer?: (repoId?: string) => void
  readonly onSelectItem: (item: WorkItem) => void
  readonly onOpenOverview: () => void
  readonly onActionSuccess: () => void
}

export function TriageInboxView({
  items,
  meta,
  doctor,
  serviceHealth = [],
  resolvedInSession = [],
  onOpenDecisionsDrawer,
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

  const entries = useMemo(() => buildTriageEntries(items, meta), [items, meta])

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
      const result = await postAction<{ ok?: boolean; error?: string; summary?: string }>(
        `/api/tickets/${encodeURIComponent(ticketTaskId)}/${endpoint}`,
        {},
      )
      const feedback = endpoint === 'reconcile-pr' ? (result.summary ?? successMsg) : successMsg
      setActionFeedback({ kind: 'success', text: feedback })
      msgApi.success(feedback)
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
            {onOpenDecisionsDrawer ? (
              <Button size="small" onClick={() => onOpenDecisionsDrawer()}>
                项目决定台账
              </Button>
            ) : null}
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

        {resolvedInSession.length > 0 && (
          <Card
            size="small"
            data-testid="triage-resolved-in-session"
            title={`本次已处理结论（${resolvedInSession.length}）`}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {resolvedInSession.map((item) => {
                const isCancelled = item.status === 'CANCELLED'
                const isDone = item.status === 'DONE' || item.status === 'PR_READY'
                const issueHref = deriveExternalIssueUrl(
                  item.repo,
                  item.external_issue ?? item.workflow_external_issue,
                  item.repo_provider,
                )
                return (
                  <div
                    key={item.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      flexWrap: 'wrap',
                      fontSize: 12,
                    }}
                  >
                    <Space size={6} wrap>
                      <Tag
                        color={isCancelled ? 'default' : isDone ? 'green' : 'processing'}
                        className="keel-compact-tag"
                      >
                        {isCancelled
                          ? '已停止执行'
                          : isDone
                            ? '已采纳并完成交付'
                            : '已采纳·自动续跑中'}
                      </Tag>
                      <strong>{item.shortRef || item.title}</strong>
                      <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
                        {item.title}（{item.status}）
                      </Typography.Text>
                    </Space>
                    <Space size={6}>
                      {issueHref ? (
                        <Button
                          size="small"
                          icon={<ExportOutlined />}
                          href={issueHref}
                          target="_blank"
                          rel="noreferrer"
                        >
                          返回原单
                        </Button>
                      ) : null}
                      {item.pr_url ? (
                        <Button size="small" href={item.pr_url} target="_blank" rel="noreferrer">
                          查看 PR
                        </Button>
                      ) : null}
                      <Button size="small" onClick={() => onSelectItem(item)}>
                        查看详情
                      </Button>
                    </Space>
                  </div>
                )
              })}
            </div>
          </Card>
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
              rowKey={(record) =>
                record.children && record.item.owner_decision_card
                  ? record.item.owner_decision_card.dedup_key
                  : record.item.id
              }
              expandable={{ expandRowByClick: true }}
              locale={{ expand: '展开待决请求', collapse: '收起待决请求' }}
              dataSource={visibleEntries}
              onRow={(record) =>
                ({
                  'data-testid': record.children
                    ? 'triage-decision-group'
                    : `triage-row-${record.item.shortRef}`,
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
                          {r.children ? `${r.children.length} 个待决请求` : r.item.shortRef}
                        </strong>
                        <span style={{ fontWeight: 550, color: 'var(--keel-ink)' }}>
                          {r.children ? '逐项拍板' : r.item.title}
                        </span>
                        {!r.children && r.item.pr_number != null && (
                          <span className="keel-mono-chip">
                            <BranchesOutlined />
                            <span>PR #{r.item.pr_number}</span>
                          </span>
                        )}
                      </Space>
                      <div style={{ fontSize: 11.5, color: 'var(--keel-ink-3)' }}>
                        {r.reasonText}
                      </div>
                      {(() => {
                        const card = r.item.owner_decision_card
                        if (!card) return null
                        if (!r.children && r.item.ticket_task_id) {
                          const member = card.affected_tasks.find(
                            (m) => m.task_id === r.item.ticket_task_id,
                          )
                          if (member && member.recommended_option_id !== undefined) {
                            const sourceLabel =
                              member.recommendation_source === 'request_suggested'
                                ? '请求预设'
                                : '天问提案'
                            const whyLine =
                              member.why_ai_cannot_proceed &&
                              member.why_ai_cannot_proceed !== r.reasonText ? (
                                <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                                  需人工原因：{member.why_ai_cannot_proceed}
                                </Typography.Text>
                              ) : null
                            if (member.recommended_option_id === null) {
                              return (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                                  <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
                                    当前请求暂无推荐选项，请根据影响自行选择
                                  </Typography.Text>
                                  {whyLine}
                                </div>
                              )
                            }
                            return (
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                                <div style={{ fontSize: 11.5, color: 'var(--keel-ink-2)' }}>
                                  <Tag color="green" className="keel-compact-tag">
                                    推荐 [{member.recommended_option_id}] · {sourceLabel}
                                  </Tag>
                                  <span>
                                    {member.recommended_option_text ?? member.recommended_option_id}
                                  </span>
                                  {member.recommendation_rationale ? (
                                    <span style={{ color: 'var(--keel-ink-3)' }}>
                                      {' '}
                                      · 依据：{member.recommendation_rationale}
                                    </span>
                                  ) : null}
                                </div>
                                {whyLine}
                              </div>
                            )
                          }
                        }
                        const rec = card.recommendation
                        const cardWhyLine =
                          card.why_ai_cannot_proceed &&
                          card.why_ai_cannot_proceed !== r.reasonText ? (
                            <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                              需人工原因：{card.why_ai_cannot_proceed}
                            </Typography.Text>
                          ) : null
                        if (!rec) return cardWhyLine
                        if (rec.status === 'divergent') {
                          return (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                              <div style={{ fontSize: 11.5, color: 'var(--keel-ink-2)' }}>
                                <Tag color="warning" className="keel-compact-tag">
                                  建议分歧
                                </Tag>
                                <span>{rec.summary}</span>
                              </div>
                              {rec.opinions.map((op) => (
                                <Typography.Text
                                  key={op.option_id}
                                  type="secondary"
                                  style={{ fontSize: 11 }}
                                >
                                  · {op.summary}
                                </Typography.Text>
                              ))}
                              {cardWhyLine}
                            </div>
                          )
                        }
                        if (rec.status === 'partial') {
                          return (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                              <div style={{ fontSize: 11.5, color: 'var(--keel-ink-2)' }}>
                                <Tag color="processing" className="keel-compact-tag">
                                  部分有建议
                                </Tag>
                                <span>{rec.summary}</span>
                              </div>
                              {rec.opinions.map((op) => (
                                <Typography.Text
                                  key={op.option_id}
                                  type="secondary"
                                  style={{ fontSize: 11 }}
                                >
                                  · {op.summary}
                                </Typography.Text>
                              ))}
                              {cardWhyLine}
                            </div>
                          )
                        }
                        if (rec.status === 'consensus' && rec.option_id) {
                          const rationales = rec.opinions[0]?.rationales ?? []
                          return (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                              <div style={{ fontSize: 11.5, color: 'var(--keel-ink-2)' }}>
                                <Tag color="green" className="keel-compact-tag">
                                  一致建议 [{rec.option_id}]
                                </Tag>
                                <span>{rec.option_text ?? rec.summary}</span>
                                {rationales.length > 0 ? (
                                  <span style={{ color: 'var(--keel-ink-3)' }}>
                                    {' '}
                                    · 依据：{rationales.join('；')}
                                  </span>
                                ) : null}
                              </div>
                              {cardWhyLine}
                            </div>
                          )
                        }
                        return (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                            <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
                              暂无默认建议（{rec.summary}）
                            </Typography.Text>
                            {cardWhyLine}
                          </div>
                        )
                      })()}
                      {Boolean(r.item.owner_decision_card?.root_cause?.matched_rules?.length) && (
                        <Typography.Text type="secondary">
                          命中规则：
                          {r.item.owner_decision_card?.root_cause?.matched_rules?.join('，')}
                        </Typography.Text>
                      )}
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
                    if (r.children) return null
                    const { item, lane: itemLane } = r
                    const ticketTaskId = item.ticket_task_id
                    return (
                      <Space size={5} wrap style={{ justifyContent: 'flex-end' }}>
                        {item.pr_url ? (
                          <Button size="small" href={item.pr_url} target="_blank" rel="noreferrer">
                            查看 PR
                          </Button>
                        ) : null}
                        {ticketTaskId &&
                        (recordHasUncertainGateway(item) ||
                          (item.pr_url && item.status === 'WAITING_HUMAN')) ? (
                          <Button
                            size="small"
                            icon={<SyncOutlined />}
                            loading={busyId === `${ticketTaskId}:reconcile-pr`}
                            onClick={() =>
                              void handleQuickAction(
                                ticketTaskId,
                                'reconcile-pr',
                                '已核对远端 PR，未改变 Keel 的工单状态。',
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
