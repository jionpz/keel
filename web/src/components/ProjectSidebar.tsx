import {
  BranchesOutlined,
  DownOutlined,
  ExportOutlined,
  GithubOutlined,
  GitlabOutlined,
  LinkOutlined,
  NodeIndexOutlined,
} from '@ant-design/icons'
import { Empty, Tag } from 'antd'
import { useEffect, useMemo, useState } from 'react'
import type { ConsoleMeta, ProjectGroup, WorkItem } from '../types.js'
import type { AssociatedPrItem, RelationPill } from '../utils/detailViewModel.js'
import { repoBrowserUrl, shortId, shortRepoTitle } from '../utils/format.js'
import { statusToneOf } from '../utils/statusText.js'
import { groupWorkItems, recordNeedsHuman, statusDisplayLabel } from '../utils/workItems.js'
import { SmoothCollapse } from './SmoothCollapse.js'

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

function itemTypeLabel(item: WorkItem): string {
  if (item.item_type === 'ticket') return 'Ticket'
  if (item.item_type === 'workflow') return '工作流'
  return '旧版任务'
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
  const groups = useMemo(() => groupWorkItems(items), [items])
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set())

  useEffect(() => {
    const activeGroup = groups.find((g) => g.children.some((c) => c.id === activeItemId))
    if (!activeGroup || activeGroup.primary.id === activeItemId) return
    setExpandedKeys((prev) => {
      if (prev.has(activeGroup.key)) return prev
      const next = new Set(prev)
      next.add(activeGroup.key)
      return next
    })
  }, [activeItemId, groups])

  const toggleGroup = (key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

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
          <span className="tabular">
            {groups.length} 个 Issue · {items.length} 个工作项
          </span>
        </div>

        {groups.length === 0 ? (
          <Empty
            description="该项目暂无任务"
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            style={{ margin: '12px 0' }}
          />
        ) : (
          <div className="keel-issue-list">
            {groups.map((group) => {
              const expanded = expandedKeys.has(group.key)
              const groupActive = group.children.some((item) => item.id === activeItemId)
              const primaryStatus = statusDisplayLabel(group.primary, meta)
              const primaryTone = statusToneOf(group.primary.status, {
                needsHuman: recordNeedsHuman(group.primary),
                decisionStatus: group.primary.decision_status ?? null,
                controlMode: group.primary.control_mode ?? null,
              })
              const historyItems = group.children.filter((item) => item.id !== group.primary.id)
              return (
                <div className="keel-issue-group" key={group.key}>
                  <div className={`keel-issue-row${groupActive ? ' active' : ''}`}>
                    <button
                      type="button"
                      className={`keel-issue-item keel-issue-primary keel-pressable${
                        groupActive ? ' active' : ''
                      }`}
                      onClick={() => onSelectItem(group.primary)}
                      title={`${group.shortRef} ${group.title}（${primaryStatus}）`}
                    >
                      <span className={`keel-status-dot ${primaryTone}`} aria-hidden="true" />
                      <span className="keel-issue-text">
                        <strong className="keel-issue-ref">{group.shortRef}</strong> {group.title}
                      </span>
                      <span className={`keel-issue-status ${primaryTone}`}>{primaryStatus}</span>
                    </button>
                    {historyItems.length > 0 ? (
                      <button
                        type="button"
                        className="keel-issue-toggle keel-pressable-compact"
                        aria-expanded={expanded}
                        aria-label={`${expanded ? '收起' : '展开'} ${group.shortRef} 的 ${historyItems.length} 个历史工作项`}
                        onClick={() => toggleGroup(group.key)}
                      >
                        <DownOutlined
                          className={`keel-issue-chevron${expanded ? ' expanded' : ''}`}
                        />
                      </button>
                    ) : null}
                  </div>

                  {historyItems.length > 0 ? (
                    <SmoothCollapse open={expanded}>
                      <div className="keel-issue-children">
                        {historyItems.map((item) => {
                          const active = item.id === activeItemId
                          const childTone = statusToneOf(item.status, {
                            needsHuman: recordNeedsHuman(item),
                            decisionStatus: item.decision_status ?? null,
                            controlMode: item.control_mode ?? null,
                          })
                          return (
                            <button
                              type="button"
                              key={item.id}
                              className={`keel-issue-child keel-pressable${active ? ' active' : ''}`}
                              onClick={() => onSelectItem(item)}
                              title={`${item.shortRef} ${item.title}（${statusDisplayLabel(item, meta)}）`}
                            >
                              <span className={`keel-status-dot ${childTone}`} aria-hidden="true" />
                              <span className={`keel-type-badge ${item.item_type}`}>
                                {itemTypeLabel(item)}
                              </span>
                              <span className="keel-issue-text">{item.title}</span>
                              <span className="keel-issue-child-id">{shortId(item.id)}</span>
                              <span className="keel-issue-status">
                                {statusDisplayLabel(item, meta)}
                              </span>
                            </button>
                          )
                        })}
                      </div>
                    </SmoothCollapse>
                  ) : null}
                </div>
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
              className="keel-relation-pill keel-pressable"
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

      {prs.length > 0 && (
        <section className="keel-side-section">
          <div className="keel-side-label">关联 PR</div>
          {prs.map((pr) => {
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
                className="keel-pr-card keel-pressable"
              >
                {inner}
              </a>
            ) : (
              <div key={pr.id} className="keel-pr-card">
                {inner}
              </div>
            )
          })}
        </section>
      )}
    </aside>
  )
}
