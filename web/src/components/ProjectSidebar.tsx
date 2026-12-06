import {
  BranchesOutlined,
  DownOutlined,
  ExportOutlined,
  GithubOutlined,
  GitlabOutlined,
  HistoryOutlined,
  LinkOutlined,
  NodeIndexOutlined,
} from '@ant-design/icons'
import { Empty, Tag } from 'antd'
import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  ConsoleMeta,
  ProjectGroup,
  RepoQueueIntakeItem,
  RepoQueueStatusResponse,
  WorkflowRecord,
  WorkItem,
} from '../types.js'
import type { AssociatedPrItem, RelationPill } from '../utils/detailViewModel.js'
import { repoBrowserUrl, shortId, shortRepoTitle } from '../utils/format.js'
import { statusToneOf } from '../utils/statusText.js'
import {
  fmtCompactRelative,
  type RecentStatusUpdateItem,
  STATUS_TRANSITION_WINDOW_MS,
} from '../utils/statusTransitions.js'
import {
  groupWorkItems,
  isTerminalWorkItem,
  parseSubTicketRef,
  recordKind,
  recordNeedsHuman,
  statusDisplayLabel,
} from '../utils/workItems.js'
import { SmoothCollapse } from './SmoothCollapse.js'

interface ProjectSidebarProps {
  readonly project: ProjectGroup | null
  readonly items: readonly WorkItem[]
  readonly workflows?: readonly WorkflowRecord[]
  readonly recentUpdates?: readonly RecentStatusUpdateItem[]
  readonly activeItemId: string | null
  readonly meta: ConsoleMeta | null
  readonly relations: readonly RelationPill[]
  readonly prs: readonly AssociatedPrItem[]
  readonly queueStatus?: RepoQueueStatusResponse | null
  readonly onSelectItem: (item: WorkItem) => void
  readonly onJumpToTaskId: (taskId: string) => void
}

type SidebarFilter = 'all' | 'recent' | 'needs' | 'active'

function itemTypeLabel(item: WorkItem): string {
  if (item.item_type === 'ticket') return '子任务'
  return '工作流'
}

function subTicketBadge(item: WorkItem): string {
  const parsed = parseSubTicketRef(item.ticket_id ?? item.shortRef)
  if (parsed) return parsed.displayRef
  return item.ticket_id ?? item.node_key ?? item.shortRef
}

function stripLeadingRef(title: string, ref: string): string {
  const escaped = ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const stripped = title.replace(new RegExp(`^#?${escaped}(?:\\s*[:：·—-]\\s*|\\s+)`), '').trim()
  return stripped || title
}

export function ProjectSidebar({
  project,
  items,
  workflows = [],
  recentUpdates = [],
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
  const groups = useMemo(() => groupWorkItems(items, workflows), [items, workflows])
  const [userExpandedKeys, setUserExpandedKeys] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  )
  const [recentOpen, setRecentOpen] = useState(true)
  const [filter, setFilter] = useState<SidebarFilter>('all')
  const prevActiveIdRef = useRef<string | null>(activeItemId)

  const hasLiveTransitions = useMemo(
    () => recentUpdates.some((u) => u.isTransition),
    [recentUpdates],
  )
  const liveTransitionItemIds = useMemo(
    () => new Set(recentUpdates.filter((u) => u.isTransition).map((u) => u.itemId)),
    [recentUpdates],
  )
  const showRecentSection = recentUpdates.length > 0 && (hasLiveTransitions || groups.length > 5)

  const showFilters = groups.length > 5 || hasLiveTransitions
  const effectiveFilter: SidebarFilter = showFilters ? filter : 'all'

  const filteredGroups = useMemo(() => {
    if (effectiveFilter === 'all') return groups
    if (effectiveFilter === 'needs') {
      return groups.filter((g) => g.children.some(recordNeedsHuman))
    }
    if (effectiveFilter === 'active') {
      return groups.filter((g) => g.children.some((it) => recordKind(it, meta) === 'stage'))
    }
    // recent：优先按 24h 内无心跳状态更新 + 会话内状态跃迁筛选，并按最近状态变更降序排列
    const nowMs = Date.now()
    const cutoff = nowMs - STATUS_TRANSITION_WINDOW_MS
    const recentMatched = groups.filter((g) => {
      if (g.children.some((c) => liveTransitionItemIds.has(c.id))) return true
      const ts = g.statusUpdatedAt ?? g.updatedAt
      if (!ts) return false
      const ms = Date.parse(ts)
      return Number.isFinite(ms) && ms >= cutoff
    })
    const pool = recentMatched.length > 0 ? recentMatched : [...groups]
    return [...pool].sort((a, b) => {
      const aTrans = a.children.some((c) => liveTransitionItemIds.has(c.id)) ? 1 : 0
      const bTrans = b.children.some((c) => liveTransitionItemIds.has(c.id)) ? 1 : 0
      if (bTrans !== aTrans) return bTrans - aTrans
      const aMs = Date.parse(a.statusUpdatedAt ?? a.updatedAt ?? '') || 0
      const bMs = Date.parse(b.statusUpdatedAt ?? b.updatedAt ?? '') || 0
      return bMs - aMs
    })
  }, [groups, effectiveFilter, meta, liveTransitionItemIds])

  const visibleGroups = showFilters ? filteredGroups : groups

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

  const pickDisplayItem = (group: (typeof groups)[number]): WorkItem => {
    if (effectiveFilter === 'needs') {
      return group.children.find(recordNeedsHuman) ?? group.primary
    }
    if (effectiveFilter === 'active') {
      return group.children.find((it) => recordKind(it, meta) === 'stage') ?? group.primary
    }
    return group.primary
  }

  // 当 activeItemId 主动切换到某分组内的子节点时自动展开该组（不覆盖用户对其他组的折叠记忆）
  useEffect(() => {
    if (prevActiveIdRef.current === activeItemId) return
    prevActiveIdRef.current = activeItemId
    if (!activeItemId) return
    const activeGroup = groups.find(
      (g) =>
        g.children.some((c) => c.id === activeItemId) &&
        (g.isTree || g.primary.id !== activeItemId),
    )
    if (!activeGroup) return
    setUserExpandedKeys((prev) => {
      if (prev.get(activeGroup.key) === true) return prev
      const next = new Map(prev)
      next.set(activeGroup.key, true)
      return next
    })
  }, [activeItemId, groups])

  const isGroupExpanded = (group: (typeof groups)[number]): boolean => {
    const userChoice = userExpandedKeys.get(group.key)
    if (userChoice !== undefined) return userChoice
    if (!group.isTree) {
      return group.children.some((c) => c.id === activeItemId && c.id !== group.primary.id)
    }
    const hasActiveSub = group.subTickets.some((it) => !isTerminalWorkItem(it))
    const containsSelected =
      group.parentItem?.id === activeItemId ||
      group.subTickets.some((c) => c.id === activeItemId) ||
      group.historyItems.some((c) => c.id === activeItemId)
    return hasActiveSub || containsSelected
  }

  const toggleGroup = (group: (typeof groups)[number]) => {
    const currentlyExpanded = isGroupExpanded(group)
    setUserExpandedKeys((prev) => {
      const next = new Map(prev)
      next.set(group.key, !currentlyExpanded)
      return next
    })
  }

  const handleClickRecentUpdate = (upd: RecentStatusUpdateItem) => {
    if (!upd.item) return
    const target = upd.item
    const parentGroup = groups.find((g) => g.children.some((c) => c.id === target.id))
    if (parentGroup && (parentGroup.isTree || parentGroup.primary.id !== target.id)) {
      setUserExpandedKeys((prev) => {
        if (prev.get(parentGroup.key) === true) return prev
        const next = new Map(prev)
        next.set(parentGroup.key, true)
        return next
      })
    }
    const visibleInCurrentFilter = visibleGroups.some((g) =>
      g.children.some((c) => c.id === target.id),
    )
    if (!visibleInCurrentFilter) {
      setFilter('all')
    }
    onSelectItem(target)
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

      {showRecentSection && (
        <section className="keel-side-section keel-recent-section" aria-label="最近状态变更">
          <button
            type="button"
            className="keel-side-label keel-recent-head-btn keel-pressable-compact"
            aria-expanded={recentOpen}
            onClick={() => setRecentOpen((prev) => !prev)}
          >
            <span className="keel-recent-head-title">
              <HistoryOutlined />
              <span>最近状态变更</span>
            </span>
            <span className="keel-recent-head-right">
              <span className="keel-recent-count tabular">{recentUpdates.length} 条</span>
              <DownOutlined className={`keel-issue-chevron${recentOpen ? ' expanded' : ''}`} />
            </span>
          </button>
          <SmoothCollapse open={recentOpen}>
            <div className="keel-recent-list">
              {recentUpdates.map((upd) => {
                const tone = statusToneOf(upd.status, {
                  needsHuman: upd.needsHuman,
                  decisionStatus: upd.item?.decision_status ?? null,
                  controlMode: upd.item?.control_mode ?? null,
                  completionTarget: upd.item?.completion_target ?? null,
                })
                const active = upd.itemId === activeItemId
                const rel = fmtCompactRelative(upd.changedAt)
                return (
                  <button
                    key={upd.id}
                    type="button"
                    className={`keel-recent-item keel-pressable${active ? ' active' : ''}`}
                    onClick={() => handleClickRecentUpdate(upd)}
                    title={`${upd.shortRef} ${upd.title}（${upd.fromLabel ? `${upd.fromLabel} → ${upd.toLabel}` : upd.toLabel}）`}
                  >
                    <div className="keel-recent-item-top">
                      <span className={`keel-status-dot ${tone}`} aria-hidden="true" />
                      <span className="keel-issue-text">
                        <strong className="keel-issue-ref">{upd.shortRef}</strong>
                        {stripLeadingRef(upd.title, upd.shortRef)}
                      </span>
                      {rel ? <span className="keel-recent-time tabular">{rel}</span> : null}
                    </div>
                    <div className="keel-recent-item-delta">
                      {upd.fromLabel ? (
                        <>
                          <span className="keel-recent-from">{upd.fromLabel}</span>
                          <span aria-hidden="true"> → </span>
                          <span className={`keel-recent-to ${tone}`}>{upd.toLabel}</span>
                        </>
                      ) : (
                        <>
                          <span className={`keel-recent-to ${tone}`}>{upd.toLabel}</span>
                          {upd.eventHint ? (
                            <span className="keel-recent-hint"> · {upd.eventHint}</span>
                          ) : null}
                        </>
                      )}
                    </div>
                  </button>
                )
              })}
            </div>
          </SmoothCollapse>
        </section>
      )}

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
                { key: 'recent', label: '最近变更' },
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
              const expanded = isGroupExpanded(group)
              if (group.isTree) {
                const parentTarget = group.parentItem ?? pickDisplayItem(group)
                const parentActive = group.parentItem
                  ? activeItemId === group.parentItem.id
                  : group.subTickets.some((it) => it.id === activeItemId)
                const anySubNeedsHuman = group.subTickets.some(recordNeedsHuman)
                const parentStatusText = anySubNeedsHuman
                  ? '待你处理'
                  : statusDisplayLabel(parentTarget, meta)
                const parentTone = statusToneOf(parentTarget.status, {
                  needsHuman: anySubNeedsHuman || recordNeedsHuman(parentTarget),
                  decisionStatus: parentTarget.decision_status ?? null,
                  controlMode: parentTarget.control_mode ?? null,
                  completionTarget: parentTarget.completion_target ?? null,
                })
                const progressText = `${group.completedSubCount}/${group.totalSubCount}`

                return (
                  <div className="keel-issue-group keel-issue-tree" key={group.key}>
                    <div className={`keel-issue-row${parentActive ? ' active' : ''}`}>
                      <button
                        type="button"
                        className={`keel-issue-item keel-issue-primary keel-pressable${
                          parentActive ? ' active' : ''
                        }`}
                        onClick={() => onSelectItem(parentTarget)}
                        title={`${group.shortRef} ${group.title}（${progressText} · ${parentStatusText}）`}
                      >
                        <span className={`keel-status-dot ${parentTone}`} aria-hidden="true" />
                        <span className="keel-issue-text">
                          <strong className="keel-issue-ref">{group.shortRef}</strong> {group.title}
                        </span>
                        <span className="keel-tree-meta">
                          <span className="keel-tree-progress tabular">{progressText}</span>
                          {anySubNeedsHuman ? (
                            <span className="keel-issue-status waiting">待你处理</span>
                          ) : null}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="keel-issue-toggle keel-pressable-compact"
                        aria-expanded={expanded}
                        aria-label={`${expanded ? '收起' : '展开'} ${group.shortRef} 的 ${group.subTickets.length} 个子任务`}
                        onClick={() => toggleGroup(group)}
                      >
                        <DownOutlined
                          className={`keel-issue-chevron${expanded ? ' expanded' : ''}`}
                        />
                      </button>
                    </div>

                    <SmoothCollapse open={expanded}>
                      <div className="keel-tree-children">
                        {group.subTickets.map((item) => {
                          const active = item.id === activeItemId
                          const childStatus = statusDisplayLabel(item, meta)
                          const childTone = statusToneOf(item.status, {
                            needsHuman: recordNeedsHuman(item),
                            decisionStatus: item.decision_status ?? null,
                            controlMode: item.control_mode ?? null,
                            completionTarget: item.completion_target ?? null,
                          })
                          const subRef = subTicketBadge(item)
                          const cleanTitle = stripLeadingRef(item.title, subRef)
                          return (
                            <button
                              type="button"
                              key={item.id}
                              className={`keel-tree-node keel-pressable${active ? ' active' : ''}`}
                              onClick={() => onSelectItem(item)}
                              title={`${item.shortRef} ${item.title}（${childStatus}）`}
                            >
                              <span className={`keel-status-dot ${childTone}`} aria-hidden="true" />
                              <span className="keel-tree-subref">{subRef}</span>
                              <span className="keel-issue-text">{cleanTitle}</span>
                              <span className={`keel-issue-status ${childTone}`}>
                                {childStatus}
                              </span>
                            </button>
                          )
                        })}
                        {group.historyItems.length > 0 ? (
                          <details className="keel-tree-history">
                            <summary>历史运行（{group.historyItems.length}）</summary>
                            <div className="keel-tree-history-list">
                              {group.historyItems.map((item) => {
                                const active = item.id === activeItemId
                                const histTone = statusToneOf(item.status, {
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
                                    <span
                                      className={`keel-status-dot ${histTone}`}
                                      aria-hidden="true"
                                    />
                                    <span className={`keel-type-badge ${item.item_type}`}>
                                      {itemTypeLabel(item)}
                                    </span>
                                    <span className="keel-issue-text">{item.title}</span>
                                    <span className="keel-issue-status">
                                      {statusDisplayLabel(item, meta)}
                                    </span>
                                  </button>
                                )
                              })}
                            </div>
                          </details>
                        ) : null}
                      </div>
                    </SmoothCollapse>
                  </div>
                )
              }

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
                        onClick={() => toggleGroup(group)}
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
