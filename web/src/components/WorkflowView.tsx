import { BranchesOutlined } from '@ant-design/icons'
import { Alert, Button, Card, Empty, Select, Space, Table, Tag } from 'antd'
import type { ConsoleMeta, WorkflowDetailResponse, WorkflowRecord } from '../types.js'
import { fmtTime, shortId, shortSha } from '../utils/format.js'
import { managedFallbackLabel } from '../utils/workItems.js'

interface WorkflowViewProps {
  readonly workflows: readonly WorkflowRecord[]
  readonly selectedWorkflowId: string | null
  readonly detail: WorkflowDetailResponse | null
  readonly meta: ConsoleMeta | null
  readonly error: string
  readonly onSelectWorkflow: (id: string) => void
  readonly onOpenTicket: (ticketTaskId: string) => void
}

export function WorkflowView({
  workflows,
  selectedWorkflowId,
  detail,
  meta,
  error,
  onSelectWorkflow,
  onOpenTicket,
}: WorkflowViewProps) {
  const wf = detail?.workflow
  const nodes = detail?.nodes ?? []
  const evidence = detail?.evidence ?? []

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
              <BranchesOutlined style={{ marginRight: 8, color: 'var(--keel-emerald)' }} />
              托管工作流图谱
            </h1>
            <div style={{ color: 'var(--keel-ink-3)', fontSize: 12.5, marginTop: 4 }}>
              projection=jstack-managed-v1 · 只读 DAG 与阶段证据
            </div>
          </div>

          <Select
            style={{ minWidth: 320 }}
            value={selectedWorkflowId ?? undefined}
            placeholder="选择托管工作流"
            onChange={(val) => {
              if (val) onSelectWorkflow(val)
            }}
            options={workflows.map((w) => ({
              value: w.id,
              label: `${shortId(w.id)} · ${w.request ?? '未命名工作流'} (${w.status})`,
            }))}
          />
        </div>

        {error && <Alert type="error" showIcon title={error} />}

        {!wf ? (
          <Card>
            <Empty description="请选择或创建一个托管工作流" />
          </Card>
        ) : (
          <>
            <Card
              size="small"
              title={`工作流 ${shortId(wf.id)} · ${wf.request ?? ''}`}
              extra={
                <Tag
                  color={
                    wf.status === 'DONE' ? 'success' : wf.status === 'FAILED' ? 'error' : 'green'
                  }
                >
                  {meta?.managedStatusLabels?.[wf.status] ?? managedFallbackLabel(wf.status)}
                </Tag>
              }
            >
              <Space wrap size={16} style={{ fontSize: 13 }}>
                <span>
                  图版本：
                  <strong className="mono">
                    v{detail?.graph?.version ?? wf.current_graph_version ?? 0}
                  </strong>
                </span>
                <span>
                  交付目标：
                  <strong className="mono">{wf.completion_target ?? 'branch_ready'}</strong>
                </span>
                <span>
                  基准提交：<code className="mono">{shortSha(wf.baseline_commit)}</code>
                </span>
                <span>
                  最近更新：<span>{fmtTime(wf.updated_at)}</span>
                </span>
              </Space>
            </Card>

            <Card size="small" title={`依赖图节点 (${nodes.length})`}>
              <Table
                size="small"
                pagination={false}
                rowKey={(r) => r.id ?? r.node_key ?? r.ticket_id ?? Math.random().toString()}
                dataSource={[...nodes]}
                columns={[
                  {
                    title: 'node_key',
                    dataIndex: 'node_key',
                    render: (v: string) => <code className="mono">{v}</code>,
                  },
                  {
                    title: 'Ticket',
                    key: 'ticket',
                    render: (_v, r) => (
                      <div>
                        <strong>{r.ticket_id}</strong> {r.ticket_title}
                      </div>
                    ),
                  },
                  {
                    title: '状态',
                    key: 'status',
                    render: (_v, r) => {
                      const st = r.ticket_status ?? r.status ?? 'PENDING'
                      return (
                        <Tag
                          color={
                            st === 'WAITING_HUMAN' ? 'warning' : st === 'FAILED' ? 'error' : 'green'
                          }
                        >
                          {meta?.managedStatusLabels?.[st] ?? managedFallbackLabel(st)}
                        </Tag>
                      )
                    },
                  },
                  {
                    title: '当前阶段',
                    dataIndex: 'current_stage',
                    render: (v: string | null) => (v ? <code className="mono">{v}</code> : '—'),
                  },
                  {
                    title: '依赖',
                    dataIndex: 'depends_on',
                    render: (deps: readonly string[] | undefined) =>
                      deps && deps.length > 0 ? deps.join(', ') : '无',
                  },
                  {
                    title: '操作',
                    key: 'action',
                    render: (_v, r) =>
                      r.ticket_task_id ? (
                        <Button
                          type="link"
                          size="small"
                          onClick={() => onOpenTicket(r.ticket_task_id ?? '')}
                        >
                          打开三栏工作台
                        </Button>
                      ) : (
                        <span style={{ color: 'var(--keel-ink-3)' }}>尚未物化</span>
                      ),
                  },
                ]}
              />
            </Card>

            <Card size="small" title={`阶段证据 (${evidence.length})`}>
              <Table
                size="small"
                pagination={false}
                rowKey={(r) => String(r.id ?? Math.random())}
                dataSource={[...evidence]}
                columns={[
                  {
                    title: 'stage',
                    dataIndex: 'stage',
                    render: (v: string) => <code className="mono">{v}</code>,
                  },
                  { title: 'status', dataIndex: 'status', render: (v: string) => <Tag>{v}</Tag> },
                  {
                    title: 'input_commit',
                    dataIndex: 'input_commit',
                    render: (v: string) => <code className="mono">{shortSha(v)}</code>,
                  },
                  {
                    title: 'target_digest',
                    dataIndex: 'target_digest',
                    render: (v: string) => (
                      <code className="mono">{String(v ?? '').slice(0, 12)}</code>
                    ),
                  },
                ]}
              />
            </Card>
          </>
        )}
      </div>
    </div>
  )
}
