import { ReloadOutlined, StopOutlined } from '@ant-design/icons'
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Drawer,
  Empty,
  Input,
  Select,
  Space,
  Tag,
  Typography,
} from 'antd'
import { useCallback, useEffect, useState } from 'react'
import { fetchJSON, postAction } from '../api.js'
import type { ProjectDecisionDetailItem, RepoDecisionsResponse, RepoRecord } from '../types.js'
import { fmtClock, shortRepoTitle } from '../utils/format.js'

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
  const [activeOnly, setActiveOnly] = useState(false)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [revokeReasonById, setRevokeReasonById] = useState<Record<string, string>>({})
  const [actionFeedback, setActionFeedback] = useState<{
    readonly kind: 'success' | 'error'
    readonly text: string
  } | null>(null)

  const effectiveRepoId = repoId ?? repos[0]?.id ?? null

  const loadDecisions = useCallback(async () => {
    if (!effectiveRepoId) {
      setDecisions([])
      return
    }
    setLoading(true)
    setErrorText(null)
    try {
      const url = `/api/repos/${encodeURIComponent(effectiveRepoId)}/decisions${
        activeOnly ? '?activeOnly=1' : ''
      }`
      const res = await fetchJSON<RepoDecisionsResponse>(url)
      setDecisions(res.decisions ?? [])
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : '加载项目决定台账失败')
    } finally {
      setLoading(false)
    }
  }, [effectiveRepoId, activeOnly])

  useEffect(() => {
    if (!open) return
    void loadDecisions()
  }, [open, loadDecisions])

  const handleRevoke = async (decisionId: string) => {
    if (!effectiveRepoId) return
    const reason = (revokeReasonById[decisionId] ?? '').trim()
    if (!reason) {
      setActionFeedback({ kind: 'error', text: '撤销项目决定前必须填写撤销理由' })
      return
    }
    setRevokingId(decisionId)
    setActionFeedback(null)
    try {
      await postAction(
        `/api/repos/${encodeURIComponent(effectiveRepoId)}/decisions/${encodeURIComponent(decisionId)}/revoke`,
        { reason },
      )
      setRevokeReasonById((prev) => {
        const next = { ...prev }
        delete next[decisionId]
        return next
      })
      setActionFeedback({ kind: 'success', text: '已撤销该项目决定，后续同类请求不再沿用。' })
      await loadDecisions()
      onDecisionMutated?.()
    } catch (err) {
      setActionFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : '撤销失败',
      })
    } finally {
      setRevokingId(null)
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
        {repos.length > 0 && (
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
        ) : decisions.length === 0 ? (
          <Empty
            description={
              activeOnly ? '当前仓库暂无生效中的项目决定' : '当前仓库尚无已确认的项目决定'
            }
          />
        ) : (
          decisions.map((item) => {
            const st = STATUS_META[item.status]
            const d = item.decision
            const isExclude = item.polarity === 'exclude'
            const reasonValue = revokeReasonById[d.id] ?? ''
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
                    <Typography.Text code style={{ fontSize: 11.5 }}>
                      {d.decision_key} · v{d.version}
                    </Typography.Text>
                  </Space>
                }
                extra={
                  <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                    引用 {item.citing_resolutions.length} 次
                  </Typography.Text>
                }
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 }}>
                  <div>
                    <strong>所有者原话 / 决定声明：</strong>
                    <span>{d.statement}</span>
                  </div>
                  <div>
                    <strong>{isExclude ? '排除选项：' : '生效选择：'}</strong>
                    <span>
                      [{d.selected_option_id}] {item.target_option_text}
                    </span>
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                    <Tag className="keel-compact-tag">
                      类型：{d.scope.decision_kinds.join(', ')}
                    </Tag>
                    <Tag className="keel-compact-tag">动作：{d.scope.actions.join(', ')}</Tag>
                    <Tag className="keel-compact-tag">环境：{d.scope.environments.join(', ')}</Tag>
                    <Tag className="keel-compact-tag">
                      可逆性：{d.scope.reversibilities.join(', ')}
                    </Tag>
                    <Tag className="keel-compact-tag">
                      资源：{d.scope.resource_selectors.join(', ')}
                    </Tag>
                  </div>

                  <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
                    创建人：{d.created_by} · 生效时间：{fmtClock(d.valid_from)}
                    {d.valid_until ? ` ～ ${fmtClock(d.valid_until)}` : '（长期有效，未设到期）'}
                    {item.source_trace.request_id
                      ? ` · 来源请求 ${item.source_trace.request_id.slice(0, 8)}@r${item.source_trace.request_revision ?? 1}`
                      : d.source_ref
                        ? ` · 来源：${d.source_ref}`
                        : ''}
                  </Typography.Text>

                  {item.source_trace.question ? (
                    <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
                      原问题
                      {item.source_trace.ticket_id ? `（${item.source_trace.ticket_id}）` : ''}：
                      {item.source_trace.question}
                    </Typography.Text>
                  ) : null}

                  {d.revoked_at ? (
                    <Alert
                      type="warning"
                      showIcon
                      title={`已由 ${d.revoked_by ?? 'owner'} 于 ${fmtClock(d.revoked_at)} 撤销`}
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
                          <Tag className="keel-compact-tag">{cit.disposition}</Tag>
                          <span>
                            {cit.ticket_id ?? cit.request_id.slice(0, 8)}（r{cit.request_revision}）
                            {cit.answer ? ` → ${cit.answer}` : ''}
                          </span>
                          {cit.task_status ? (
                            <Tag color="default" className="keel-compact-tag">
                              {cit.task_status}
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
                        gap: 6,
                        alignItems: 'center',
                      }}
                    >
                      <Input
                        size="small"
                        placeholder="输入撤销理由（例如：需求变更，不再沿用此偏好）…"
                        value={reasonValue}
                        disabled={revokingId === d.id}
                        onChange={(e) =>
                          setRevokeReasonById((prev) => ({
                            ...prev,
                            [d.id]: e.target.value,
                          }))
                        }
                      />
                      <Button
                        size="small"
                        danger
                        icon={<StopOutlined />}
                        loading={revokingId === d.id}
                        onClick={() => void handleRevoke(d.id)}
                      >
                        撤销决定
                      </Button>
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
