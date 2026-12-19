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
import { Alert, Button, Card, Empty, message, Space, Table, Tag, Tooltip, Typography } from 'antd'
import { useMemo, useState } from 'react'
import { postAction } from '../api.js'
import type { ConsoleMeta, DoctorReportResponse, WorkerHealthItem, WorkItem } from '../types.js'
import { deriveExternalIssueUrl, shortRepoTitle } from '../utils/format.js'
import {
  humanizeStatusPrefix,
  workerComponentLabel,
  workerHealthStatusLabel,
} from '../utils/statusText.js'
import { fmtCompactRelative } from '../utils/statusTransitions.js'
import { buildTriageEntries, type TriageEntry, type TriageLane } from '../utils/triage.js'
import {
  isWorkItemCompleted,
  recordHasUncertainGateway,
  recordNeedsHuman,
  statusDisplayLabel,
} from '../utils/workItems.js'

interface TriageInboxViewProps {
  readonly items: readonly WorkItem[]
  readonly meta: ConsoleMeta | null
  readonly doctor: DoctorReportResponse | null
  readonly serviceHealth?: readonly WorkerHealthItem[]
  readonly resolvedInSession?: readonly WorkItem[]
  readonly lane?: TriageLane
  readonly onChangeLane?: (lane: TriageLane) => void
  readonly onClearResolvedInSession?: () => void
  readonly onOpenDecisionsDrawer?: (repoId?: string) => void
  readonly onSelectItem: (item: WorkItem) => void
  readonly onOpenWorkspace?: () => void
  readonly onOpenOverview: () => void
  readonly onActionSuccess: () => void
}

export function TriageInboxView({
  items,
  meta,
  doctor,
  serviceHealth = [],
  resolvedInSession = [],
  lane: controlledLane,
  onChangeLane,
  onClearResolvedInSession,
  onOpenDecisionsDrawer,
  onSelectItem,
  onOpenWorkspace,
  onOpenOverview,
  onActionSuccess,
}: TriageInboxViewProps) {
  const [localLane, setLocalLane] = useState<TriageLane>('all')
  const lane = controlledLane ?? localLane
  const setLane = (next: TriageLane) => {
    if (onChangeLane) onChangeLane(next)
    else setLocalLane(next)
  }

  const [busyByTask, setBusyByTask] = useState<Readonly<Record<string, string>>>({})
  const [expandedRowKeys, setExpandedRowKeys] = useState<readonly React.Key[]>([])
  const [errorFeedback, setErrorFeedback] = useState<string | null>(null)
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

  const hasHumanDecisions = useMemo(() => items.some(recordNeedsHuman), [items])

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
    payload: Record<string, unknown> = {},
  ) => {
    const actionKey = `${ticketTaskId}:${endpoint}`
    setBusyByTask((prev) => ({ ...prev, [ticketTaskId]: actionKey }))
    setErrorFeedback(null)
    try {
      const result = await postAction<{
        ok?: boolean
        error?: string
        summary?: string
        worked?: boolean
        outcome_tone?: 'success' | 'info' | 'warning'
        result?: { readonly kind?: string } | null
        message?: string
      }>(`/api/tickets/${encodeURIComponent(ticketTaskId)}/${endpoint}`, payload)
      if (endpoint === 'supervise' && result.worked === false) {
        msgApi.info(result.message ?? '当前未发现可自动救援的停滞或异常，请打开详情排查')
      } else {
        const feedback = result.summary ?? result.message ?? successMsg
        const tone =
          result.outcome_tone ??
          (result.result?.kind &&
          ['budget_exhausted', 'escalated', 'isolated', 'rejected'].includes(result.result.kind)
            ? 'warning'
            : result.result?.kind === 'cooldown'
              ? 'info'
              : 'success')
        if (tone === 'warning') msgApi.warning(feedback)
        else if (tone === 'info') msgApi.info(feedback)
        else msgApi.success(feedback)
      }
      onActionSuccess()
    } catch (err) {
      const errText = humanizeStatusPrefix(err instanceof Error ? err.message : '操作失败')
      setErrorFeedback(errText)
      msgApi.error(errText)
    } finally {
      setBusyByTask((prev) => {
        if (!(ticketTaskId in prev)) return prev
        const next = { ...prev }
        delete next[ticketTaskId]
        return next
      })
    }
  }

  const toggleGroupExpand = (rowKey: React.Key) => {
    setExpandedRowKeys((prev) =>
      prev.includes(rowKey) ? prev.filter((k) => k !== rowKey) : [...prev, rowKey],
    )
  }

  const hasInfraAlert = Boolean((doctor && !doctor.ok) || unhealthyWorkers.length > 0)

  return (
    <main
      className="keel-scroll-page keel-view-enter"
      data-testid="triage-inbox-view"
      aria-label="拍板中心"
    >
      {contextHolder}
      <div className="keel-page-inner">
        <div className="keel-page-head">
          <div>
            <h1 className="keel-page-title">拍板中心</h1>
            <div className="keel-page-sub">
              只列出需要你拍板、命中安全红线或运行异常的任务，其余任务均在后台自动推进
            </div>
          </div>
          <Space size={10} style={{ fontSize: 11.5, color: 'var(--keel-ink-3)' }}>
            {onOpenDecisionsDrawer ? (
              <Button size="small" onClick={() => onOpenDecisionsDrawer()}>
                项目决定
              </Button>
            ) : null}
            {hasHumanDecisions && (
              <span>
                <Typography.Text keyboard>N</Typography.Text> 跳下一待拍板
              </span>
            )}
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
                            `${workerComponentLabel(w.name)}（${workerHealthStatusLabel(w.status, w.stale)}${w.last_error ? `：${humanizeStatusPrefix(w.last_error)}` : ''}）`,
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
                label: '待你确认',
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
                onClick={() => {
                  setLane(card.key)
                  setErrorFeedback(null)
                }}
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

        {errorFeedback && (
          <Alert
            type="error"
            showIcon
            closable
            onClose={() => setErrorFeedback(null)}
            title={errorFeedback}
          />
        )}

        {resolvedInSession.length > 0 && (
          <Card
            size="small"
            data-testid="triage-resolved-in-session"
            title={`本次已处理结论（${resolvedInSession.length}）`}
            extra={
              onClearResolvedInSession ? (
                <Button
                  type="link"
                  size="small"
                  style={{ padding: 0, height: 'auto', fontSize: 12 }}
                  onClick={onClearResolvedInSession}
                >
                  清空记录
                </Button>
              ) : null
            }
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {resolvedInSession.map((item) => {
                const isCancelled = item.status === 'CANCELLED'
                const isFailed = item.status === 'FAILED' || item.status === 'PR_CHECKS_FAILED'
                const isPaused = item.status === 'PAUSED'
                const isDone = isWorkItemCompleted(item)
                const issueHref = deriveExternalIssueUrl(
                  item.repo,
                  item.external_issue ?? item.workflow_external_issue,
                  item.repo_provider,
                )
                const tagColor = isCancelled
                  ? 'default'
                  : isFailed
                    ? 'error'
                    : isPaused
                      ? 'warning'
                      : isDone
                        ? 'green'
                        : 'processing'
                const tagText = isCancelled
                  ? '已停止执行'
                  : isFailed
                    ? '已转入失败态'
                    : isPaused
                      ? '已暂停'
                      : isDone
                        ? '已采纳并完成交付'
                        : '已采纳·自动续跑中'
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
                      <Tag color={tagColor} className="keel-compact-tag">
                        {tagText}
                      </Tag>
                      <strong>{item.shortRef || item.title}</strong>
                      <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
                        {item.title}（{statusDisplayLabel(item, meta)}）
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
                      当前无待拍板或异常任务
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
                        : counts.all > 0
                          ? `其他分类仍有 ${counts.all} 项待处理任务。`
                          : '暂无待处理任务。'}
                    </div>
                    <Space size={8} style={{ marginTop: 12 }}>
                      {lane !== 'all' && counts.all > 0 ? (
                        <Button size="small" type="primary" onClick={() => setLane('all')}>
                          查看全部待处理（{counts.all}）
                        </Button>
                      ) : null}
                      {onOpenWorkspace ? (
                        <Button size="small" onClick={onOpenWorkspace}>
                          前往工作台
                        </Button>
                      ) : null}
                    </Space>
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
              expandable={{
                expandRowByClick: true,
                expandedRowKeys,
                onExpandedRowsChange: (keys) => setExpandedRowKeys([...keys]),
              }}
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
                  title: '仓库 / 任务与阻断原因',
                  key: 'workitem',
                  render: (_v, r) => (
                    <div
                      style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 260 }}
                    >
                      <Space size={6} wrap>
                        <span className="keel-meta-pill">{shortRepoTitle(r.item.repo)}</span>
                        <strong className="mono" style={{ fontSize: 12 }}>
                          {r.children ? `${r.children.length} 项同源待拍板` : r.item.shortRef}
                        </strong>
                        <span style={{ fontWeight: 550, color: 'var(--keel-ink)' }}>
                          {r.children ? '点击展开逐项处理' : r.item.title}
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
                                ? '默认建议'
                                : '天问推荐'
                            const whyLine =
                              member.why_ai_cannot_proceed &&
                              member.why_ai_cannot_proceed !== r.reasonText ? (
                                <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                                  需人工原因：{humanizeStatusPrefix(member.why_ai_cannot_proceed)}
                                </Typography.Text>
                              ) : null
                            if (member.recommended_option_id === null) {
                              return (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                                  <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
                                    暂无默认建议，请打开详情查看影响后自行选择
                                  </Typography.Text>
                                  {whyLine}
                                </div>
                              )
                            }
                            return (
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                                <div style={{ fontSize: 11.5, color: 'var(--keel-ink-2)' }}>
                                  <Tag color="green" className="keel-compact-tag">
                                    {sourceLabel}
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
                              需人工原因：{humanizeStatusPrefix(card.why_ai_cannot_proceed)}
                            </Typography.Text>
                          ) : null
                        if (!rec) return cardWhyLine
                        if (rec.status === 'divergent') {
                          return (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                              <div style={{ fontSize: 11.5, color: 'var(--keel-ink-2)' }}>
                                <Tag color="warning" className="keel-compact-tag">
                                  建议存在分歧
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
                                  一致建议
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
                        <Typography.Text type="secondary" style={{ fontSize: 11 }}>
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
                  width: 260,
                  align: 'right',
                  render: (_v, r) => {
                    if (r.children) {
                      const groupKey = r.item.owner_decision_card?.dedup_key ?? r.item.id
                      const isExpanded = expandedRowKeys.includes(groupKey)
                      return (
                        <Button
                          size="small"
                          onClick={(e) => {
                            e.stopPropagation()
                            toggleGroupExpand(groupKey)
                          }}
                        >
                          {isExpanded ? '收起' : `展开 ${r.children.length} 项`}
                        </Button>
                      )
                    }
                    const { item, lane: itemLane } = r
                    const ticketTaskId = item.ticket_task_id
                    const activeRowBusy = ticketTaskId ? busyByTask[ticketTaskId] : undefined
                    const rowDisabled = Boolean(activeRowBusy)
                    const showReconcilePr =
                      Boolean(ticketTaskId) &&
                      (item.can_reconcile_pr !== undefined
                        ? item.can_reconcile_pr
                        : recordHasUncertainGateway(item) ||
                          (Boolean(item.pr_url) && item.status === 'PAUSED'))
                    const showReobserveChecks =
                      Boolean(ticketTaskId) &&
                      (item.can_reobserve_checks !== undefined
                        ? item.can_reobserve_checks
                        : item.status === 'PR_CHECKS_FAILED')
                    const showSupervise =
                      Boolean(ticketTaskId) &&
                      (item.can_supervise !== undefined
                        ? item.can_supervise
                        : itemLane === 'anomaly' ||
                          item.status === 'PAUSED' ||
                          item.status === 'PR_CHECKS_FAILED')
                    return (
                      <Space size={5} wrap style={{ justifyContent: 'flex-end' }}>
                        {item.pr_url ? (
                          <Button
                            size="small"
                            href={item.pr_url}
                            target="_blank"
                            rel="noreferrer"
                            onClick={(e) => e.stopPropagation()}
                          >
                            查看 PR
                          </Button>
                        ) : null}
                        {ticketTaskId && showReconcilePr ? (
                          <Tooltip title="只读查询 GitHub PR 最新状态，不会改动当前任务">
                            <Button
                              size="small"
                              icon={<SyncOutlined />}
                              loading={activeRowBusy === `${ticketTaskId}:reconcile-pr`}
                              disabled={rowDisabled}
                              onClick={(e) => {
                                e.stopPropagation()
                                void handleQuickAction(
                                  ticketTaskId,
                                  'reconcile-pr',
                                  '已完成远端 PR 状态核对',
                                )
                              }}
                            >
                              核对远端 PR
                            </Button>
                          </Tooltip>
                        ) : null}
                        {ticketTaskId && showReobserveChecks ? (
                          <Tooltip title="重新拉取该 PR 最新提交的远端 CI 检查结果">
                            <Button
                              size="small"
                              icon={<ReloadOutlined />}
                              loading={activeRowBusy === `${ticketTaskId}:reobserve-checks`}
                              disabled={rowDisabled}
                              onClick={(e) => {
                                e.stopPropagation()
                                void handleQuickAction(
                                  ticketTaskId,
                                  'reobserve-checks',
                                  '已发起重新读取远端 CI 检查状态，请稍候查看最新结果',
                                  {
                                    ...(item.check_target_id
                                      ? { target_id: item.check_target_id }
                                      : {}),
                                    ...(item.check_head_sha
                                      ? { head_sha: item.check_head_sha }
                                      : {}),
                                  },
                                )
                              }}
                            >
                              重新检查 CI
                            </Button>
                          </Tooltip>
                        ) : null}
                        {ticketTaskId && showSupervise ? (
                          <Tooltip title="触发天问自动诊断卡住或异常原因，并在安全范围内尝试恢复">
                            <Button
                              size="small"
                              icon={<RobotOutlined />}
                              loading={activeRowBusy === `${ticketTaskId}:supervise`}
                              disabled={rowDisabled}
                              onClick={(e) => {
                                e.stopPropagation()
                                void handleQuickAction(
                                  ticketTaskId,
                                  'supervise',
                                  '已完成天问诊断与恢复动作',
                                )
                              }}
                            >
                              天问诊断救援
                            </Button>
                          </Tooltip>
                        ) : null}
                        <Button
                          type={
                            itemLane === 'redline' || itemLane === 'human' ? 'primary' : 'default'
                          }
                          danger={itemLane === 'redline'}
                          size="small"
                          onClick={(e) => {
                            e.stopPropagation()
                            onSelectItem(item)
                          }}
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
