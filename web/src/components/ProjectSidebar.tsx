import {
  BranchesOutlined,
  DownOutlined,
  ExportOutlined,
  GithubOutlined,
  GitlabOutlined,
  HistoryOutlined,
  LinkOutlined,
  NodeIndexOutlined,
  SearchOutlined,
} from '@ant-design/icons'
import { Button, Collapse, Empty, Input, Tag, Tooltip } from 'antd'
import { type UIEvent, useEffect, useMemo, useRef, useState } from 'react'
import type {
  ConsoleMeta,
  ProjectGroup,
  RepoQueueIntakeItem,
  RepoQueueStatusResponse,
  WorkflowRecord,
  WorkItem,
} from '../types.js'
import type { AssociatedPrItem, RelationPill } from '../utils/detailViewModel.js'
import { repoBrowserUrl, shortRepoTitle } from '../utils/format.js'
import { statusToneOf } from '../utils/statusText.js'
import {
  fmtCompactRelative,
  type RecentStatusUpdateItem,
  STATUS_TRANSITION_WINDOW_MS,
} from '../utils/statusTransitions.js'
import {
  formatReportedTokens,
  groupWorkItems,
  isTerminalWorkItem,
  parseSubTicketRef,
  recordHasActivePr,
  recordHasUncertainGateway,
  recordIsRedline,
  recordKind,
  recordNeedsHuman,
  sumGroupReportedTokens,
  taskDirectoryStatus,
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

type SidebarFilter = 'all' | 'recent' | 'needs' | 'active' | 'pr' | 'bad'

const VIRTUAL_GROUP_THRESHOLD = 60
const VIRTUAL_ROW_ESTIMATE_PX = 62
const VIRTUAL_VIEWPORT_FALLBACK_PX = 680
const VIRTUAL_OVERSCAN = 10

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

function renderItemInlineBadges(item: WorkItem) {
  const isRedline = recordIsRedline(item)
  const uncertain = recordHasUncertainGateway(item)
  const isStuck = item.liveness_tone === 'stuck'
  const prNum = item.pr_number
  const checkSt = item.check_status

  if (!isRedline && !uncertain && !isStuck && prNum == null) return null

  const prDotColor =
    checkSt === 'READY'
      ? 'var(--keel-success)'
      : checkSt === 'FAILED'
        ? 'var(--keel-red)'
        : checkSt === 'CHECKING' || checkSt === 'PENDING'
          ? 'var(--keel-blue)'
          : 'var(--keel-ink-3)'
  const prCheckLabel =
    checkSt === 'READY'
      ? 'CI 已通过'
      : checkSt === 'FAILED'
        ? 'CI 失败'
        : checkSt === 'CHECKING' || checkSt === 'PENDING'
          ? 'CI 检查中'
          : '已关联 PR'

  return (
    <span className="keel-inline-badges">
      {isRedline && (
        <Tag color="error" className="keel-compact-tag">
          红线
        </Tag>
      )}
      {uncertain && (
        <Tag color="warning" className="keel-compact-tag">
          PR 待核对
        </Tag>
      )}
      {!uncertain && isStuck && (
        <Tooltip title={item.liveness_reason ?? '任务长时间未推进，可点开查看详情或触发恢复'}>
          <Tag color="error" className="keel-compact-tag">
            长时间无进展
          </Tag>
        </Tooltip>
      )}
      {prNum != null && (
        <span className="keel-mono-chip" title={`PR #${prNum} · ${prCheckLabel}`}>
          <span
            style={{
              width: 5,
              height: 5,
              borderRadius: '50%',
              background: prDotColor,
              flexShrink: 0,
            }}
            aria-hidden="true"
          />
          <span>#{prNum}</span>
        </span>
      )}
    </span>
  )
}

function TaskRowFacts({
  item,
  at = item.status_updated_at,
  childRef,
  rootEvent,
  tokens = formatReportedTokens(item.reported_tokens, item.token_usage_partial),
}: {
  readonly item: WorkItem
  readonly at?: string | null | undefined
  readonly childRef?: string | undefined
  readonly rootEvent?: string | null
  readonly tokens?: string
}) {
  const millis = Date.parse(at ?? '')
  const time = Number.isFinite(millis)
    ? new Intl.DateTimeFormat(undefined, {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).format(millis)
    : null
  const reason =
    time === null
      ? null
      : rootEvent === 'ManagedWorkflowRootVerificationPassed'
        ? '根任务验收通过'
        : rootEvent === 'ManagedWorkflowRootVerificationFailed'
          ? '根任务验收未通过'
          : rootEvent
            ? '工作流状态变更'
            : (item.last_status_event_label ?? taskDirectoryStatus(item))
  return (
    <span className="keel-task-row-facts">
      {time !== null ? (
        <time dateTime={at ?? undefined} title={at ?? undefined}>
          {time} · {childRef ? `子任务 ${childRef}：` : ''}
          {reason}
        </time>
      ) : (
        <span>变更时间未知</span>
      )}
      <span>{tokens}</span>
    </span>
  )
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
  const [intakeOpen, setIntakeOpen] = useState(true)
  const [filter, setFilter] = useState<SidebarFilter>('all')
  const [quickQuery, setQuickQuery] = useState('')
  const [scrollTop, setScrollTop] = useState(0)
  const listViewportRef = useRef<HTMLDivElement | null>(null)
  const prevActiveIdRef = useRef<string | null>(activeItemId)

  const hasLiveTransitions = useMemo(
    () => recentUpdates.some((u) => u.isTransition),
    [recentUpdates],
  )
  const showRecentSection = recentUpdates.length > 0 && hasLiveTransitions

  const filterCounts = useMemo(() => {
    let needs = 0
    let active = 0
    let pr = 0
    let bad = 0
    for (const g of groups) {
      if (g.children.some(recordNeedsHuman)) needs += 1
      if (g.children.some((it) => recordKind(it, meta) === 'stage')) active += 1
      if (g.children.some(recordHasActivePr)) pr += 1
      if (
        g.children.some(
          (it) =>
            (it.status !== 'CANCELLED' && recordKind(it, meta) === 'bad') ||
            recordHasUncertainGateway(it) ||
            it.liveness_tone === 'stuck',
        )
      ) {
        bad += 1
      }
    }
    return { all: groups.length, needs, active, pr, bad }
  }, [groups, meta])

  const showFilters = groups.length > 5 || hasLiveTransitions
  const effectiveFilter: SidebarFilter = showFilters ? filter : 'all'

  const filteredGroups = useMemo(() => {
    let base = groups
    if (effectiveFilter === 'needs') {
      base = groups.filter((g) => g.children.some(recordNeedsHuman))
    } else if (effectiveFilter === 'active') {
      base = groups.filter((g) => g.children.some((it) => recordKind(it, meta) === 'stage'))
    } else if (effectiveFilter === 'pr') {
      base = groups.filter((g) => g.children.some(recordHasActivePr))
    } else if (effectiveFilter === 'bad') {
      base = groups.filter((g) =>
        g.children.some(
          (it) =>
            (it.status !== 'CANCELLED' && recordKind(it, meta) === 'bad') ||
            recordHasUncertainGateway(it) ||
            it.liveness_tone === 'stuck',
        ),
      )
    } else if (effectiveFilter === 'recent') {
      const nowMs = Date.now()
      const cutoff = nowMs - STATUS_TRANSITION_WINDOW_MS
      base = groups.filter((g) => {
        const ms = Date.parse(g.statusUpdatedAt ?? '')
        return Number.isFinite(ms) && ms >= cutoff
      })
    }

    const q = quickQuery.trim().toLowerCase()
    if (!q) return base
    return base.filter((g) => {
      if (g.shortRef.toLowerCase().includes(q) || g.title.toLowerCase().includes(q)) return true
      return g.children.some(
        (c) =>
          c.shortRef.toLowerCase().includes(q) ||
          c.title.toLowerCase().includes(q) ||
          (c.pr_number != null && `#${c.pr_number}`.includes(q)),
      )
    })
  }, [groups, effectiveFilter, meta, quickQuery])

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
    if (effectiveFilter === 'pr') {
      return group.children.find(recordHasActivePr) ?? group.primary
    }
    if (effectiveFilter === 'bad') {
      return (
        group.children.find(
          (it) =>
            (it.status !== 'CANCELLED' && recordKind(it, meta) === 'bad') ||
            recordHasUncertainGateway(it) ||
            it.liveness_tone === 'stuck',
        ) ?? group.primary
      )
    }
    return group.primary
  }

  useEffect(() => {
    if (prevActiveIdRef.current === activeItemId) return
    prevActiveIdRef.current = activeItemId
    if (!activeItemId) return
    const activeGroup = groups.find(
      (g) =>
        g.children.some((c) => c.id === activeItemId) &&
        (g.isTree || g.primary.id !== activeItemId),
    )
    if (activeGroup) {
      setUserExpandedKeys((prev) => {
        if (prev.get(activeGroup.key) === true) return prev
        const next = new Map(prev)
        next.set(activeGroup.key, true)
        return next
      })
    }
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
      setQuickQuery('')
    }
    onSelectItem(target)
  }

  const useVirtual = visibleGroups.length > VIRTUAL_GROUP_THRESHOLD
  const virtualWindow = useMemo(() => {
    if (!useVirtual) {
      return {
        items: visibleGroups,
        topPad: 0,
        bottomPad: 0,
      }
    }
    const viewportH = listViewportRef.current?.clientHeight || VIRTUAL_VIEWPORT_FALLBACK_PX
    const visibleCount = Math.ceil(viewportH / VIRTUAL_ROW_ESTIMATE_PX) + VIRTUAL_OVERSCAN * 2
    const rawStart = Math.max(0, Math.floor(scrollTop / VIRTUAL_ROW_ESTIMATE_PX) - VIRTUAL_OVERSCAN)
    const start = Math.min(rawStart, Math.max(0, visibleGroups.length - visibleCount))
    const end = Math.min(visibleGroups.length, start + visibleCount)
    return {
      items: visibleGroups.slice(start, end),
      topPad: start * VIRTUAL_ROW_ESTIMATE_PX,
      bottomPad: Math.max(0, (visibleGroups.length - end) * VIRTUAL_ROW_ESTIMATE_PX),
    }
  }, [useVirtual, visibleGroups, scrollTop])

  const handleListScroll = (e: UIEvent<HTMLDivElement>) => {
    if (!useVirtual) return
    setScrollTop(e.currentTarget.scrollTop)
  }

  return (
    <aside className="keel-col-left" aria-label="项目侧栏">
      <div className="keel-proj-head">
        <h2 className="keel-proj-title" title={project?.repo}>
          {projTitle}
        </h2>
        {browserUrl ? (
          <Button
            size="small"
            href={browserUrl}
            target="_blank"
            rel="noreferrer"
            icon={project?.provider === 'gitlab' ? <GitlabOutlined /> : <GithubOutlined />}
            style={{ fontSize: 11, flexShrink: 0 }}
          >
            {project?.provider === 'gitlab' ? 'GitLab' : 'GitHub'}
            <ExportOutlined style={{ fontSize: 9, marginLeft: 3 }} />
          </Button>
        ) : null}
      </div>

      {(prs.length > 0 || relations.length > 0) && (
        <div className="keel-side-pinned-context">
          {prs.length > 0 && (
            <section className="keel-side-section">
              <div className="keel-side-label">关联 PR</div>
              {prs.map((pr) => {
                const pillCls =
                  pr.tone === 'ready'
                    ? 'done'
                    : pr.tone === 'failed'
                      ? 'failed'
                      : pr.tone === 'checking'
                        ? 'running'
                        : ''
                const inner = (
                  <>
                    <span
                      style={{ display: 'inline-flex', alignItems: 'center', gap: 5, minWidth: 0 }}
                    >
                      <BranchesOutlined style={{ color: 'var(--keel-ink-3)' }} />
                      <span
                        className="mono"
                        style={{
                          fontWeight: 650,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {pr.title}
                      </span>
                    </span>
                    <span className={`keel-signal-pill ${pillCls}`} style={{ fontSize: 10.5 }}>
                      {pr.statusText}
                    </span>
                  </>
                )
                return pr.url ? (
                  <a
                    key={pr.id}
                    href={pr.url}
                    target="_blank"
                    rel="noreferrer"
                    className="keel-pr-card"
                    title={`在远端打开 ${pr.title}`}
                  >
                    {inner}
                    <ExportOutlined
                      style={{ fontSize: 9, color: 'var(--keel-ink-3)', flexShrink: 0 }}
                    />
                  </a>
                ) : (
                  <div key={pr.id} className="keel-pr-card">
                    {inner}
                  </div>
                )
              })}
            </section>
          )}

          {relations.length > 0 && (
            <section className="keel-side-section">
              <div className="keel-side-label">依赖与关联</div>
              <div className="keel-relation-wrap">
                {relations.map((rel) =>
                  rel.targetTaskId ? (
                    <Button
                      key={rel.id}
                      size="small"
                      icon={
                        rel.kind === 'depends' ? (
                          <NodeIndexOutlined style={{ color: 'var(--keel-emerald)' }} />
                        ) : (
                          <LinkOutlined style={{ color: 'var(--keel-emerald)' }} />
                        )
                      }
                      onClick={() => {
                        if (rel.targetTaskId) onJumpToTaskId(rel.targetTaskId)
                      }}
                      style={{ fontSize: 11, height: 22, paddingInline: 7 }}
                    >
                      {rel.label}
                    </Button>
                  ) : (
                    <Tooltip key={rel.id} title="该关联任务尚未在工作台启动">
                      <span>
                        <Button
                          size="small"
                          icon={
                            rel.kind === 'depends' ? (
                              <NodeIndexOutlined style={{ color: 'var(--keel-emerald)' }} />
                            ) : (
                              <LinkOutlined style={{ color: 'var(--keel-emerald)' }} />
                            )
                          }
                          disabled
                          style={{ fontSize: 11, height: 22, paddingInline: 7 }}
                        >
                          {rel.label}
                        </Button>
                      </span>
                    </Tooltip>
                  ),
                )}
              </div>
            </section>
          )}
        </div>
      )}

      {showRecentSection && (
        <section className="keel-side-section keel-recent-section" aria-label="最近状态变更">
          <Collapse
            ghost
            size="small"
            className="keel-side-collapse"
            expandIconPlacement="end"
            activeKey={recentOpen ? ['recent'] : []}
            onChange={(keys) => setRecentOpen(keys.length > 0)}
            items={[
              {
                key: 'recent',
                label: (
                  <span className="keel-side-label">
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <HistoryOutlined />
                      <span>最近状态变更</span>
                    </span>
                    <span className="tabular">{recentUpdates.length} 条</span>
                  </span>
                ),
                children: (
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
                          className={`keel-recent-item${active ? ' active' : ''}`}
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
                                <span>{upd.fromLabel}</span>
                                <span aria-hidden="true"> → </span>
                                <span className={`keel-recent-to ${tone}`}>{upd.toLabel}</span>
                              </>
                            ) : (
                              <>
                                <span className={`keel-recent-to ${tone}`}>{upd.toLabel}</span>
                                {upd.eventHint ? <span> · {upd.eventHint}</span> : null}
                              </>
                            )}
                          </div>
                        </button>
                      )
                    })}
                  </div>
                ),
              },
            ]}
          />
        </section>
      )}

      <section className="keel-side-section">
        <div className="keel-side-label">
          <span>任务目录</span>
          <span className="tabular">
            {groups.length === items.length
              ? `${groups.length} 个任务`
              : `${groups.length} 个需求 · ${items.length} 项`}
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
                { key: 'all', label: '全部', count: null },
                { key: 'recent', label: '最近变更', count: null },
                { key: 'needs', label: '待你处理', count: filterCounts.needs },
                { key: 'active', label: '进行中', count: filterCounts.active },
                ...(filterCounts.pr > 0 || effectiveFilter === 'pr'
                  ? ([{ key: 'pr', label: 'PR 与检查', count: filterCounts.pr }] as const)
                  : []),
                ...(filterCounts.bad > 0 || effectiveFilter === 'bad'
                  ? ([{ key: 'bad', label: '需关注', count: filterCounts.bad }] as const)
                  : []),
              ] as const
            ).map((opt) => {
              const active = effectiveFilter === opt.key
              return (
                <Button
                  key={opt.key}
                  size="small"
                  color={active ? 'primary' : 'default'}
                  variant={active ? 'filled' : 'outlined'}
                  aria-pressed={active}
                  className="keel-side-filter-btn"
                  onClick={() => {
                    setScrollTop(0)
                    setFilter(active && opt.key !== 'all' ? 'all' : opt.key)
                  }}
                >
                  <span>{opt.label}</span>
                  {opt.count != null && opt.count > 0 ? (
                    <span className="tabular" style={{ opacity: 0.85 }}>
                      {opt.count}
                    </span>
                  ) : null}
                </Button>
              )
            })}
          </fieldset>
        )}

        {groups.length > 5 && (
          <Input
            size="small"
            allowClear
            prefix={<SearchOutlined style={{ color: 'var(--keel-ink-3)' }} />}
            value={quickQuery}
            onChange={(e) => {
              setScrollTop(0)
              setQuickQuery(e.target.value)
            }}
            placeholder="筛选编号、标题或 PR #…"
            aria-label="在当前项目工作项中快速筛选"
          />
        )}

        {groups.length === 0 ? (
          <Empty
            description={`该项目暂无任务；给 ${project?.provider === 'gitlab' ? 'GitLab' : 'GitHub'} Issue 打上接单标签后会自动开始执行`}
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            styles={{ image: { height: 32, marginBottom: 6 } }}
            style={{ margin: '10px 0' }}
          />
        ) : visibleGroups.length === 0 ? (
          <Empty
            description="当前筛选条件下暂无匹配项"
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            styles={{ image: { height: 32, marginBottom: 6 } }}
            style={{ margin: '10px 0' }}
          >
            <Button
              size="small"
              onClick={() => {
                setFilter('all')
                setQuickQuery('')
                setScrollTop(0)
              }}
            >
              清除筛选
            </Button>
          </Empty>
        ) : (
          <div
            ref={listViewportRef}
            className={`keel-issue-list${useVirtual ? ' keel-issue-list-virtual' : ''}`}
            onScroll={handleListScroll}
            data-total-groups={visibleGroups.length}
            data-rendered-groups={virtualWindow.items.length}
          >
            {virtualWindow.topPad > 0 && (
              <div style={{ height: virtualWindow.topPad, flexShrink: 0 }} aria-hidden="true" />
            )}
            {virtualWindow.items.map((group) => {
              const expanded = isGroupExpanded(group)
              if (group.isTree) {
                const parentTarget = group.parentItem ?? pickDisplayItem(group)
                const parentActive = group.parentItem
                  ? activeItemId === group.parentItem.id
                  : group.subTickets.some((it) => it.id === activeItemId)
                const anySubNeedsHuman = group.subTickets.some(recordNeedsHuman)
                const anySubRedline = group.subTickets.some(recordIsRedline)
                const parentStatusText = anySubRedline
                  ? '红线待批'
                  : anySubNeedsHuman
                    ? '待你处理'
                    : taskDirectoryStatus(parentTarget, meta)
                const parentTone = statusToneOf(parentTarget.status, {
                  needsHuman: anySubNeedsHuman || recordNeedsHuman(parentTarget),
                  decisionStatus: parentTarget.decision_status ?? null,
                  controlMode: parentTarget.control_mode ?? null,
                  completionTarget: parentTarget.completion_target ?? null,
                })
                const parentDotTone = anySubRedline
                  ? 'failed'
                  : anySubNeedsHuman
                    ? 'waiting'
                    : parentTone
                const progressText = `${group.completedSubCount}/${group.totalSubCount}`
                const progressPct =
                  group.totalSubCount > 0
                    ? Math.round((group.completedSubCount / group.totalSubCount) * 100)
                    : 0

                return (
                  <div className="keel-issue-group keel-issue-tree" key={group.key}>
                    <div className={`keel-issue-row${parentActive ? ' active' : ''}`}>
                      <button
                        type="button"
                        className={`keel-issue-item keel-issue-primary${parentActive ? ' active' : ''}${anySubRedline ? ' is-redline' : ''}`}
                        onClick={() => onSelectItem(parentTarget)}
                        title={`${group.shortRef} ${group.title}（${progressText} · ${parentStatusText}）`}
                      >
                        <span className={`keel-status-dot ${parentDotTone}`} aria-hidden="true" />
                        <span className="keel-issue-body">
                          <span className="keel-issue-text">
                            <strong className="keel-issue-ref">{group.shortRef}</strong>
                            {stripLeadingRef(group.title, group.shortRef)}
                          </span>
                          <span className="keel-tree-meta">
                            <span className="keel-progress-well">
                              <span className="keel-progress-track" aria-hidden="true">
                                <span
                                  className="keel-progress-fill"
                                  style={{ width: `${progressPct}%` }}
                                />
                              </span>
                              <span>{progressText}</span>
                            </span>
                            {anySubRedline ? (
                              <Tag color="error" className="keel-compact-tag">
                                红线
                              </Tag>
                            ) : anySubNeedsHuman ? (
                              <span className="keel-issue-status waiting">待你处理</span>
                            ) : (
                              <span className={`keel-issue-status ${parentTone}`}>
                                {parentStatusText}
                              </span>
                            )}
                            <TaskRowFacts
                              item={group.lastChangedItem ?? parentTarget}
                              at={group.statusUpdatedAt}
                              rootEvent={group.lastRootEvent}
                              childRef={
                                group.lastChangedItem
                                  ? subTicketBadge(group.lastChangedItem)
                                  : undefined
                              }
                              tokens={sumGroupReportedTokens(group.subTickets)}
                            />
                          </span>
                        </span>
                      </button>
                      <Button
                        type="text"
                        size="small"
                        className="keel-issue-toggle"
                        aria-expanded={expanded}
                        aria-label={`${expanded ? '收起' : '展开'} ${group.shortRef} 的 ${group.subTickets.length} 个子任务`}
                        onClick={() => toggleGroup(group)}
                        icon={
                          <DownOutlined
                            className={`keel-issue-chevron${expanded ? ' expanded' : ''}`}
                          />
                        }
                      />
                    </div>

                    <SmoothCollapse open={expanded}>
                      <div className="keel-tree-children">
                        {group.subTickets.map((item) => {
                          const active = item.id === activeItemId
                          const childStatus = taskDirectoryStatus(item, meta)
                          const childTone = statusToneOf(item.status, {
                            needsHuman: recordNeedsHuman(item),
                            decisionStatus: item.decision_status ?? null,
                            controlMode: item.control_mode ?? null,
                            completionTarget: item.completion_target ?? null,
                          })
                          const subRef = subTicketBadge(item)
                          const cleanTitle = stripLeadingRef(item.title, subRef)
                          const isRedline = recordIsRedline(item)
                          return (
                            <button
                              type="button"
                              key={item.id}
                              className={`keel-tree-node${active ? ' active' : ''}${isRedline ? ' is-redline' : ''}`}
                              onClick={() => onSelectItem(item)}
                              title={`${item.shortRef} ${item.title}（${childStatus}）`}
                            >
                              <span className={`keel-status-dot ${childTone}`} aria-hidden="true" />
                              <span className="keel-issue-body">
                                <span className="keel-issue-text">
                                  <span
                                    className="keel-mono-chip"
                                    style={{ marginRight: 5, verticalAlign: '1px' }}
                                  >
                                    {subRef}
                                  </span>
                                  {cleanTitle}
                                </span>
                                <span className="keel-issue-meta">
                                  <span className={`keel-issue-status ${childTone}`}>
                                    {childStatus}
                                  </span>
                                  {renderItemInlineBadges(item)}
                                  <TaskRowFacts item={item} />
                                </span>
                              </span>
                            </button>
                          )
                        })}
                        {group.historyItems.length > 0 ? (
                          <Collapse
                            ghost
                            size="small"
                            className="keel-side-collapse"
                            items={[
                              {
                                key: 'history',
                                label: (
                                  <span style={{ fontSize: 11, color: 'var(--keel-ink-3)' }}>
                                    历史运行（{group.historyItems.length}）
                                  </span>
                                ),
                                children: (
                                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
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
                                          className={`keel-issue-child${active ? ' active' : ''}`}
                                          onClick={() => onSelectItem(item)}
                                          title={`${item.shortRef} ${item.title}（${taskDirectoryStatus(item, meta)}）`}
                                        >
                                          <span
                                            className={`keel-status-dot ${histTone}`}
                                            aria-hidden="true"
                                          />
                                          <span className="keel-issue-body">
                                            <span className="keel-issue-text">
                                              <span
                                                className="keel-meta-pill"
                                                style={{ marginRight: 5 }}
                                              >
                                                {itemTypeLabel(item)}
                                              </span>
                                              {item.title}
                                            </span>
                                            <span className="keel-issue-meta">
                                              <span className={`keel-issue-status ${histTone}`}>
                                                {taskDirectoryStatus(item, meta)}
                                              </span>
                                            </span>
                                          </span>
                                        </button>
                                      )
                                    })}
                                  </div>
                                ),
                              },
                            ]}
                          />
                        ) : null}
                      </div>
                    </SmoothCollapse>
                  </div>
                )
              }

              const groupActive = group.children.some((item) => item.id === activeItemId)
              const displayItem = pickDisplayItem(group)
              const primaryStatus = taskDirectoryStatus(displayItem, meta)
              const primaryTone = statusToneOf(displayItem.status, {
                needsHuman: recordNeedsHuman(displayItem),
                decisionStatus: displayItem.decision_status ?? null,
                controlMode: displayItem.control_mode ?? null,
                completionTarget: displayItem.completion_target ?? null,
              })
              const historyItems = group.children.filter((item) => item.id !== displayItem.id)
              const isRedline = recordIsRedline(displayItem)
              return (
                <div className="keel-issue-group" key={group.key}>
                  <div className={`keel-issue-row${groupActive ? ' active' : ''}`}>
                    <button
                      type="button"
                      className={`keel-issue-item keel-issue-primary${groupActive ? ' active' : ''}${isRedline ? ' is-redline' : ''}`}
                      onClick={() => onSelectItem(displayItem)}
                      title={`${group.shortRef} ${group.title}（${primaryStatus}）`}
                    >
                      <span
                        className={`keel-status-dot ${isRedline ? 'failed' : primaryTone}`}
                        aria-hidden="true"
                      />
                      <span className="keel-issue-body">
                        <span className="keel-issue-text">
                          <strong className="keel-issue-ref">{group.shortRef}</strong>
                          {stripLeadingRef(group.title, group.shortRef)}
                        </span>
                        <span className="keel-issue-meta">
                          <span className={`keel-issue-status ${primaryTone}`}>
                            {primaryStatus}
                          </span>
                          {renderItemInlineBadges(displayItem)}
                          <TaskRowFacts
                            item={group.lastChangedItem ?? displayItem}
                            at={group.statusUpdatedAt}
                            rootEvent={group.lastRootEvent}
                            tokens={formatReportedTokens(
                              displayItem.reported_tokens,
                              displayItem.token_usage_partial,
                            )}
                          />
                        </span>
                      </span>
                    </button>
                    {historyItems.length > 0 ? (
                      <Button
                        type="text"
                        size="small"
                        className="keel-issue-toggle"
                        aria-expanded={expanded}
                        aria-label={`${expanded ? '收起' : '展开'} ${group.shortRef} 的 ${historyItems.length} 个历史工作项`}
                        onClick={() => toggleGroup(group)}
                        icon={
                          <DownOutlined
                            className={`keel-issue-chevron${expanded ? ' expanded' : ''}`}
                          />
                        }
                      />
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
                              className={`keel-issue-child${active ? ' active' : ''}`}
                              onClick={() => onSelectItem(item)}
                              title={`${item.shortRef} ${item.title}（${taskDirectoryStatus(item, meta)}）`}
                            >
                              <span className={`keel-status-dot ${childTone}`} aria-hidden="true" />
                              <span className="keel-issue-body">
                                <span className="keel-issue-text">
                                  <span className="keel-meta-pill" style={{ marginRight: 5 }}>
                                    {itemTypeLabel(item)}
                                  </span>
                                  {stripLeadingRef(item.title, item.shortRef)}
                                </span>
                                <span className="keel-issue-meta">
                                  <span className={`keel-issue-status ${childTone}`}>
                                    {taskDirectoryStatus(item, meta)}
                                  </span>
                                </span>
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
            {virtualWindow.bottomPad > 0 && (
              <div style={{ height: virtualWindow.bottomPad, flexShrink: 0 }} aria-hidden="true" />
            )}
          </div>
        )}
      </section>

      {intakeSections.pending.length > 0 && (
        <section className="keel-side-section keel-side-intake-section" aria-label="待接单队列">
          <Collapse
            ghost
            size="small"
            className="keel-side-collapse"
            expandIconPlacement="end"
            activeKey={intakeOpen ? ['intake'] : []}
            onChange={(keys) => setIntakeOpen(keys.length > 0)}
            items={[
              {
                key: 'intake',
                label: (
                  <span className="keel-side-label">
                    <span>待接单队列</span>
                    <span className="tabular">{intakeSections.pending.length} 项</span>
                  </span>
                ),
                children: (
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
                      const issueHref = browserUrl
                        ? `${browserUrl}${project?.provider === 'gitlab' ? '/-/issues/' : '/issues/'}${item.issue_number}`
                        : null
                      return (
                        <div
                          key={`${item.status}:${item.issue_number}`}
                          className="keel-intake-card"
                        >
                          <div className="keel-intake-title">
                            {issueHref ? (
                              <a
                                href={issueHref}
                                target="_blank"
                                rel="noreferrer"
                                className="keel-issue-ref"
                                style={{ textDecoration: 'none' }}
                                title={`在远端查看 Issue #${item.issue_number}`}
                              >
                                #{item.issue_number}
                              </a>
                            ) : (
                              <strong className="keel-issue-ref">#{item.issue_number}</strong>
                            )}
                            <span>{item.issue_title}</span>
                          </div>
                          <div className="keel-intake-reason">{explain}</div>
                        </div>
                      )
                    })}
                  </div>
                ),
              },
            ]}
          />
        </section>
      )}

      {intakeSections.filtered.length > 0 && (
        <section className="keel-side-section keel-side-intake-section" aria-label="已过滤不接单">
          <Collapse
            ghost
            size="small"
            className="keel-side-collapse"
            expandIconPlacement="end"
            defaultActiveKey={[]}
            items={[
              {
                key: 'filtered',
                label: (
                  <span className="keel-side-label">
                    <span>已过滤不接单</span>
                    <span className="tabular">{intakeSections.filtered.length} 项</span>
                  </span>
                ),
                children: (
                  <div className="keel-intake-list">
                    {intakeSections.filtered.map((item) => {
                      const issueHref = browserUrl
                        ? `${browserUrl}${project?.provider === 'gitlab' ? '/-/issues/' : '/issues/'}${item.issue_number}`
                        : null
                      return (
                        <div key={`filtered:${item.issue_number}`} className="keel-intake-card">
                          <div className="keel-intake-title">
                            {issueHref ? (
                              <a
                                href={issueHref}
                                target="_blank"
                                rel="noreferrer"
                                className="keel-issue-ref"
                                style={{ textDecoration: 'none' }}
                                title={`在远端查看 Issue #${item.issue_number}`}
                              >
                                #{item.issue_number}
                              </a>
                            ) : (
                              <strong className="keel-issue-ref">#{item.issue_number}</strong>
                            )}
                            <span>{item.issue_title}</span>
                          </div>
                          <div className="keel-intake-reason">{item.reason}</div>
                        </div>
                      )
                    })}
                  </div>
                ),
              },
            ]}
          />
        </section>
      )}
    </aside>
  )
}
