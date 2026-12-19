import { BranchesOutlined, ExportOutlined, ReloadOutlined } from '@ant-design/icons'
import {
  Alert,
  Button,
  Card,
  Collapse,
  Descriptions,
  Empty,
  message,
  Select,
  Skeleton,
  Space,
  Table,
  Tag,
  Tooltip,
  Typography,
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

const DAG_NODE_W = 248
const DAG_NODE_H = 64
const DAG_COL_GAP = 60
const DAG_ROW_GAP = 16
const DAG_PAD_X = 18
const DAG_PAD_Y = 16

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
            <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--keel-done)" />
          </marker>
        </defs>

        {/* 仅保留依赖边作为 svg > path 直接子元素，确保拓扑连线语义纯净 */}
        {layout.edges.map((edge) => {
          const midX = Math.round((edge.fromX + edge.toX) / 2)
          const d = `M ${edge.fromX} ${edge.fromY} C ${midX} ${edge.fromY}, ${midX} ${edge.toY}, ${edge.toX} ${edge.toY}`
          return (
            <path
              key={edge.id}
              d={d}
              fill="none"
              stroke={edge.done ? 'var(--keel-done)' : 'var(--keel-border-strong)'}
              strokeWidth={1.6}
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
                rx={6}
                ry={6}
                className="keel-dag-rect"
              />
              <rect x={0} y={0} width={3.5} height={DAG_NODE_H} rx={2} className="keel-dag-spine" />
              <circle cx={15} cy={22} r={4} className="keel-dag-dot" />
              <text x={25} y={26} className="keel-dag-ref">
                {item.refLabel}
              </text>
              <text x={DAG_NODE_W - 11} y={25} textAnchor="end" className="keel-dag-status">
                {prNum != null ? `PR #${prNum} · ${item.statusLabel}` : item.statusLabel}
              </text>
              <text x={15} y={47} className="keel-dag-title">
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
      <div style={{ display: 'flex', flexDirection: 'column', gap: 1, maxWidth: 220 }}>
        <span
          style={{
            fontSize: 12,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {receipt.claim || receipt.title}
        </span>
        {factText ? (
          <span
            style={{
              fontSize: 11,
              color: 'var(--keel-ink-3)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {factText}
          </span>
        ) : null}
      </div>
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
  const [messageApi, contextHolder] = message.useMessage()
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

  const handleRetry = async (workflowId: string, nodeKey?: string, nodeLabel?: string) => {
    const key = nodeKey ? `node:${nodeKey}` : 'workflow'
    setRetryingState({ workflowId, key })
    setRetryFeedback((prev) => (prev?.workflowId === workflowId ? null : prev))
    try {
      const res = await postAction<{ summary?: string }>(
        `/api/workflows/${encodeURIComponent(workflowId)}/retry`,
        {
          ...(nodeKey ? { node_key: nodeKey } : {}),
        },
      )
      const text =
        res.summary?.trim() ||
        (nodeKey ? `子任务 ${nodeLabel ?? nodeKey} 已加入重试队列` : '工作流已重新调度')
      setRetryFeedback({
        workflowId,
        kind: 'success',
        text,
      })
      void messageApi.success(text)
      onActionSuccess?.(workflowId)
    } catch (err) {
      const text = err instanceof Error ? err.message : '重试失败，请稍后重试'
      setRetryFeedback({
        workflowId,
        kind: 'error',
        text,
      })
      void messageApi.error(text)
    } finally {
      setRetryingState((prev) =>
        prev?.workflowId === workflowId && prev.key === key ? null : prev,
      )
    }
  }

  return (
    <main className="keel-page-scroll keel-view-enter" aria-label="工作流编排">
      {contextHolder}
      <div className="keel-page-container">
        <div className="keel-page-head">
          <div>
            <h1 className="keel-page-title">
              <BranchesOutlined style={{ marginRight: 8, color: 'var(--keel-emerald)' }} />
              工作流编排
            </h1>
            <div className="keel-page-sub">子任务依赖、阶段进展与验收记录</div>
          </div>

          {workflows.length > 0 && (
            <Select
              size="small"
              showSearch
              optionFilterProp="searchText"
              style={{ width: 'min(480px, 100%)' }}
              value={selectedWorkflowId ?? undefined}
              placeholder="选择或搜索工作流"
              onChange={(val) => {
                if (val) onSelectWorkflow(val)
              }}
              options={workflows.map((w) => {
                const fullTitle = workflowDisplayTitle(w.request, '未命名工作流')
                const optLabel = workflowOptionLabel(w)
                return {
                  value: w.id,
                  searchText: `${optLabel} ${fullTitle}`,
                  label: <span title={fullTitle}>{optLabel}</span>,
                }
              })}
            />
          )}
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
            <Card size="small">
              <Skeleton active title={{ width: '40%' }} paragraph={{ rows: 4 }} />
            </Card>
          ) : (
            <Card size="small">
              <Empty
                description={
                  workflows.length === 0
                    ? '暂无工作流；给仓库 Issue 打上接单标签后会自动创建'
                    : '请选择一个工作流查看详情'
                }
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                styles={{ image: { height: 34, marginBottom: 6 } }}
              />
            </Card>
          )
        ) : (
          <div
            key={wf.id}
            className="keel-panel-enter"
            style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
          >
            <Card
              size="small"
              title={
                <Tooltip title={parsedWf?.title ?? ''}>
                  <span>
                    工作流 {workflowIssueRef(wf)} · {workflowShortTitle(wf.request, 44)}
                  </span>
                </Tooltip>
              }
              extra={
                <Space size={6}>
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
                    <span style={{ color: 'var(--keel-ink-3)', fontSize: 11.5 }}>
                      {workflowRetry.blockReason}
                    </span>
                  ) : null}
                  <Tag color={antdTagColor(statusToneOf(wf.status))} className="keel-compact-tag">
                    {humanStatusLabel(wf.status, meta)}
                  </Tag>
                </Space>
              }
            >
              <Descriptions
                size="small"
                column={{ xs: 1, sm: 2, md: 4 }}
                items={[
                  {
                    key: 'ver',
                    label: '计划版本',
                    children: (
                      <strong className="mono">
                        {graphVersion > 0 ? `v${graphVersion}` : '尚未生成'}
                      </strong>
                    ),
                  },
                  {
                    key: 'target',
                    label: '交付目标',
                    children: <strong>{completionTargetLabel(wf.completion_target)}</strong>,
                  },
                  {
                    key: 'base',
                    label: '基准提交',
                    children: wf.baseline_commit ? (
                      <Typography.Text
                        code
                        copyable={{ text: wf.baseline_commit }}
                        className="mono"
                        style={{ fontSize: 11 }}
                      >
                        {shortSha(wf.baseline_commit)}
                      </Typography.Text>
                    ) : (
                      '—'
                    ),
                  },
                  {
                    key: 'updated',
                    label: '最近更新',
                    children: (
                      <span className="tabular">{fmtTime(wf.updated_at ?? wf.activity_at)}</span>
                    ),
                  },
                  ...(parsedWf?.sourceUrl
                    ? [
                        {
                          key: 'source',
                          label: '原 Issue',
                          children: (
                            <Typography.Link
                              href={parsedWf.sourceUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              style={{ fontSize: 12 }}
                            >
                              查看原 Issue <ExportOutlined style={{ fontSize: 10 }} />
                            </Typography.Link>
                          ),
                        },
                      ]
                    : []),
                ]}
              />
              {parsedWf?.body ? (
                <Collapse
                  ghost
                  size="small"
                  style={{ marginTop: 6 }}
                  items={[
                    {
                      key: 'body',
                      label: (
                        <span style={{ fontSize: 12, color: 'var(--keel-ink-2)' }}>
                          查看 Issue / 需求内容
                        </span>
                      ),
                      children: <MarkdownContent content={parsedWf.body} />,
                    },
                  ]}
                />
              ) : null}
            </Card>

            {nodes.length > 1 && (
              <Card
                size="small"
                title={`子任务依赖图 (${nodes.length} 个子任务)`}
                extra={
                  <span style={{ fontSize: 11.5, color: 'var(--keel-ink-3)' }}>
                    点击子任务卡片可进入工作台
                  </span>
                }
              >
                <WorkflowDagGraph
                  nodes={nodes}
                  workflowCompletionTarget={wf.completion_target}
                  meta={meta}
                  onOpenTicket={onOpenTicket}
                />
              </Card>
            )}

            <Card
              size="small"
              title={`子任务列表 (${nodes.length})`}
              styles={{ body: { padding: 0 } }}
            >
              <Table
                size="small"
                pagination={false}
                scroll={{ x: 880 }}
                rowKey={(r) => r.id ?? r.node_key ?? r.ticket_id ?? r.ticket_task_id ?? 'node'}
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
                    width: 84,
                    render: (_v, r) => (
                      <span className="mono" style={{ fontWeight: 650 }}>
                        {nodeRef(r)}
                      </span>
                    ),
                  },
                  {
                    title: '任务标题',
                    key: 'ticket',
                    render: (_v, r) => {
                      const ref = nodeRef(r)
                      const showTicketId = Boolean(r.ticket_id && r.ticket_id !== ref)
                      return (
                        <div style={{ wordBreak: 'break-word' }}>
                          {showTicketId ? (
                            <strong className="mono" style={{ marginRight: 6 }}>
                              {r.ticket_id}
                            </strong>
                          ) : null}
                          <span>
                            {r.ticket_title
                              ? workflowDisplayTitle(r.ticket_title, r.ticket_title)
                              : ''}
                          </span>
                        </div>
                      )
                    },
                  },
                  {
                    title: '状态',
                    key: 'status',
                    width: 98,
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
                        <Tag color={antdTagColor(tone)} className="keel-compact-tag">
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
                    width: 118,
                    render: (_v, r) => {
                      if (r.pr_number == null) {
                        return <span style={{ color: 'var(--keel-ink-3)' }}>—</span>
                      }
                      const prDot =
                        r.check_status === 'READY'
                          ? 'var(--keel-success)'
                          : r.check_status === 'FAILED'
                            ? 'var(--keel-red)'
                            : r.check_status
                              ? 'var(--keel-amber)'
                              : 'var(--keel-ink-3)'
                      const inner = (
                        <span className="keel-mono-chip">
                          <span
                            style={{
                              width: 5,
                              height: 5,
                              borderRadius: '50%',
                              background: prDot,
                              flexShrink: 0,
                            }}
                            aria-hidden="true"
                          />
                          <span>
                            PR #{r.pr_number}
                            {r.check_status === 'READY'
                              ? ' · 通过'
                              : r.check_status === 'FAILED'
                                ? ' · 失败'
                                : r.check_status
                                  ? ' · 检查中'
                                  : ''}
                          </span>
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
                    width: 170,
                    render: (_v, r) => <ReceiptCell receipt={nodeStageReceipt(r, evidence)} />,
                  },
                  {
                    title: '前置依赖',
                    dataIndex: 'depends_on',
                    width: 150,
                    render: (deps: readonly string[] | undefined) => {
                      const labels = dependencyLabels(deps, nodes)
                      return labels.length > 0 ? labels.join('、') : '无'
                    },
                  },
                  {
                    title: '操作',
                    key: 'action',
                    width: 108,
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
                                if (r.node_key) void handleRetry(wf.id, r.node_key, nodeRef(r))
                              }}
                            >
                              重试子任务
                            </Button>
                          ) : r.status === 'FAILED' &&
                            wf.status === 'PAUSED' &&
                            nodeRetry.blockReason ? (
                            <Tooltip title={nodeRetry.blockReason}>
                              <span style={{ color: 'var(--keel-ink-3)', fontSize: 11 }}>
                                不可自动重试
                              </span>
                            </Tooltip>
                          ) : null}
                          {r.ticket_task_id ? (
                            <Button
                              type="link"
                              size="small"
                              style={{ paddingInline: 2 }}
                              onClick={(e) => {
                                e.stopPropagation()
                                onOpenTicket(r.ticket_task_id ?? '')
                              }}
                            >
                              查看详情
                            </Button>
                          ) : (
                            <span style={{ color: 'var(--keel-ink-3)', fontSize: 11 }}>待启动</span>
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
              title={`阶段执行记录 (${evidenceSummary.length} 个阶段 / ${evidence.length} 条)`}
              styles={{ body: { padding: evidenceSummary.length > 0 ? 0 : '16px 12px' } }}
            >
              {evidenceSummary.length === 0 ? (
                <Empty
                  description="暂无阶段执行记录"
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  styles={{ image: { height: 32, marginBottom: 6 } }}
                />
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
                            width: 90,
                            render: (_v, item) => (
                              <Tag
                                className="keel-compact-tag"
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
                            width: 150,
                            render: (_v, item) => (
                              <span className="tabular" style={{ fontSize: 11.5 }}>
                                {fmtTime(item.timeIso)}
                              </span>
                            ),
                          },
                          {
                            title: '结果摘要',
                            key: 'receipt',
                            width: 240,
                            render: (_v, item) => <ReceiptCell receipt={item.receipt} />,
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
                                      <pre className="keel-tech-raw">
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
                    {
                      title: (
                        <Tooltip title="任务返工或重新执行后，旧轮次记录会自动标为已失效">
                          <span>已失效</span>
                        </Tooltip>
                      ),
                      dataIndex: 'invalidated',
                      width: 90,
                    },
                    {
                      title: '最近提交',
                      dataIndex: 'latestCommit',
                      width: 120,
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
                  label: <span style={{ fontWeight: 600, fontSize: 12 }}>技术详情</span>,
                  children: (
                    <Descriptions
                      size="small"
                      column={{ xs: 1, sm: 2 }}
                      items={[
                        {
                          key: 'wfid',
                          label: '工作流 ID',
                          children: (
                            <Typography.Text code copyable={{ text: wf.id }} className="mono">
                              {wf.id}
                            </Typography.Text>
                          ),
                        },
                        {
                          key: 'gstatus',
                          label: '计划图状态',
                          children: (
                            <span>
                              {detail.graph?.status === 'COMMITTED'
                                ? '已确认生效'
                                : detail.graph?.status === 'SUPERSEDED'
                                  ? '已被新版本替代'
                                  : detail.graph?.status === 'DRAFT'
                                    ? '规划草稿'
                                    : (detail.graph?.status ?? '—')}
                            </span>
                          ),
                        },
                        {
                          key: 'digest',
                          label: '计划摘要指纹',
                          children: detail.graph?.plan_digest ? (
                            <Typography.Text
                              code
                              copyable={{ text: detail.graph.plan_digest }}
                              className="mono"
                            >
                              {shortSha(detail.graph.plan_digest)}
                            </Typography.Text>
                          ) : (
                            '—'
                          ),
                        },
                      ]}
                    />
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
