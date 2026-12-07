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
import { type KeyboardEvent, useMemo, useState } from 'react'
import { postAction } from '../api.js'
import type {
  ConsoleMeta,
  WorkflowDetailResponse,
  WorkflowNodeSummary,
  WorkflowRecord,
} from '../types.js'
import { extractIssueRefNumber, fmtTime, shortId, shortSha } from '../utils/format.js'
import type { StageReceipt } from '../utils/stageReceipt.js'
import {
  antdTagColor,
  humanStatusLabel,
  type StatusTone,
  statusToneOf,
} from '../utils/statusText.js'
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

interface DagPositionedNode {
  readonly key: string
  readonly node: WorkflowNodeSummary
  readonly refLabel: string
  readonly title: string
  readonly fullTitle: string
  readonly statusLabel: string
  readonly tone: StatusTone
  readonly x: number
  readonly y: number
}

interface DagEdge {
  readonly id: string
  readonly fromX: number
  readonly fromY: number
  readonly toX: number
  readonly toY: number
  readonly done: boolean
}

const DAG_NODE_W = 264
const DAG_NODE_H = 74
const DAG_COL_GAP = 68
const DAG_ROW_GAP = 20
const DAG_PAD_X = 20
const DAG_PAD_Y = 20

function truncateText(text: string, maxChars: number): string {
  const chars = Array.from(text.trim())
  if (chars.length <= maxChars) return text.trim()
  return `${chars.slice(0, maxChars - 1).join('')}…`
}

function WorkflowDagGraph({
  nodes,
  workflowCompletionTarget,
  meta,
  onOpenTicket,
}: {
  readonly nodes: readonly WorkflowNodeSummary[]
  readonly workflowCompletionTarget?: string | null | undefined
  readonly meta: ConsoleMeta | null
  readonly onOpenTicket: (ticketTaskId: string) => void
}) {
  const layout = useMemo(() => {
    const byKey = new Map<string, WorkflowNodeSummary>()
    nodes.forEach((n, idx) => {
      const k = n.node_key ?? n.ticket_id ?? n.id ?? `node-${idx}`
      byKey.set(k, n)
    })

    const depthMemo = new Map<string, number>()
    const visiting = new Set<string>()
    const depthOf = (k: string): number => {
      const cached = depthMemo.get(k)
      if (cached !== undefined) return cached
      if (visiting.has(k)) return 0
      visiting.add(k)
      const node = byKey.get(k)
      let maxParent = -1
      for (const dep of node?.depends_on ?? []) {
        if (byKey.has(dep)) {
          maxParent = Math.max(maxParent, depthOf(dep))
        }
      }
      visiting.delete(k)
      const d = maxParent + 1
      depthMemo.set(k, d)
      return d
    }

    const columns = new Map<number, Array<{ key: string; node: WorkflowNodeSummary }>>()
    let maxDepth = 0
    for (const [k, n] of byKey.entries()) {
      const d = depthOf(k)
      maxDepth = Math.max(maxDepth, d)
      const col = columns.get(d)
      if (col) col.push({ key: k, node: n })
      else columns.set(d, [{ key: k, node: n }])
    }

    let maxRows = 1
    for (const col of columns.values()) {
      maxRows = Math.max(maxRows, col.length)
    }

    const totalHeight =
      DAG_PAD_Y * 2 + maxRows * DAG_NODE_H + Math.max(0, maxRows - 1) * DAG_ROW_GAP
    const totalWidth =
      DAG_PAD_X * 2 + (maxDepth + 1) * DAG_NODE_W + Math.max(0, maxDepth) * DAG_COL_GAP

    const positioned = new Map<string, DagPositionedNode>()
    for (let colIdx = 0; colIdx <= maxDepth; colIdx += 1) {
      const col = columns.get(colIdx) ?? []
      const colContentH = col.length * DAG_NODE_H + Math.max(0, col.length - 1) * DAG_ROW_GAP
      const startY = Math.round((totalHeight - colContentH) / 2)
      const x = DAG_PAD_X + colIdx * (DAG_NODE_W + DAG_COL_GAP)
      col.forEach(({ key, node }, rowIdx) => {
        const st = node.ticket_status ?? node.status ?? 'PENDING'
        const ct = node.ticket_completion_target ?? workflowCompletionTarget ?? null
        const tone = statusToneOf(st, {
          needsHuman: node.decision_status === 'WAITING_HUMAN',
          decisionStatus: node.decision_status ?? null,
          completionTarget: ct,
        })
        const statusLabel = humanStatusLabel(st, meta, {
          completionTarget: ct,
          decisionStatus: node.decision_status ?? null,
        })
        const rawTitle = node.ticket_title
          ? workflowDisplayTitle(node.ticket_title, node.ticket_title)
          : (node.ticket_id ?? key)
        positioned.set(key, {
          key,
          node,
          refLabel: nodeRef(node),
          title: truncateText(rawTitle, 22),
          fullTitle: rawTitle,
          statusLabel,
          tone,
          x,
          y: startY + rowIdx * (DAG_NODE_H + DAG_ROW_GAP),
        })
      })
    }

    const edges: DagEdge[] = []
    for (const target of positioned.values()) {
      for (const dep of target.node.depends_on ?? []) {
        const source = positioned.get(dep)
        if (!source) continue
        edges.push({
          id: `${source.key}->${target.key}`,
          fromX: source.x + DAG_NODE_W,
          fromY: source.y + DAG_NODE_H / 2,
          toX: target.x,
          toY: target.y + DAG_NODE_H / 2,
          done: source.tone === 'done',
        })
      }
    }

    return {
      width: totalWidth,
      height: totalHeight,
      nodes: [...positioned.values()],
      edges,
    }
  }, [nodes, workflowCompletionTarget, meta])

  return (
    <div className="keel-dag-scroll" data-testid="workflow-dag-graph">
      <svg
        width={layout.width}
        height={layout.height}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        role="img"
        aria-label="工作流子任务拓扑依赖图"
      >
        <defs>
          <marker
            id="keel-dag-arrow"
            viewBox="0 0 8 8"
            refX="7"
            refY="4"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--keel-ink-3)" />
          </marker>
          <marker
            id="keel-dag-arrow-done"
            viewBox="0 0 8 8"
            refX="7"
            refY="4"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--keel-emerald)" />
          </marker>
        </defs>

        {layout.edges.map((edge) => {
          const midX = Math.round((edge.fromX + edge.toX) / 2)
          const d = `M ${edge.fromX} ${edge.fromY} C ${midX} ${edge.fromY}, ${midX} ${edge.toY}, ${edge.toX} ${edge.toY}`
          return (
            <path
              key={edge.id}
              d={d}
              fill="none"
              stroke={edge.done ? 'var(--keel-emerald)' : 'var(--keel-border)'}
              strokeWidth={1.75}
              markerEnd={edge.done ? 'url(#keel-dag-arrow-done)' : 'url(#keel-dag-arrow)'}
            />
          )
        })}

        {layout.nodes.map((item) => {
          const ticketTaskId = item.node.ticket_task_id
          const clickable = Boolean(ticketTaskId)
          const prNum = item.node.pr_number
          return (
            <g
              key={item.key}
              transform={`translate(${item.x}, ${item.y})`}
              className={`keel-dag-node tone-${item.tone}${clickable ? ' clickable' : ''}`}
              {...(clickable
                ? {
                    role: 'button',
                    tabIndex: 0,
                    onClick: () => {
                      if (ticketTaskId) onOpenTicket(ticketTaskId)
                    },
                    onKeyDown: (e: KeyboardEvent<SVGGElement>) => {
                      if ((e.key === 'Enter' || e.key === ' ') && ticketTaskId) {
                        e.preventDefault()
                        onOpenTicket(ticketTaskId)
                      }
                    },
                  }
                : {})}
            >
              <title>
                {item.refLabel} · {item.fullTitle}（{item.statusLabel}）
              </title>
              <rect
                width={DAG_NODE_W}
                height={DAG_NODE_H}
                rx={10}
                ry={10}
                className="keel-dag-rect"
              />
              <circle cx={16} cy={23} r={4.5} className="keel-dag-dot" />
              <text x={27} y={27} className="keel-dag-ref">
                {item.refLabel}
              </text>
              <text x={DAG_NODE_W - 12} y={26} textAnchor="end" className="keel-dag-status">
                {prNum != null ? `PR #${prNum} · ${item.statusLabel}` : item.statusLabel}
              </text>
              <text x={16} y={52} className="keel-dag-title">
                {item.title}
              </text>
            </g>
          )
        })}
      </svg>
    </div>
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
    <main className="keel-page-scroll keel-view-enter" aria-label="工作流编排">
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

            {nodes.length > 0 && (
              <Card size="small" title={`拓扑执行图 (${nodes.length} 节点)`}>
                <WorkflowDagGraph
                  nodes={nodes}
                  workflowCompletionTarget={wf.completion_target}
                  meta={meta}
                  onOpenTicket={onOpenTicket}
                />
              </Card>
            )}

            <Card size="small" title={`拆分子任务 (${nodes.length})`}>
              <Table
                size="small"
                pagination={false}
                scroll={{ x: 920 }}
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
                    width: 82,
                    render: (_v, r) => <span style={{ fontWeight: 600 }}>{nodeRef(r)}</span>,
                  },
                  {
                    title: '任务标题',
                    key: 'ticket',
                    render: (_v, r) => (
                      <div style={{ wordBreak: 'break-word' }}>
                        <strong style={{ marginRight: 6 }}>{r.ticket_id}</strong>
                        <span>
                          {r.ticket_title
                            ? workflowDisplayTitle(r.ticket_title, r.ticket_title)
                            : ''}
                        </span>
                      </div>
                    ),
                  },
                  {
                    title: '状态',
                    key: 'status',
                    width: 96,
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
                    title: 'PR / CI',
                    key: 'pr',
                    width: 108,
                    render: (_v, r) => {
                      if (r.pr_number == null) {
                        return <span style={{ color: 'var(--keel-ink-3)' }}>—</span>
                      }
                      const inner = (
                        <span className="keel-inline-chip pr tabular">
                          PR #{r.pr_number}
                          {r.check_status === 'READY'
                            ? ' · 通过'
                            : r.check_status === 'FAILED'
                              ? ' · 失败'
                              : r.check_status
                                ? ' · 检查中'
                                : ''}
                        </span>
                      )
                      return r.pr_url ? (
                        <a
                          href={r.pr_url}
                          target="_blank"
                          rel="noreferrer"
                          onClick={(e) => e.stopPropagation()}
                          style={{ textDecoration: 'none' }}
                        >
                          {inner}
                        </a>
                      ) : (
                        inner
                      )
                    },
                  },
                  {
                    title: '当前阶段',
                    dataIndex: 'current_stage',
                    width: 84,
                    render: (v: string | null) => workflowStageLabel(v),
                  },
                  {
                    title: '最新进展',
                    key: 'receipt',
                    width: 210,
                    render: (_v, r) => <ReceiptCell receipt={nodeStageReceipt(r, evidence)} />,
                  },
                  {
                    title: '前置依赖',
                    dataIndex: 'depends_on',
                    width: 84,
                    render: (deps: readonly string[] | undefined) => {
                      const labels = dependencyLabels(deps, nodes)
                      return labels.length > 0 ? labels.join('、') : '无'
                    },
                  },
                  {
                    title: '操作',
                    key: 'action',
                    width: 100,
                    fixed: 'right',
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
    </main>
  )
}
