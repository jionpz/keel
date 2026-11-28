import {
  BranchesOutlined,
  ExportOutlined,
  GithubOutlined,
  GitlabOutlined,
  LinkOutlined,
  NodeIndexOutlined,
} from '@ant-design/icons'
import { Empty, Tag } from 'antd'
import type { ConsoleMeta, ProjectGroup, WorkItem } from '../types.js'
import type { AssociatedPrItem, RelationPill } from '../utils/detailViewModel.js'
import { repoBrowserUrl, shortRepoTitle } from '../utils/format.js'
import {
  isTerminalWorkItem,
  recordKind,
  recordNeedsHuman,
  statusDisplayLabel,
} from '../utils/workItems.js'

interface ProjectSidebarProps {
  readonly project: ProjectGroup | null
  readonly items: readonly WorkItem[]
  readonly activeItemId: string | null
  readonly meta: ConsoleMeta | null
  readonly relations: readonly RelationPill[]
  readonly prs: readonly AssociatedPrItem[]
  readonly onSelectItem: (item: WorkItem) => void
  readonly onJumpToTaskId: (taskId: string) => void
}

function dotClassForItem(item: WorkItem, meta: ConsoleMeta | null): string {
  if (recordNeedsHuman(item)) return 'waiting'
  const kind = recordKind(item, meta)
  if (kind === 'bad') return 'failed'
  if (kind === 'done') return 'done'
  if (kind === 'stage') return 'running'
  return isTerminalWorkItem(item) ? 'done' : 'paused'
}

export function ProjectSidebar({
  project,
  items,
  activeItemId,
  meta,
  relations,
  prs,
  onSelectItem,
  onJumpToTaskId,
}: ProjectSidebarProps) {
  const projTitle = project ? shortRepoTitle(project.repo) : '工作台'
  const browserUrl = project ? repoBrowserUrl(project.repo, project.provider) : null

  return (
    <aside className="keel-col-left" aria-label="项目侧栏">
      <div className="keel-proj-head">
        <h2 className="keel-proj-title" title={project?.repo}>
          项目 · {projTitle}
        </h2>
        {browserUrl ? (
          <a href={browserUrl} target="_blank" rel="noreferrer" className="keel-repo-link">
            {project?.provider === 'gitlab' ? <GitlabOutlined /> : <GithubOutlined />}
            <span>{project?.provider === 'gitlab' ? 'GitLab 仓库' : 'GitHub 仓库'}</span>
            <ExportOutlined style={{ fontSize: 10 }} />
          </a>
        ) : null}
      </div>

      <section className="keel-side-section">
        <div className="keel-side-label">
          <span>Issue</span>
          <span className="tabular">{items.length}</span>
        </div>

        {items.length === 0 ? (
          <Empty
            description="该项目暂无任务"
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            style={{ margin: '12px 0' }}
          />
        ) : (
          <div className="keel-issue-list">
            {items.map((item) => {
              const active = item.id === activeItemId
              const dotCls = dotClassForItem(item, meta)
              const label = `${item.shortRef} ${item.title}`.trim()
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`keel-issue-item${active ? ' active' : ''}`}
                  onClick={() => onSelectItem(item)}
                  title={`${label}（${statusDisplayLabel(item, meta)}）`}
                >
                  <span className="keel-issue-text">{label}</span>
                  <span className={`keel-status-dot ${dotCls}`} />
                </button>
              )
            })}
          </div>
        )}
      </section>

      {relations.length > 0 && (
        <section className="keel-side-section">
          <div className="keel-side-label">关系</div>
          {relations.map((rel) => (
            <button
              key={rel.id}
              type="button"
              className="keel-relation-pill"
              onClick={() => {
                if (rel.targetTaskId) onJumpToTaskId(rel.targetTaskId)
              }}
              disabled={!rel.targetTaskId}
            >
              {rel.kind === 'depends' ? (
                <NodeIndexOutlined style={{ color: 'var(--keel-emerald)' }} />
              ) : (
                <LinkOutlined style={{ color: 'var(--keel-emerald)' }} />
              )}
              <span>{rel.label}</span>
            </button>
          ))}
        </section>
      )}

      <section className="keel-side-section">
        <div className="keel-side-label">关联 PR</div>
        {prs.length === 0 ? (
          <div
            style={{
              padding: '8px 10px',
              borderRadius: 8,
              background: 'var(--keel-surface-subtle)',
              fontSize: 12,
              color: 'var(--keel-ink-3)',
            }}
          >
            暂无关联 PR
          </div>
        ) : (
          prs.map((pr) => {
            const tagColor =
              pr.tone === 'ready'
                ? 'success'
                : pr.tone === 'failed'
                  ? 'error'
                  : pr.tone === 'checking'
                    ? 'processing'
                    : 'default'
            const inner = (
              <>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <BranchesOutlined style={{ color: 'var(--keel-ink-3)' }} />
                  <span
                    style={{
                      fontWeight: 600,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {pr.title}
                  </span>
                </span>
                <Tag color={tagColor} style={{ margin: 0, fontSize: 11 }}>
                  {pr.statusText}
                </Tag>
              </>
            )
            return pr.url ? (
              <a
                key={pr.id}
                href={pr.url}
                target="_blank"
                rel="noreferrer"
                className="keel-pr-card"
              >
                {inner}
              </a>
            ) : (
              <div key={pr.id} className="keel-pr-card">
                {inner}
              </div>
            )
          })
        )}
      </section>
    </aside>
  )
}
