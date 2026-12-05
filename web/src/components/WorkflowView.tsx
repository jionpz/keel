import { BranchesOutlined, ExportOutlined, ReloadOutlined } from '@ant-design/icons'
import {
  Alert,
  Button,
  Card,
  Collapse,
  Empty,
  Select,
  Skeleton,
  Space,
  Table,
  Tag,
  Tooltip,
} from 'antd'
import { useState } from 'react'
import { postAction } from '../api.js'
import type { ConsoleMeta, WorkflowDetailResponse, WorkflowRecord } from '../types.js'
import { extractIssueRefNumber, fmtTime, shortId, shortSha } from '../utils/format.js'
import type { StageReceipt } from '../utils/stageReceipt.js'
import { antdTagColor, humanStatusLabel, statusToneOf } from '../utils/statusText.js'
import { parseWorkflowRequest, workflowDisplayTitle } from '../utils/workflowRequest.js'
import {
  completionTargetLabel,
  dependencyLabels,
  evaluateWorkflowNodeRetry,
  evaluateWorkflowRetry,
  nodeStageReceipt,
  summarizeEvidenceByNode,
  workflowIssueRef,
  workflowOptionLabel,
  workflowShortTitle,
  workflowStageLabel,
} from '../utils/workflowView.js'
import { Disclosure } from './Disclosure.js'
import { MarkdownContent } from './MarkdownContent.js'

interface WorkflowViewProps {
  readonly workflows: readonly WorkflowRecord[]
  readonly selectedWorkflowId: string | null
  readonly detail: WorkflowDetailResponse | null
  readonly meta: ConsoleMeta | null
  readonly error: string
  readonly onSelectWorkflow: (id: string) => void
  readonly onOpenTicket: (ticketTaskId: string) => void
  readonly onActionSuccess?: (workflowId: string) => void
}

function nodeRef(node: {
  external_issue?: string | null
  ticket_id?: string
  node_key?: string
}): string {
  return (
    extractIssueRefNumber(node.external_issue ?? null) ??
    node.ticket_id ??
    shortId(node.node_key ?? '') ??
    '未命名子任务'
  )
}

function ReceiptCell({ receipt }: { readonly receipt: StageReceipt | null }) {
  if (!receipt) return <span style={{ color: 'var(--keel-ink-3)' }}>—</span>
  const factText = receipt.facts.map((fact) => `${fact.label} ${fact.value}`).join(' · ')
  const title = [
    receipt.title,
    receipt.claim,
    factText,
    receipt.next ? `下一步 ${receipt.next}` : null,
  ]
    .filter((part): part is string => Boolean(part))
    .join(' · ')
  return (
    <Tooltip title={title}>
      <span className="keel-node-receipt">
        {receipt.claim ? (
          <span className="keel-node-claim">{receipt.claim}</span>
        ) : (
          <span className="keel-node-claim">{receipt.title}</span>
        )}
        {factText ? <span className="keel-node-receipt-facts">{factText}</span> : null}
      </span>
    </Tooltip>
  )
}

export function WorkflowView({
  workflows,
  selectedWorkflowId,
  detail,
  meta,
  error,
  onSelectWorkflow,
  onOpenTicket,
  onActionSuccess,
}: WorkflowViewProps) {
  const [retryingState, setRetryingState] = useState<{
    workflowId: string
    key: string
  } | null>(null)
  const [retryFeedback, setRetryFeedback] = useState<{
    workflowId: string
    kind: 'success' | 'error'
    text: string
  } | null>(null)
  const wf = detail?.workflow
  const parsedWf = wf ? parseWorkflowRequest(wf.request, '未命名工作流') : null
  const nodes = detail?.nodes ?? []
  const evidence = detail?.evidence ?? []
  const evidenceSummary = summarizeEvidenceByNode(evidence, nodes)
  const graphVersion = wf ? Number(detail?.graph?.version ?? wf.current_graph_version ?? 0) : 0

  const workflowRetry = evaluateWorkflowRetry(wf, nodes)
  const activeRetryingKey = wf && retryingState?.workflowId === wf.id ? retryingState.key : null
  const activeRetryFeedback = wf && retryFeedback?.workflowId === wf.id ? retryFeedback : null

  const handleRetry = async (workflowId: string, nodeKey?: string) => {
    const key = nodeKey ? `node:${nodeKey}` : 'workflow'
    setRetryingState({ workflowId, key })
    setRetryFeedback((prev) => (prev?.workflowId === workflowId ? null : prev))
    try {
      await postAction(`/api/workflows/${encodeURIComponent(workflowId)}/retry`, {
        ...(nodeKey ? { node_key: nodeKey } : {}),
      })
      setRetryFeedback({
        workflowId,
        kind: 'success',
        text: nodeKey ? `子任务 ${nodeKey} 已加入重试队列` : '工作流已重新调度',
      })
      onActionSuccess?.(workflowId)
    } catch (err) {
      setRetryFeedback({
        workflowId,
        kind: 'error',
        text: err instanceof Error ? err.message : '重试失败',
      })
    } finally {
      setRetryingState((prev) =>
        prev?.workflowId === workflowId && prev.key === key ? null : prev,
      )
    }
  }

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
              <BranchesOutlined style={{ marginRight: 8, color: 'var(--keel-emerald)' }} />
              工作流编排
            </h1>
            <div style={{ color: 'var(--keel-ink-3)', fontSize: 12.5, marginTop: 4 }}>
              子任务依赖、阶段进展与验收记录
            </div>
          </div>

          <Select
            style={{ width: 'min(520px, 100%)' }}
            value={selectedWorkflowId ?? undefined}
            placeholder="选择工作流"
            onChange={(val) => {
              if (val) onSelectWorkflow(val)
            }}
            options={workflows.map((w) => ({
              value: w.id,
              label: (
                <span title={workflowDisplayTitle(w.request, '未命名工作流')}>
                  {workflowOptionLabel(w)}
                </span>
              ),
            }))}
          />
        </div>

        {error && <Alert type="error" showIcon title={error} />}
        {activeRetryFeedback && (
          <Alert
            type={activeRetryFeedback.kind}
            showIcon
            closable
            onClose={() => setRetryFeedback(null)}
            title={activeRetryFeedback.text}
          />
        )}

        {!wf ? (
          selectedWorkflowId && !error ? (
            <Card>
              <Skeleton active title={{ width: '40%' }} paragraph={{ rows: 4 }} />
            </Card>
          ) : (
            <Card>
              <Empty description="请选择或创建一个工作流" />
            </Card>
          )
        ) : (
          <div
            key={wf.id}
            className="keel-panel-enter"
            style={{ display: 'flex', flexDirection: 'column', gap: 20 }}
          >
            <Card
              size="small"
              title={
                <Tooltip title={parsedWf?.title ?? ''}>
                  <span>
                    工作流 {workflowIssueRef(wf)} · {workflowShortTitle(wf.request, 40)}
                  </span>
                </Tooltip>
              }
              extra={
                <Space size={8}>
                  {workflowRetry.canRetry ? (
                    <Button
                      size="small"
                      type="primary"
                      icon={<ReloadOutlined />}
                      loading={activeRetryingKey === 'workflow'}
                      disabled={activeRetryingKey !== null}
                      onClick={() => void handleRetry(wf.id)}
                    >
                      重试工作流
                    </Button>
                  ) : wf.status === 'PAUSED' && workflowRetry.blockReason ? (
                    <span style={{ color: 'var(--keel-ink-3)', fontSize: 12 }}>
                      {workflowRetry.blockReason}
                    </span>
                  ) : null}
                  <Tag color={antdTagColor(statusToneOf(wf.status))}>
                    {humanStatusLabel(wf.status, meta)}
                  </Tag>
                </Space>
              }
            >
              <Space wrap size={16} style={{ fontSize: 13 }}>
                <span>
                  计划版本：
                  <strong className="mono">
                    {graphVersion > 0 ? `v${graphVersion}` : '尚未生成'}
                  </strong>
                </span>
                <span>
                  交付目标：<strong>{completionTargetLabel(wf.completion_target)}</strong>
                </span>
                <span>
                  基准提交：<code className="mono">{shortSha(wf.baseline_commit)}</code>
                </span>
                <span>
                  最近更新：<span>{fmtTime(wf.updated_at ?? wf.activity_at)}</span>
                </span>
                {parsedWf?.sourceUrl ? (
                  <span>
                    原 Issue：
                    <a
                      href={parsedWf.sourceUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="keel-issue-source-link"
                    >
                      查看原 Issue <ExportOutlined />
                    </a>
                  </span>
                ) : null}
              </Space>
              {parsedWf?.body ? (
                <Disclosure className="keel-issue-body-disclosure" summary="查看 Issue / 需求内容">
                  <MarkdownContent content={parsedWf.body} />
                </Disclosure>
              ) : null}
            </Card>

            <Card size="small" title={`拆分子任务 (${nodes.length})`}>
              <Table
                size="small"
                pagination={false}
                scroll={{ x: 'max-content' }}
                rowKey={(r) => r.id ?? r.node_key ?? r.ticket_id ?? Math.random().toString()}
                dataSource={[...nodes]}
                onRow={(record) =>
                  record.ticket_task_id
                    ? {
                        className: 'keel-table-row-link',
                        onClick: () => {
                          if (record.ticket_task_id) onOpenTicket(record.ticket_task_id)
                        },
                      }
                    : {}
                }
                columns={[
                  {
                    title: '子任务',
                    key: 'node',
                    render: (_v, r) => <span style={{ fontWeight: 600 }}>{nodeRef(r)}</span>,
                  },
                  {
                    title: '任务标题',
                    key: 'ticket',
                    render: (_v, r) => (
                      <div>
                        <strong>{r.ticket_id}</strong>{' '}
                        {r.ticket_title ? workflowDisplayTitle(r.ticket_title, r.ticket_title) : ''}
                      </div>
                    ),
                  },
                  {
                    title: '状态',
                    key: 'status',
                    width: 108,
                    render: (_v, r) => {
                      const st = r.ticket_status ?? r.status ?? 'PENDING'
                      const completionTarget =
                        r.ticket_completion_target ?? wf.completion_target ?? null
                      const tone = statusToneOf(st, {
                        needsHuman: r.decision_status === 'WAITING_HUMAN',
                        decisionStatus: r.decision_status ?? null,
                        completionTarget,
                      })
                      return (
                        <Tag color={antdTagColor(tone)}>
                          {humanStatusLabel(st, meta, {
                            completionTarget,
                            decisionStatus: r.decision_status ?? null,
                          })}
                        </Tag>
                      )
                    },
                  },
                  {
                    title: '当前阶段',
                    dataIndex: 'current_stage',
                    width: 100,
                    render: (v: string | null) => workflowStageLabel(v),
                  },
                  {
                    title: '最新进展',
                    key: 'receipt',
                    width: 260,
                    render: (_v, r) => <ReceiptCell receipt={nodeStageReceipt(r, evidence)} />,
                  },
                  {
                    title: '前置依赖',
                    dataIndex: 'depends_on',
                    width: 90,
                    render: (deps: readonly string[] | undefined) => {
                      const labels = dependencyLabels(deps, nodes)
                      return labels.length > 0 ? labels.join('、') : '无'
                    },
                  },
                  {
                    title: '操作',
                    key: 'action',
                    render: (_v, r) => {
                      const nodeRetry = evaluateWorkflowNodeRetry(
                        r,
                        wf.status,
                        wf.completion_target,
                      )
                      return (
                        <Space size={4}>
                          {nodeRetry.canRetry && r.node_key ? (
                            <Button
                              size="small"
                              type="primary"
                              ghost
                              loading={activeRetryingKey === `node:${r.node_key}`}
                              disabled={activeRetryingKey !== null}
                              onClick={(e) => {
                                e.stopPropagation()
                                if (r.node_key) void handleRetry(wf.id, r.node_key)
                              }}
                            >
                              重试子任务
                            </Button>
                          ) : r.status === 'FAILED' &&
                            wf.status === 'PAUSED' &&
                            nodeRetry.blockReason ? (
                            <Tooltip title={nodeRetry.blockReason}>
                              <span style={{ color: 'var(--keel-ink-3)', fontSize: 12 }}>
                                不可自动重试
                              </span>
                            </Tooltip>
                          ) : null}
                          {r.ticket_task_id ? (
                            <Button
                              type="link"
                              size="small"
                              onClick={(e) => {
                                e.stopPropagation()
                                onOpenTicket(r.ticket_task_id ?? '')
                              }}
                            >
                              查看详情
                            </Button>
                          ) : (
                            <span style={{ color: 'var(--keel-ink-3)' }}>
                              待启动 · 等待自动创建子任务
                            </span>
                          )}
                        </Space>
                      )
                    },
                  },
                ]}
              />
            </Card>

            <Card
              size="small"
              title={`阶段验收记录 (${evidenceSummary.length} 个阶段 / ${evidence.length} 条)`}
            >
              {evidenceSummary.length === 0 ? (
                <Empty description="暂无阶段验收记录" image={Empty.PRESENTED_IMAGE_SIMPLE} />
              ) : (
                <Table
                  size="small"
                  pagination={false}
                  scroll={{ x: 'max-content' }}
                  rowKey={(r) => `${r.nodeId ?? 'none'}:${r.stage}`}
                  dataSource={evidenceSummary}
                  expandable={{
                    expandedRowRender: (row) => (
                      <Table
                        size="small"
                        pagination={false}
                        rowKey={(item) => item.id}
                        dataSource={[...row.items]}
                        columns={[
                          {
                            title: '状态',
                            key: 'status',
                            width: 100,
                            render: (_v, item) => (
                              <Tag
                                color={
                                  item.statusLabel === '有效'
                                    ? 'green'
                                    : item.statusLabel === '已失效'
                                      ? 'default'
                                      : 'warning'
                                }
                              >
                                {item.statusLabel}
                              </Tag>
                            ),
                          },
                          {
                            title: '时间',
                            key: 'time',
                            width: 160,
                            render: (_v, item) => (
                              <span className="tabular" style={{ fontSize: 12 }}>
                                {fmtTime(item.timeIso)}
                              </span>
                            ),
                          },
                          {
                            title: '技术详情',
                            key: 'tech',
                            render: (_v, item) => (
                              <Collapse
                                ghost
                                size="small"
                                items={[
                                  {
                                    key: 'raw',
                                    label: '查看原始字段',
                                    children: (
                                      <pre
                                        className="mono"
                                        style={{
                                          margin: 0,
                                          fontSize: 11,
                                          whiteSpace: 'pre-wrap',
                                          wordBreak: 'break-all',
                                        }}
                                      >
                                        {JSON.stringify(item.raw, null, 2)}
                                      </pre>
                                    ),
                                  },
                                ]}
                              />
                            ),
                          },
                        ]}
                      />
                    ),
                  }}
                  columns={[
                    {
                      title: '子任务',
                      dataIndex: 'nodeLabel',
                      width: 120,
                      render: (v: string | null) => v ?? '—',
                    },
                    {
                      title: '阶段',
                      dataIndex: 'label',
                      render: (v: string) => <strong>{v}</strong>,
                    },
                    { title: '有效记录', dataIndex: 'valid', width: 90 },
                    { title: '已失效', dataIndex: 'invalidated', width: 100 },
                    {
                      title: '最近提交',
                      dataIndex: 'latestCommit',
                      width: 130,
                      render: (v: string | null) =>
                        v ? <code className="mono">{shortSha(v)}</code> : '—',
                    },
                  ]}
                />
              )}
            </Card>

            <Collapse
              ghost
              size="small"
              items={[
                {
                  key: 'workflow-tech',
                  label: <span style={{ fontWeight: 600, fontSize: 13 }}>技术详情</span>,
                  children: (
                    <div
                      className="mono"
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                        fontSize: 11.5,
                        color: 'var(--keel-ink-3)',
                        wordBreak: 'break-all',
                      }}
                    >
                      <span>projection={detail.projection}</span>
                      <span>workflow_id={wf.id}</span>
                      <span>graph_status={detail.graph?.status ?? '—'}</span>
                      <span>graph_plan_digest={detail.graph?.plan_digest ?? '—'}</span>
                      <span>completion_target={wf.completion_target ?? 'branch_ready'}</span>
                      <span>baseline_commit={wf.baseline_commit ?? '—'}</span>
                    </div>
                  ),
                },
              ]}
            />
          </div>
        )}
      </div>
    </div>
  )
}
