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
import type {
  ConsoleMeta,
  ProjectGroup,
  RepoQueueIntakeItem,
  RepoQueueStatusResponse,
  WorkItem,
} from '../types.js'
import type { AssociatedPrItem, RelationPill } from '../utils/detailViewModel.js'
import { repoBrowserUrl, shortId, shortRepoTitle } from '../utils/format.js'
import { statusToneOf } from '../utils/statusText.js'
import {
  groupWorkItems,
  recordKind,
  recordNeedsHuman,
  statusDisplayLabel,
} from '../utils/workItems.js'
import { SmoothCollapse } from './SmoothCollapse.js'

interface ProjectSidebarProps {
  readonly project: ProjectGroup | null
  readonly items: readonly WorkItem[]
  readonly activeItemId: string | null
  readonly meta: ConsoleMeta | null
  readonly relations: readonly RelationPill[]
  readonly prs: readonly AssociatedPrItem[]
  readonly queueStatus?: RepoQueueStatusResponse | null
  readonly onSelectItem: (item: WorkItem) => void
  readonly onJumpToTaskId: (taskId: string) => void
}

type SidebarFilter = 'all' | 'needs' | 'active'

function itemTypeLabel(item: WorkItem): string {
  if (item.item_type === 'ticket') return 'Ticket'
  return '工作流'
}

export function ProjectSidebar({
  project,
  items,
  activeItemId,
  meta,
  relations,
  prs,
  queueStatus = null,
  onSelectItem,
  onJumpToTaskId,
}: ProjectSidebarProps) {
  const projTitle = project ? shortRepoTitle(project.repo) : '工作台'
  const browserUrl = project ? repoBrowserUrl(project.repo, project.provider) : null
  const groups = useMemo(() => groupWorkItems(items), [items])
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set())
  const [filter, setFilter] = useState<SidebarFilter>('all')

  const filteredGroups = useMemo(() => {
    if (filter === 'all') return groups
    if (filter === 'needs') {
      return groups.filter((g) => g.children.some(recordNeedsHuman))
    }
    return groups.filter((g) => g.children.some((it) => recordKind(it, meta) === 'stage'))
  }, [groups, filter, meta])

  const intakeSections = useMemo<{
    pending: readonly RepoQueueIntakeItem[]
    filtered: readonly RepoQueueIntakeItem[]
  }>(() => {
    if (!queueStatus) return { pending: [], filtered: [] }
    const queued = Array.isArray(queueStatus.queued_capacity) ? queueStatus.queued_capacity : []
    const blocked = Array.isArray(queueStatus.blocked_dependency)
      ? queueStatus.blocked_dependency
      : []
    const filtered = Array.isArray(queueStatus.filtered_out) ? queueStatus.filtered_out : []
    return {
      pending: [...queued, ...blocked],
      filtered,
    }
  }, [queueStatus])

  const showFilters = groups.length > 5
  const effectiveFilter: SidebarFilter = showFilters ? filter : 'all'
  const visibleGroups = showFilters ? filteredGroups : groups

  const pickDisplayItem = (group: (typeof groups)[number]): WorkItem => {
    if (effectiveFilter === 'needs') {
      return group.children.find(recordNeedsHuman) ?? group.primary
    }
    if (effectiveFilter === 'active') {
      return group.children.find((it) => recordKind(it, meta) === 'stage') ?? group.primary
    }
    return group.primary
  }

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
            {groups.length === items.length
              ? `${groups.length} 个 Issue`
              : `${groups.length} 个 Issue · ${items.length} 个工作项`}
          </span>
        </div>

        {showFilters && (
          <fieldset
            className="keel-side-filters"
            aria-label="筛选工作项"
            style={{ border: 0, padding: 0, marginInline: 0 }}
          >
            {(
              [
                { key: 'all', label: '全部' },
                { key: 'needs', label: '待处理' },
                { key: 'active', label: '进行中' },
              ] as const
            ).map((opt) => {
              const active = effectiveFilter === opt.key
              return (
                <button
                  key={opt.key}
                  type="button"
                  aria-pressed={active}
                  className={`keel-side-filter-btn keel-pressable-compact${active ? ' active' : ''}`}
                  onClick={() => setFilter(active && opt.key !== 'all' ? 'all' : opt.key)}
                >
                  {opt.label}
                </button>
              )
            })}
          </fieldset>
        )}

        {groups.length === 0 ? (
          <Empty
            description="该项目暂无任务；在 GitHub Issue 打上接单标签即可进入调度"
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            style={{ margin: '12px 0' }}
          />
        ) : visibleGroups.length === 0 ? (
          <Empty
            description="当前筛选条件下暂无匹配项"
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            style={{ margin: '12px 0' }}
          />
        ) : (
          <div className="keel-issue-list">
            {visibleGroups.map((group) => {
              const expanded = expandedKeys.has(group.key)
              const groupActive = group.children.some((item) => item.id === activeItemId)
              const displayItem = pickDisplayItem(group)
              const primaryStatus = statusDisplayLabel(displayItem, meta)
              const primaryTone = statusToneOf(displayItem.status, {
                needsHuman: recordNeedsHuman(displayItem),
                decisionStatus: displayItem.decision_status ?? null,
                controlMode: displayItem.control_mode ?? null,
                completionTarget: displayItem.completion_target ?? null,
              })
              const historyItems = group.children.filter((item) => item.id !== displayItem.id)
              return (
                <div className="keel-issue-group" key={group.key}>
                  <div className={`keel-issue-row${groupActive ? ' active' : ''}`}>
                    <button
                      type="button"
                      className={`keel-issue-item keel-issue-primary keel-pressable${
                        groupActive ? ' active' : ''
                      }`}
                      onClick={() => onSelectItem(displayItem)}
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
                            completionTarget: item.completion_target ?? null,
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

      {intakeSections.pending.length > 0 && (
        <section className="keel-side-section">
          <div className="keel-side-label">
            <span>待接单队列</span>
            <span className="tabular">{intakeSections.pending.length} 项</span>
          </div>
          <div className="keel-intake-list">
            {intakeSections.pending.map((item) => {
              const blockers = item.blocker_numbers ?? []
              const explain =
                item.status === 'queued_capacity'
                  ? typeof item.active_count === 'number' &&
                    typeof item.concurrency_limit === 'number'
                    ? `并发已满 ${item.active_count}/${item.concurrency_limit}，空出槽位后自动接单`
                    : item.reason
                  : blockers.length > 0
                    ? `等待前置 ${blockers.map((n) => `#${n}`).join('、')} 关闭后自动接单`
                    : item.reason
              return (
                <div key={`${item.status}:${item.issue_number}`} className="keel-intake-card">
                  <div className="keel-intake-title">
                    <strong className="keel-issue-ref">#{item.issue_number}</strong>
                    <span>{item.issue_title}</span>
                  </div>
                  <div className="keel-intake-reason">{explain}</div>
                </div>
              )
            })}
          </div>
        </section>
      )}

      {intakeSections.filtered.length > 0 && (
        <section className="keel-side-section">
          <details>
            <summary className="keel-side-label" style={{ cursor: 'pointer' }}>
              <span>已过滤不接单</span>
              <span className="tabular">{intakeSections.filtered.length} 项</span>
            </summary>
            <div className="keel-intake-list" style={{ marginTop: 6 }}>
              {intakeSections.filtered.map((item) => (
                <div key={`filtered:${item.issue_number}`} className="keel-intake-card">
                  <div className="keel-intake-title">
                    <strong className="keel-issue-ref">#{item.issue_number}</strong>
                    <span>{item.issue_title}</span>
                  </div>
                  <div className="keel-intake-reason">{item.reason}</div>
                </div>
              ))}
            </div>
          </details>
        </section>
      )}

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
