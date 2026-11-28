import { BranchesOutlined, FolderOutlined, SearchOutlined } from '@ant-design/icons'
import { Empty, Input, Modal, Tag } from 'antd'
import { useMemo, useState } from 'react'
import type { ConsoleMeta, ProjectGroup, WorkflowRecord, WorkItem } from '../types.js'
import { shortId, shortRepo } from '../utils/format.js'
import { recordNeedsHuman, statusDisplayLabel } from '../utils/workItems.js'

interface CommandPaletteProps {
  readonly open: boolean
  readonly onClose: () => void
  readonly items: readonly WorkItem[]
  readonly projects: readonly ProjectGroup[]
  readonly workflows: readonly WorkflowRecord[]
  readonly meta: ConsoleMeta | null
  readonly onSelectItem: (item: WorkItem) => void
  readonly onSelectProject: (repo: string) => void
  readonly onSelectWorkflow: (workflowId: string) => void
}

export function CommandPalette({
  open,
  onClose,
  items,
  projects,
  workflows,
  meta,
  onSelectItem,
  onSelectProject,
  onSelectWorkflow,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('')

  const q = query.trim().toLowerCase()

  const matchedItems = useMemo(() => {
    if (!q) return items.slice(0, 8)
    return items
      .filter((it) => {
        const hay = [
          it.title,
          it.shortRef,
          it.id,
          it.repo,
          it.work_branch ?? '',
          it.ticket_id ?? '',
          it.external_issue ?? '',
          it.status,
        ]
          .join(' ')
          .toLowerCase()
        return hay.includes(q)
      })
      .slice(0, 12)
  }, [items, q])

  const matchedProjects = useMemo(() => {
    if (!q) return projects.slice(0, 4)
    return projects
      .filter((p) => p.repo.toLowerCase().includes(q) || p.shortName.toLowerCase().includes(q))
      .slice(0, 5)
  }, [projects, q])

  const matchedWorkflows = useMemo(() => {
    if (!q) return []
    return workflows
      .filter((w) => {
        const hay =
          `${w.id} ${w.request ?? ''} ${w.baseline_commit ?? ''} ${w.repo ?? ''}`.toLowerCase()
        return hay.includes(q)
      })
      .slice(0, 5)
  }, [workflows, q])

  return (
    <Modal
      open={open}
      onCancel={onClose}
      footer={null}
      closable={false}
      width={620}
      styles={{ body: { padding: 14 } }}
      destroyOnHidden
    >
      <Input
        autoFocus
        size="large"
        variant="borderless"
        prefix={<SearchOutlined style={{ color: 'var(--keel-ink-3)' }} />}
        placeholder="输入 Issue 编号、标题、项目名、分支或提交 SHA…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        allowClear
      />
      <div
        style={{
          borderTop: '1px solid var(--keel-border)',
          marginTop: 8,
          paddingTop: 10,
          maxHeight: 420,
          overflowY: 'auto',
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
        }}
      >
        {matchedItems.length > 0 && (
          <div>
            <div className="keel-side-label" style={{ marginBottom: 4 }}>
              任务与 Ticket
            </div>
            {matchedItems.map((it) => {
              const needsHuman = recordNeedsHuman(it)
              return (
                <button
                  key={it.id}
                  type="button"
                  className="keel-issue-item"
                  onClick={() => {
                    onSelectItem(it)
                    onClose()
                  }}
                >
                  <span className="keel-issue-text">
                    <strong style={{ marginRight: 6 }}>{it.shortRef}</strong>
                    {it.title}
                    <span style={{ color: 'var(--keel-ink-3)', marginLeft: 8, fontSize: 12 }}>
                      {shortRepo(it.repo)}
                    </span>
                  </span>
                  <Tag color={needsHuman ? 'warning' : 'default'} style={{ margin: 0 }}>
                    {statusDisplayLabel(it, meta)}
                  </Tag>
                </button>
              )
            })}
          </div>
        )}

        {matchedProjects.length > 0 && (
          <div>
            <div className="keel-side-label" style={{ marginBottom: 4 }}>
              项目
            </div>
            {matchedProjects.map((p) => (
              <button
                key={p.repo}
                type="button"
                className="keel-issue-item"
                onClick={() => {
                  onSelectProject(p.repo)
                  onClose()
                }}
              >
                <span className="keel-issue-text">
                  <FolderOutlined style={{ marginRight: 6 }} />
                  {p.shortName}
                </span>
                <span style={{ fontSize: 12, color: 'var(--keel-ink-3)' }}>
                  {p.counts.all} 项{p.needsYou > 0 ? ` · ${p.needsYou} 待处理` : ''}
                </span>
              </button>
            ))}
          </div>
        )}

        {matchedWorkflows.length > 0 && (
          <div>
            <div className="keel-side-label" style={{ marginBottom: 4 }}>
              工作流图谱
            </div>
            {matchedWorkflows.map((w) => (
              <button
                key={w.id}
                type="button"
                className="keel-issue-item"
                onClick={() => {
                  onSelectWorkflow(w.id)
                  onClose()
                }}
              >
                <span className="keel-issue-text">
                  <BranchesOutlined style={{ marginRight: 6 }} />
                  {w.request || shortId(w.id)}
                </span>
                <Tag style={{ margin: 0 }}>{w.status}</Tag>
              </button>
            ))}
          </div>
        )}

        {matchedItems.length === 0 &&
          matchedProjects.length === 0 &&
          matchedWorkflows.length === 0 && (
            <Empty description="没有匹配的任务或项目" image={Empty.PRESENTED_IMAGE_SIMPLE} />
          )}
      </div>
    </Modal>
  )
}
