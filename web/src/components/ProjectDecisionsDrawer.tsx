import { ReloadOutlined, StopOutlined } from '@ant-design/icons'
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Drawer,
  Empty,
  Input,
  Popconfirm,
  Select,
  Skeleton,
  Space,
  Tag,
  Typography,
} from 'antd'
import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchJSON, postAction } from '../api.js'
import type { ProjectDecisionDetailItem, RepoDecisionsResponse, RepoRecord } from '../types.js'
import { fmtTime, shortRepoTitle } from '../utils/format.js'
import {
  actionCategoryLabel,
  decisionDispositionLabel,
  decisionKindLabel,
  environmentLabel,
  humanStatusLabel,
  reversibilityLabel,
} from '../utils/statusText.js'

const QUICK_REVOKE_REASONS = ['需求变化', '策略调整', '仅限历史任务'] as const

interface ProjectDecisionsDrawerProps {
  readonly open: boolean
  readonly repos: readonly RepoRecord[]
  readonly repoId: string | null
  readonly onChangeRepo: (repoId: string) => void
  readonly onClose: () => void
  readonly onJumpToTaskId?: (taskId: string) => void
  readonly onDecisionMutated?: () => void
}

const STATUS_META: Record<
  ProjectDecisionDetailItem['status'],
  { readonly label: string; readonly color: string }
> = {
  active: { label: '生效中', color: 'green' },
  revoked: { label: '已撤销', color: 'error' },
  superseded: { label: '已被替代', color: 'default' },
  expired: { label: '已过期', color: 'warning' },
}

export function ProjectDecisionsDrawer({
  open,
  repos,
  repoId,
  onChangeRepo,
  onClose,
  onJumpToTaskId,
  onDecisionMutated,
}: ProjectDecisionsDrawerProps) {
  const [decisions, setDecisions] = useState<readonly ProjectDecisionDetailItem[]>([])
  const [loading, setLoading] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [activeOnly, setActiveOnly] = useState(true)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null)
  const [revokeReasonById, setRevokeReasonById] = useState<Record<string, string>>({})
  const [revokeErrorById, setRevokeErrorById] = useState<Record<string, string>>({})
  const [actionFeedback, setActionFeedback] = useState<{
    readonly kind: 'success' | 'error'
    readonly text: string
  } | null>(null)
  const loadSeqRef = useRef(0)

  const effectiveRepoId = repoId ?? repos[0]?.id ?? null
  const activeContextRef = useRef({ repoId: effectiveRepoId, activeOnly, open })
  activeContextRef.current = { repoId: effectiveRepoId, activeOnly, open }

  const loadDecisions = useCallback(async () => {
    const seq = ++loadSeqRef.current
    const reqRepoId = effectiveRepoId
    const reqActiveOnly = activeOnly
    if (!reqRepoId) {
      setDecisions([])
      setLoading(false)
      return
    }
    setLoading(true)
    setErrorText(null)
    try {
      const url = `/api/repos/${encodeURIComponent(reqRepoId)}/decisions${
        reqActiveOnly ? '?activeOnly=1' : ''
      }`
      const res = await fetchJSON<RepoDecisionsResponse>(url)
      if (
        seq !== loadSeqRef.current ||
        activeContextRef.current.repoId !== reqRepoId ||
        activeContextRef.current.activeOnly !== reqActiveOnly
      ) {
        return
      }
      setDecisions(res.decisions ?? [])
    } catch (err) {
      if (
        seq !== loadSeqRef.current ||
        activeContextRef.current.repoId !== reqRepoId ||
        activeContextRef.current.activeOnly !== reqActiveOnly
      ) {
        return
      }
      setErrorText(err instanceof Error ? err.message : '加载项目决定台账失败')
    } finally {
      if (seq === loadSeqRef.current) setLoading(false)
    }
  }, [effectiveRepoId, activeOnly])

  useEffect(() => {
    if (!open) {
      setActionFeedback(null)
      setConfirmRevokeId(null)
      setRevokeErrorById({})
      return
    }
    void loadDecisions()
  }, [open, loadDecisions])

  const [prevRepoId, setPrevRepoId] = useState<string | null>(effectiveRepoId)
  if (prevRepoId !== effectiveRepoId) {
    setPrevRepoId(effectiveRepoId)
    // 切换仓库立即清空旧仓库列表与反馈，避免跨仓误读
    setDecisions([])
    setErrorText(null)
    setActionFeedback(null)
    setConfirmRevokeId(null)
    setRevokeErrorById({})
  }

  const requestRevokeConfirm = (decisionId: string) => {
    const reason = (revokeReasonById[decisionId] ?? '').trim()
    if (!reason) {
      setRevokeErrorById((prev) => ({
        ...prev,
        [decisionId]: '撤销前请先填写撤销理由',
      }))
      setConfirmRevokeId(null)
      return
    }
    setRevokeErrorById((prev) => {
      if (!(decisionId in prev)) return prev
      const next = { ...prev }
      delete next[decisionId]
      return next
    })
    setConfirmRevokeId(decisionId)
  }

  const handleRevoke = async (decisionId: string) => {
    const targetRepoId = effectiveRepoId
    if (!targetRepoId) return
    const reason = (revokeReasonById[decisionId] ?? '').trim()
    if (!reason) {
      setRevokeErrorById((prev) => ({
        ...prev,
        [decisionId]: '撤销前请先填写撤销理由',
      }))
      setConfirmRevokeId(null)
      return
    }
    setConfirmRevokeId(null)
    setRevokingId(decisionId)
    setActionFeedback(null)
    try {
      await postAction(
        `/api/repos/${encodeURIComponent(targetRepoId)}/decisions/${encodeURIComponent(decisionId)}/revoke`,
        { reason },
      )
      setRevokeReasonById((prev) => {
        const next = { ...prev }
        delete next[decisionId]
        return next
      })
      setRevokeErrorById((prev) => {
        if (!(decisionId in prev)) return prev
        const next = { ...prev }
        delete next[decisionId]
        return next
      })
      onDecisionMutated?.()
      // 若用户在异步请求期间已切到其他仓库或关闭抽屉，不再用旧仓库闭包污染当前视图
      if (activeContextRef.current.repoId === targetRepoId && activeContextRef.current.open) {
        setActionFeedback({ kind: 'success', text: '已撤销该项目决定，后续同类请求不再沿用。' })
        await loadDecisions()
      }
    } catch (err) {
      if (activeContextRef.current.repoId === targetRepoId && activeContextRef.current.open) {
        setActionFeedback({
          kind: 'error',
          text: err instanceof Error ? err.message : '撤销失败，请稍后重试',
        })
      }
    } finally {
      setRevokingId((curr) => (curr === decisionId ? null : curr))
    }
  }

  return (
    <Drawer
      title="项目决定台账（同范围已确认规则）"
      open={open}
      onClose={onClose}
      size="large"
      data-testid="project-decisions-drawer"
      extra={
        <Space size={8}>
          <Checkbox
            checked={activeOnly}
            onChange={(e) => setActiveOnly(e.target.checked)}
            style={{ fontSize: 12 }}
          >
            仅看生效中
          </Checkbox>
          <Button
            size="small"
            icon={<ReloadOutlined />}
            loading={loading}
            onClick={() => void loadDecisions()}
          >
            刷新
          </Button>
        </Space>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {repos.length > 1 && (
          <Space size={8} wrap>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              所属仓库：
            </Typography.Text>
            <Select
              size="small"
              style={{ minWidth: 260 }}
              value={effectiveRepoId ?? undefined}
              onChange={(val) => {
                if (val) onChangeRepo(val)
              }}
              options={repos.map((r) => ({
                value: r.id,
                label: shortRepoTitle(r.repo) || r.repo,
              }))}
            />
          </Space>
        )}

        {actionFeedback ? (
          <Alert
            type={actionFeedback.kind}
            showIcon
            title={actionFeedback.text}
            closable
            onClose={() => setActionFeedback(null)}
          />
        ) : null}

        {errorText ? (
          <Alert type="error" showIcon title="加载失败" description={errorText} />
        ) : loading && decisions.length === 0 ? (
          <Card size="small">
            <Skeleton active paragraph={{ rows: 3 }} />
          </Card>
        ) : decisions.length === 0 ? (
          <Empty
            description={
              activeOnly
                ? '当前仓库暂无生效中的项目决定；可取消勾选「仅看生效中」查看历史记录'
                : '当前仓库尚无已确认的项目决定'
            }
          />
        ) : (
          decisions.map((item) => {
            const st = STATUS_META[item.status]
            const d = item.decision
            const isExclude = item.polarity === 'exclude'
            const reasonValue = revokeReasonById[d.id] ?? ''
            const inlineError = revokeErrorById[d.id]
            const targetOptionLabel = item.target_option_text || d.selected_option_id
            return (
              <Card
                key={d.id}
                size="small"
                data-testid={`project-decision-card-${d.id}`}
                title={
                  <Space size={6} wrap>
                    <Tag color={st.color} className="keel-compact-tag">
                      {st.label}
                    </Tag>
                    <Tag color={isExclude ? 'warning' : 'processing'} className="keel-compact-tag">
                      {isExclude ? '排除项' : '正向沿用'}
                    </Tag>
                    <span style={{ fontWeight: 600, fontSize: 12.5 }}>{d.statement}</span>
                  </Space>
                }
                extra={
                  item.citing_resolutions.length > 0 ? (
                    <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                      已沿用 {item.citing_resolutions.length} 次
                    </Typography.Text>
                  ) : null
                }
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 }}>
                  <div>
                    <strong>{isExclude ? '排除选项：' : '生效选择：'}</strong>
                    <span>{targetOptionLabel}</span>
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                    <Tag className="keel-compact-tag">
                      类型：{d.scope.decision_kinds.map((k) => decisionKindLabel(k)).join('、')}
                    </Tag>
                    <Tag className="keel-compact-tag">
                      动作：{d.scope.actions.map((a) => actionCategoryLabel(a)).join('、')}
                    </Tag>
                    <Tag className="keel-compact-tag">
                      环境：{d.scope.environments.map((e) => environmentLabel(e)).join('、')}
                    </Tag>
                    <Tag className="keel-compact-tag">
                      可逆性：
                      {d.scope.reversibilities.map((r) => reversibilityLabel(r)).join('、')}
                    </Tag>
                    {d.scope.resource_selectors.length > 0 && (
                      <Tag className="keel-compact-tag">
                        资源：{d.scope.resource_selectors.join(', ')}
                      </Tag>
                    )}
                  </div>

                  <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
                    创建人：{d.created_by} · 生效时间：{fmtTime(d.valid_from)}
                    {d.valid_until ? ` ～ ${fmtTime(d.valid_until)}` : '（长期有效）'}
                    {' · 规则键：'}
                    <span className="mono">
                      {d.decision_key} (v{d.version})
                    </span>
                  </Typography.Text>

                  {item.source_trace.question ? (
                    <Space size={6} wrap style={{ fontSize: 11.5 }}>
                      <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
                        来源问题
                        {item.source_trace.ticket_id ? `（${item.source_trace.ticket_id}）` : ''}：
                        {item.source_trace.question}
                      </Typography.Text>
                      {item.source_trace.ticket_task_id && onJumpToTaskId ? (
                        <Button
                          size="small"
                          type="link"
                          style={{ padding: 0, height: 'auto', fontSize: 11.5 }}
                          onClick={() => {
                            onClose()
                            onJumpToTaskId(item.source_trace.ticket_task_id as string)
                          }}
                        >
                          查看来源任务
                        </Button>
                      ) : null}
                    </Space>
                  ) : null}

                  {d.revoked_at ? (
                    <Alert
                      type="warning"
                      showIcon
                      title={`已由 ${d.revoked_by ?? '负责人'} 于 ${fmtTime(d.revoked_at)} 撤销`}
                      description={d.revocation_reason ?? '未记录撤销原因'}
                    />
                  ) : null}

                  {item.citing_resolutions.length > 0 ? (
                    <div
                      style={{
                        borderTop: '1px dashed var(--keel-border-soft)',
                        paddingTop: 6,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 3,
                      }}
                    >
                      <Typography.Text strong style={{ fontSize: 11.5 }}>
                        后续引用记录（{item.citing_resolutions.length}）：
                      </Typography.Text>
                      {item.citing_resolutions.map((cit) => (
                        <div
                          key={cit.resolution_id}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 6,
                            flexWrap: 'wrap',
                            fontSize: 11.5,
                          }}
                        >
                          <Tag className="keel-compact-tag">
                            {decisionDispositionLabel(cit.disposition)}
                          </Tag>
                          <span>
                            {cit.ticket_id ?? cit.request_id.slice(0, 8)}（第 {cit.request_revision}{' '}
                            版）
                            {cit.answer ? ` → ${cit.answer}` : ''}
                          </span>
                          {cit.task_status ? (
                            <Tag color="default" className="keel-compact-tag">
                              {humanStatusLabel(cit.task_status)}
                            </Tag>
                          ) : null}
                          {cit.ticket_task_id && onJumpToTaskId ? (
                            <Button
                              size="small"
                              type="link"
                              style={{ padding: 0, height: 'auto', fontSize: 11.5 }}
                              onClick={() => {
                                onClose()
                                onJumpToTaskId(cit.ticket_task_id as string)
                              }}
                            >
                              查看引用任务
                            </Button>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  ) : null}

                  {item.status === 'active' ? (
                    <div
                      style={{
                        borderTop: '1px dashed var(--keel-border-soft)',
                        paddingTop: 6,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                      }}
                    >
                      <Space size={4} wrap>
                        <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                          常用理由：
                        </Typography.Text>
                        {QUICK_REVOKE_REASONS.map((preset) => (
                          <Button
                            key={preset}
                            size="small"
                            type="text"
                            style={{ fontSize: 11, height: 20, paddingInline: 6 }}
                            disabled={revokingId === d.id}
                            onClick={() => {
                              setRevokeReasonById((prev) => ({ ...prev, [d.id]: preset }))
                              setRevokeErrorById((prev) => {
                                if (!(d.id in prev)) return prev
                                const next = { ...prev }
                                delete next[d.id]
                                return next
                              })
                            }}
                          >
                            {preset}
                          </Button>
                        ))}
                      </Space>
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                        <Input
                          size="small"
                          status={inlineError ? 'error' : ''}
                          placeholder="输入撤销理由（例如：需求变更，不再沿用此偏好）…"
                          value={reasonValue}
                          disabled={revokingId === d.id}
                          onPressEnter={() => requestRevokeConfirm(d.id)}
                          onChange={(e) => {
                            const val = e.target.value
                            setRevokeReasonById((prev) => ({
                              ...prev,
                              [d.id]: val,
                            }))
                            if (val.trim()) {
                              setRevokeErrorById((prev) => {
                                if (!(d.id in prev)) return prev
                                const next = { ...prev }
                                delete next[d.id]
                                return next
                              })
                            }
                          }}
                        />
                        <Popconfirm
                          open={confirmRevokeId === d.id}
                          onOpenChange={(nextOpen) => {
                            if (!nextOpen) setConfirmRevokeId(null)
                          }}
                          title="确认撤销该项目决定？"
                          description="撤销后后续同类任务将重新向你确认，不再自动沿用此规则。"
                          okText="确认撤销"
                          cancelText="先不撤销"
                          okButtonProps={{ danger: true, loading: revokingId === d.id }}
                          placement="topRight"
                          onConfirm={() => void handleRevoke(d.id)}
                        >
                          <Button
                            size="small"
                            danger
                            icon={<StopOutlined />}
                            loading={revokingId === d.id}
                            onClick={() => requestRevokeConfirm(d.id)}
                          >
                            撤销决定
                          </Button>
                        </Popconfirm>
                      </div>
                      {inlineError ? (
                        <div style={{ fontSize: 11.5, color: 'var(--keel-red-ink)' }}>
                          {inlineError}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </Card>
            )
          })
        )}
      </div>
    </Drawer>
  )
}
