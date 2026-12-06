import { Alert, theme as antdTheme, ConfigProvider, Empty, Skeleton } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { fetchJSON, postAction } from './api.js'
import { CenterTimeline, type TimelineFocusRequest } from './components/CenterTimeline.js'
import { CommandPalette } from './components/CommandPalette.js'
import { OverviewView } from './components/OverviewView.js'
import { ProjectSidebar } from './components/ProjectSidebar.js'
import { RightInspector } from './components/RightInspector.js'
import { TopBar } from './components/TopBar.js'
import { WorkflowView } from './components/WorkflowView.js'
import type {
  ConsoleMeta,
  DoctorReportResponse,
  RepoQueueIntakeItem,
  RepoQueueStatusResponse,
  RepoRecord,
  StatsResponse,
  TicketDetailResponse,
  ViewMode,
  WorkflowDetailResponse,
  WorkflowRecord,
  WorkItem,
} from './types.js'
import {
  buildTicketViewModel,
  buildWorkflowFallbackViewModel,
  type WorkspaceDetailModel,
} from './utils/detailViewModel.js'
import {
  buildRecentStatusUpdates,
  loadStatusTrackerState,
  persistStatusTrackerState,
  reconcileRepoStatusTransitions,
  type StatusTrackerState,
} from './utils/statusTransitions.js'
import { usePrefersReducedMotion } from './utils/uiHelpers.js'
import { groupByRepo, groupWorkItems, recordNeedsHuman, workItems } from './utils/workItems.js'

interface InitialHashState {
  mode: ViewMode
  repo: string | null
  itemId: string | null
  workflowId: string | null
}

interface PaneWidths {
  left: number
  right: number
}

type LoadedWorkspaceDetail =
  | {
      readonly itemKey: string
      readonly targetId: string
      readonly kind: 'ticket'
      readonly data: TicketDetailResponse
    }
  | {
      readonly itemKey: string
      readonly targetId: string
      readonly kind: 'workflow'
      readonly data: WorkflowDetailResponse
    }

interface LoadedWorkflowGraphDetail {
  readonly workflowId: string
  readonly data: WorkflowDetailResponse
}

function normalizeQueueIntakeList(raw: unknown): RepoQueueIntakeItem[] {
  if (!Array.isArray(raw)) return []
  const items: RepoQueueIntakeItem[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const rec = entry as Record<string, unknown>
    const issueNum =
      typeof rec.issue_number === 'number' ? rec.issue_number : Number(rec.issue_number)
    if (!Number.isFinite(issueNum)) continue
    const status =
      rec.status === 'queued_capacity' ||
      rec.status === 'blocked_dependency' ||
      rec.status === 'filtered_out'
        ? rec.status
        : 'filtered_out'
    items.push({
      issue_number: issueNum,
      issue_title: typeof rec.issue_title === 'string' ? rec.issue_title : '',
      status,
      reason: typeof rec.reason === 'string' ? rec.reason : '',
      blocker_numbers: Array.isArray(rec.blocker_numbers)
        ? rec.blocker_numbers.filter(
            (n): n is number => typeof n === 'number' && Number.isFinite(n),
          )
        : [],
      active_count:
        typeof rec.active_count === 'number' && Number.isFinite(rec.active_count)
          ? rec.active_count
          : null,
      concurrency_limit:
        typeof rec.concurrency_limit === 'number' && Number.isFinite(rec.concurrency_limit)
          ? rec.concurrency_limit
          : null,
      comment_id:
        typeof rec.comment_id === 'number' && Number.isFinite(rec.comment_id)
          ? rec.comment_id
          : null,
      first_seen_at: typeof rec.first_seen_at === 'string' ? rec.first_seen_at : '',
      updated_at: typeof rec.updated_at === 'string' ? rec.updated_at : '',
    })
  }
  return items
}

function normalizeQueueStatusResponse(raw: unknown): RepoQueueStatusResponse | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  if (!Array.isArray(rec.queued_capacity)) return null
  const queued = normalizeQueueIntakeList(rec.queued_capacity)
  const blocked = normalizeQueueIntakeList(rec.blocked_dependency)
  const filtered = normalizeQueueIntakeList(rec.filtered_out)
  const rawCounts =
    rec.counts && typeof rec.counts === 'object' ? (rec.counts as Record<string, unknown>) : {}
  const numOr = (val: unknown, fallback: number) =>
    typeof val === 'number' && Number.isFinite(val) ? val : fallback
  const optNum = (val: unknown) =>
    typeof val === 'number' && Number.isFinite(val) ? val : undefined
  const readyCount = optNum(rawCounts.ready)
  const pausedCount = optNum(rawCounts.paused)
  const waitingExternalCount = optNum(rawCounts.waiting_external)
  const activeWorkflowsCount = optNum(rawCounts.active_workflows)
  return {
    ...(typeof rec.ok === 'boolean' ? { ok: rec.ok } : {}),
    counts: {
      running: numOr(rawCounts.running, 0),
      ...(readyCount !== undefined ? { ready: readyCount } : {}),
      ...(pausedCount !== undefined ? { paused: pausedCount } : {}),
      ...(waitingExternalCount !== undefined ? { waiting_external: waitingExternalCount } : {}),
      waiting_human: numOr(rawCounts.waiting_human, 0),
      ...(activeWorkflowsCount !== undefined ? { active_workflows: activeWorkflowsCount } : {}),
      queued_capacity: numOr(rawCounts.queued_capacity, queued.length),
      blocked_dependency: numOr(rawCounts.blocked_dependency, blocked.length),
      filtered_out: numOr(rawCounts.filtered_out, filtered.length),
    },
    queued_capacity: queued,
    blocked_dependency: blocked,
    filtered_out: filtered,
  }
}

const DEFAULT_PANE_WIDTHS: PaneWidths = { left: 264, right: 364 }
const LEFT_WIDTH_MIN = 210
const LEFT_WIDTH_MAX = 380
const RIGHT_WIDTH_MIN = 300
const RIGHT_WIDTH_MAX = 520
const NARROW_DESKTOP_BREAKPOINT = 1120
const NARROW_LEFT_WIDTH_MIN = 210
const NARROW_LEFT_WIDTH_MAX = 260
const NARROW_RIGHT_WIDTH_MIN = 280
const NARROW_RIGHT_WIDTH_MAX = 360

function getPaneWidthBounds(viewportWidth?: number) {
  const width =
    viewportWidth ??
    (typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth > 0
      ? window.innerWidth
      : 1440)
  if (width <= NARROW_DESKTOP_BREAKPOINT) {
    return {
      leftMin: NARROW_LEFT_WIDTH_MIN,
      leftMax: NARROW_LEFT_WIDTH_MAX,
      rightMin: NARROW_RIGHT_WIDTH_MIN,
      rightMax: NARROW_RIGHT_WIDTH_MAX,
    }
  }
  return {
    leftMin: LEFT_WIDTH_MIN,
    leftMax: LEFT_WIDTH_MAX,
    rightMin: RIGHT_WIDTH_MIN,
    rightMax: RIGHT_WIDTH_MAX,
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function workItemKey(item: WorkItem): string {
  return `${item.item_type}:${item.ticket_task_id ?? item.id}:${item.workflow_id ?? ''}`
}

function readStoredPaneWidths(): PaneWidths {
  try {
    const raw = localStorage.getItem('keel-pane-widths')
    if (!raw) return DEFAULT_PANE_WIDTHS
    const parsed = JSON.parse(raw) as Partial<PaneWidths>
    return {
      left:
        typeof parsed.left === 'number'
          ? clamp(parsed.left, LEFT_WIDTH_MIN, LEFT_WIDTH_MAX)
          : DEFAULT_PANE_WIDTHS.left,
      right:
        typeof parsed.right === 'number'
          ? clamp(parsed.right, NARROW_RIGHT_WIDTH_MIN, RIGHT_WIDTH_MAX)
          : DEFAULT_PANE_WIDTHS.right,
    }
  } catch {
    return DEFAULT_PANE_WIDTHS
  }
}

function resolveInitialTheme(): boolean {
  try {
    const saved = localStorage.getItem('keel-theme')
    if (saved === 'dark') return true
    if (saved === 'light') return false
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return window.matchMedia('(prefers-color-scheme: dark)').matches
    }
  } catch {
    // 忽略存储异常
  }
  return false
}

function parseInitialHash(): InitialHashState {
  const raw = window.location.hash.replace(/^#/, '')
  const params = new URLSearchParams(raw)
  const modeRaw = params.get('mode')
  const mode: ViewMode =
    modeRaw === 'overview' || modeRaw === 'workflow' || modeRaw === 'workspace'
      ? modeRaw
      : 'workspace'
  return {
    mode,
    repo: params.get('repo'),
    itemId: params.get('item') ?? params.get('task'),
    workflowId: params.get('workflow'),
  }
}

export function App() {
  const initial = useMemo(() => parseInitialHash(), [])
  const [viewMode, setViewMode] = useState<ViewMode>(initial.mode)
  const [isDark, setIsDark] = useState<boolean>(resolveInitialTheme)
  const [autoRefresh, setAutoRefresh] = useState(true)
  const [searchOpen, setSearchOpen] = useState(false)
  const reducedMotion = usePrefersReducedMotion()

  const [meta, setMeta] = useState<ConsoleMeta | null>(null)
  const [doctor, setDoctor] = useState<DoctorReportResponse | null>(null)
  const [doctorLoading, setDoctorLoading] = useState(false)
  const [repos, setRepos] = useState<readonly RepoRecord[]>([])
  const [workflows, setWorkflows] = useState<readonly WorkflowRecord[]>([])
  const [stats, setStats] = useState<StatsResponse | null>(null)
  const [statsError, setStatsError] = useState(false)

  const [workflowsError, setWorkflowsError] = useState('')
  const [syncing, setSyncing] = useState(true)
  const [lastSyncText, setLastSyncText] = useState('同步中…')

  const [selectedRepo, setSelectedRepo] = useState<string | null>(initial.repo)
  const [selectedItemId, setSelectedItemId] = useState<string | null>(initial.itemId)
  const [selectedWorkflowId, setSelectedWorkflowId] = useState<string | null>(initial.workflowId)

  // 工作台详情与工作流图谱详情彻底分离，且工作台详情必须携带 itemKey 校验身份
  const [loadedDetail, setLoadedDetail] = useState<LoadedWorkspaceDetail | null>(null)
  const [graphWorkflowDetail, setGraphWorkflowDetail] = useState<LoadedWorkflowGraphDetail | null>(
    null,
  )
  const [detailLoading, setDetailLoading] = useState(false)
  const [showTopProgress, setShowTopProgress] = useState(false)
  const [detailError, setDetailError] = useState<{ itemKey: string; message: string } | null>(null)
  const [workflowGraphError, setWorkflowGraphError] = useState<{
    workflowId: string
    message: string
  } | null>(null)
  const [focusRequest, setFocusRequest] = useState<TimelineFocusRequest | null>(null)
  const [recordsComplete, setRecordsComplete] = useState(false)
  const [queueStatus, setQueueStatus] = useState<{
    repoId: string
    data: RepoQueueStatusResponse
  } | null>(null)

  const [paneWidths, setPaneWidths] = useState<PaneWidths>(readStoredPaneWidths)
  const [paneBounds, setPaneBounds] = useState(() => getPaneWidthBounds())
  const [resizingSide, setResizingSide] = useState<'left' | 'right' | null>(null)
  const workspaceRef = useRef<HTMLDivElement | null>(null)
  const leftSplitterRef = useRef<HTMLHRElement | null>(null)
  const rightSplitterRef = useRef<HTMLHRElement | null>(null)
  const dragStateRef = useRef<{
    side: 'left' | 'right'
    startX: number
    lastClientX: number
    startWidth: number
    currentWidths: PaneWidths
    rafId: number | null
  } | null>(null)
  const paneWidthsRef = useRef<PaneWidths>(paneWidths)
  paneWidthsRef.current = paneWidths

  const recordsSeqRef = useRef(0)
  const recordsInFlightRef = useRef(false)
  const focusSeqRef = useRef(0)
  const inFlightDetailKeysRef = useRef<Set<string>>(new Set())
  const detailSeqByKeyRef = useRef<Map<string, number>>(new Map())
  const inFlightGraphIdsRef = useRef<Set<string>>(new Set())
  const graphSeqByIdRef = useRef<Map<string, number>>(new Map())
  const activeItemKeyRef = useRef<string | null>(null)
  const activeRepoIdRef = useRef<string | null>(null)
  const inFlightQueueReposRef = useRef<Set<string>>(new Set())
  const queueSeqByRepoRef = useRef<Map<string, number>>(new Map())
  const selectedWorkflowIdRef = useRef<string | null>(selectedWorkflowId)
  selectedWorkflowIdRef.current = selectedWorkflowId
  const lastItemByRepoRef = useRef<Map<string, string>>(new Map())

  // ─── 跟手分栏拖拽（拖拽期间直接改 CSS 变量 + RAF 合帧，松手才提交 React 状态） ───
  const persistWidths = useCallback((next: PaneWidths) => {
    try {
      localStorage.setItem('keel-pane-widths', JSON.stringify(next))
    } catch {
      // 忽略存储异常
    }
  }, [])

  const applyCssWidths = useCallback((widths: PaneWidths) => {
    const el = workspaceRef.current
    if (!el) return
    const bounds = getPaneWidthBounds()
    const nextLeft = clamp(widths.left, bounds.leftMin, bounds.leftMax)
    const nextRight = clamp(widths.right, bounds.rightMin, bounds.rightMax)
    el.style.setProperty('--keel-left-w', `${nextLeft}px`)
    el.style.setProperty('--keel-right-w', `${nextRight}px`)
    leftSplitterRef.current?.setAttribute('aria-valuenow', String(nextLeft))
    rightSplitterRef.current?.setAttribute('aria-valuenow', String(nextRight))
  }, [])

  // 视口宽度跨越 1120px 断点时同步分栏有效上下限与当前渲染/拖拽宽度
  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const onResize = () => {
      const nextBounds = getPaneWidthBounds(window.innerWidth)
      setPaneBounds(nextBounds)
      if (dragStateRef.current) {
        const clamped = {
          left: clamp(
            dragStateRef.current.currentWidths.left,
            nextBounds.leftMin,
            nextBounds.leftMax,
          ),
          right: clamp(
            dragStateRef.current.currentWidths.right,
            nextBounds.rightMin,
            nextBounds.rightMax,
          ),
        }
        dragStateRef.current.currentWidths = clamped
        dragStateRef.current.startWidth =
          dragStateRef.current.side === 'left' ? clamped.left : clamped.right
        dragStateRef.current.startX = dragStateRef.current.lastClientX
        setPaneWidths(clamped)
        applyCssWidths(clamped)
      } else {
        applyCssWidths(paneWidthsRef.current)
      }
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [applyCssWidths])

  // 同步主题到 DOM；若用户未显式固定，随系统外观自动变化
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light')
  }, [isDark])

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onSchemeChange = (e: MediaQueryListEvent) => {
      try {
        if (!localStorage.getItem('keel-theme')) {
          setIsDark(e.matches)
        }
      } catch {
        // 忽略存储异常
      }
    }
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onSchemeChange)
      return () => mq.removeEventListener('change', onSchemeChange)
    }
    mq.addListener(onSchemeChange)
    return () => mq.removeListener(onSchemeChange)
  }, [])

  const handleToggleTheme = useCallback(() => {
    setIsDark((prev) => {
      const next = !prev
      try {
        localStorage.setItem('keel-theme', next ? 'dark' : 'light')
      } catch {
        // 忽略存储异常
      }
      return next
    })
  }, [])

  // 全局 ⌘K / Ctrl+K 搜索快捷键（中文输入法组词态不抢键）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.key === 'Process' || e.keyCode === 229) return
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setSearchOpen((prev) => !prev)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const items = useMemo(() => workItems(workflows), [workflows])
  const groups = useMemo(() => groupWorkItems(items, workflows), [items, workflows])
  const parentWorkflowItemsById = useMemo(() => {
    const map = new Map<string, WorkItem>()
    for (const g of groups) {
      if (g.parentItem) map.set(g.parentItem.id, g.parentItem)
    }
    return map
  }, [groups])
  const projects = useMemo(
    () => groupByRepo(items, repos, workflows, meta),
    [items, repos, workflows, meta],
  )

  const [statusTracker, setStatusTracker] = useState<StatusTrackerState>(() =>
    loadStatusTrackerState(),
  )

  useEffect(() => {
    if (!recordsComplete || projects.length === 0) return
    setStatusTracker((prev) => {
      let next = prev
      let anyChanged = false
      for (const proj of projects) {
        if (proj.items.length === 0) continue
        const res = reconcileRepoStatusTransitions(next, proj.repo, proj.items, meta)
        if (res.changed) {
          next = res.state
          anyChanged = true
        }
      }
      if (anyChanged) persistStatusTrackerState(next)
      return anyChanged ? next : prev
    })
  }, [recordsComplete, projects, meta])

  const activeProject = useMemo(() => {
    if (projects.length === 0) return null
    if (selectedRepo) {
      const found = projects.find((p) => p.repo === selectedRepo)
      if (found) return found
    }
    if (selectedItemId) {
      const item =
        items.find((i) => i.id === selectedItemId) ?? parentWorkflowItemsById.get(selectedItemId)
      if (item) {
        const byItem = projects.find((p) => p.repo === item.repo)
        if (byItem) return byItem
      }
    }
    return projects.find((p) => p.items.length > 0) ?? projects[0] ?? null
  }, [projects, selectedRepo, selectedItemId, items, parentWorkflowItemsById])

  const projectItems = useMemo(() => activeProject?.items ?? [], [activeProject])
  const recentUpdates = useMemo(() => {
    if (!activeProject) return []
    return buildRecentStatusUpdates(
      projectItems,
      statusTracker.events[activeProject.repo] ?? [],
      meta,
    )
  }, [activeProject, projectItems, statusTracker, meta])

  // 严格只从当前选中项目挑选工作项；空项目绝不回退到其他仓库；未完成全量加载时不把显式深链回退到其他项
  const activeItem = useMemo(() => {
    if (selectedItemId) {
      const foundInProj = projectItems.find((i) => i.id === selectedItemId)
      if (foundInProj) return foundInProj
      const parentItem = parentWorkflowItemsById.get(selectedItemId)
      if (parentItem && (!activeProject || parentItem.repo === activeProject.repo)) {
        return parentItem
      }
      if (!selectedRepo) {
        const foundAnywhere = items.find((i) => i.id === selectedItemId) ?? parentItem
        if (foundAnywhere) return foundAnywhere
      }
      if (!recordsComplete) return null
    }
    if (activeProject) {
      return projectItems.find(recordNeedsHuman) ?? projectItems[0] ?? null
    }
    return items.find(recordNeedsHuman) ?? items[0] ?? null
  }, [
    selectedItemId,
    selectedRepo,
    activeProject,
    projectItems,
    items,
    parentWorkflowItemsById,
    recordsComplete,
  ])

  const unresolvedDeepLink = Boolean(
    !recordsComplete && selectedItemId && activeItem?.id !== selectedItemId,
  )

  // 首次加载（即使部分接口失败）无显式 #item 时立即锁定首项，避免下轮被待人工项抢走；
  // 显式深链 #item=xxx 仅在最近一次同步双接口都成功确认其确实不存在时才回退并改写选中项
  useEffect(() => {
    if (!activeItem) return
    if (!selectedItemId) {
      setSelectedItemId(activeItem.id)
      return
    }
    if (recordsComplete && selectedItemId !== activeItem.id) {
      setSelectedItemId(activeItem.id)
    }
  }, [recordsComplete, selectedItemId, activeItem])

  const activeItemKey = activeItem ? workItemKey(activeItem) : null
  activeItemKeyRef.current = activeItemKey

  const activeItemByKey = useMemo(() => {
    const map = new Map<string, WorkItem>()
    for (const item of items) {
      map.set(workItemKey(item), item)
    }
    for (const parent of parentWorkflowItemsById.values()) {
      map.set(workItemKey(parent), parent)
    }
    return map
  }, [items, parentWorkflowItemsById])
  const activeItemRef = useRef<WorkItem | null>(activeItem)
  activeItemRef.current = activeItem
  const activeItemByKeyRef = useRef(activeItemByKey)
  activeItemByKeyRef.current = activeItemByKey

  // 记录每个仓库最后查看的工作项（部分同步期间不拿临时回退项覆盖记录）
  useEffect(() => {
    if (activeItem?.repo && !unresolvedDeepLink) {
      lastItemByRepoRef.current.set(activeItem.repo, activeItem.id)
    }
  }, [activeItem?.repo, activeItem?.id, unresolvedDeepLink])

  // 同步 URL Hash（存在未决深链时保留原 item 与已解析的 repo，同时让 mode 与 workflow 跟随用户切换）
  useEffect(() => {
    const params = new URLSearchParams()
    params.set('mode', viewMode)
    const currentHashRepo = new URLSearchParams(window.location.hash.replace(/^#/, '')).get('repo')
    const hashRepo = unresolvedDeepLink ? (selectedRepo ?? currentHashRepo) : activeProject?.repo
    if (hashRepo) params.set('repo', hashRepo)
    const hashItemId = unresolvedDeepLink ? selectedItemId : activeItem?.id
    if (hashItemId) params.set('item', hashItemId)
    if (viewMode === 'workflow' && selectedWorkflowId) params.set('workflow', selectedWorkflowId)
    const nextHash = `#${params.toString()}`
    if (window.location.hash !== nextHash) {
      window.history.replaceState(null, '', nextHash)
    }
  }, [
    unresolvedDeepLink,
    selectedRepo,
    selectedItemId,
    viewMode,
    activeProject,
    activeItem,
    selectedWorkflowId,
  ])

  const loadRecords = useCallback(async (silent = false) => {
    if (silent && recordsInFlightRef.current) return
    const nextSeq = recordsSeqRef.current + 1
    recordsSeqRef.current = nextSeq
    recordsInFlightRef.current = true
    if (!silent) setSyncing(true)
    try {
      const res = await fetchJSON<{ workflows: WorkflowRecord[]; repos?: RepoRecord[] }>(
        '/api/workflows',
      )
      if (recordsSeqRef.current !== nextSeq) return
      setWorkflows(res.workflows ?? [])
      setRepos(res.repos ?? [])
      setWorkflowsError('')
      const nowClock = new Date().toLocaleTimeString('zh-CN', { hour12: false })
      setLastSyncText(`已同步 · ${nowClock}`)
      setRecordsComplete(true)
    } catch (err) {
      if (recordsSeqRef.current !== nextSeq) return
      setWorkflowsError(err instanceof Error ? err.message : '无法加载工作流')
      const nowClock = new Date().toLocaleTimeString('zh-CN', { hour12: false })
      setLastSyncText(`同步异常 · ${nowClock}`)
      setRecordsComplete(false)
    } finally {
      if (recordsSeqRef.current === nextSeq) {
        recordsInFlightRef.current = false
        setSyncing(false)
      }
    }
  }, [])

  const loadStats = useCallback(async () => {
    try {
      const s = await fetchJSON<StatsResponse>('/api/stats')
      setStats(s)
      setStatsError(false)
    } catch {
      setStatsError(true)
    }
  }, [])

  const loadDoctor = useCallback(async (refresh = false) => {
    if (refresh) setDoctorLoading(true)
    try {
      const report = await fetchJSON<DoctorReportResponse>(
        refresh ? '/api/doctor?refresh=1' : '/api/doctor',
      )
      if (report && report.format === 'keel-doctor/v1' && Array.isArray(report.harnesses)) {
        setDoctor(report)
      }
    } catch {
      // 宿主机 doctor 探测失败不阻断控制台主视图渲染
    } finally {
      if (refresh) setDoctorLoading(false)
    }
  }, [])

  const loadActiveDetail = useCallback(async (item: WorkItem | null, silent = false) => {
    if (!item) {
      setLoadedDetail(null)
      setDetailError(null)
      setDetailLoading(false)
      setShowTopProgress(false)
      return
    }
    const targetKey = workItemKey(item)
    // 同一个目标已在请求中时，跳过重复静默轮询，避免慢响应（>5s）被覆盖或打断
    if (silent && inFlightDetailKeysRef.current.has(targetKey)) return

    const nextSeq = (detailSeqByKeyRef.current.get(targetKey) ?? 0) + 1
    detailSeqByKeyRef.current.set(targetKey, nextSeq)
    inFlightDetailKeysRef.current.add(targetKey)
    if (!silent) setDetailLoading(true)
    setDetailError((prev) => (prev?.itemKey === targetKey ? null : prev))

    const isLatestForTarget = () =>
      activeItemKeyRef.current === targetKey && detailSeqByKeyRef.current.get(targetKey) === nextSeq

    try {
      if (item.item_type === 'ticket' && item.ticket_task_id) {
        const data = await fetchJSON<TicketDetailResponse>(
          `/api/tickets/${encodeURIComponent(item.ticket_task_id)}`,
        )
        if (!isLatestForTarget()) return
        setLoadedDetail({
          itemKey: targetKey,
          targetId: data.ticket.id,
          kind: 'ticket',
          data,
        })
        setDetailError(null)
      } else if (item.workflow_id) {
        const data = await fetchJSON<WorkflowDetailResponse>(
          `/api/workflows/${encodeURIComponent(item.workflow_id)}`,
        )
        if (!isLatestForTarget()) return
        setLoadedDetail({
          itemKey: targetKey,
          targetId: data.workflow.id,
          kind: 'workflow',
          data,
        })
        setDetailError(null)
      }
    } catch (err) {
      if (!isLatestForTarget()) return
      setDetailError({
        itemKey: targetKey,
        message: err instanceof Error ? err.message : '加载详情失败',
      })
    } finally {
      if (detailSeqByKeyRef.current.get(targetKey) === nextSeq) {
        inFlightDetailKeysRef.current.delete(targetKey)
        if (activeItemKeyRef.current === targetKey) {
          setDetailLoading(false)
          setShowTopProgress(false)
        }
      }
    }
  }, [])

  // 切换工作项超过 120ms 才展示顶部 2px 进度线，快请求零闪烁
  useEffect(() => {
    if (!detailLoading) {
      setShowTopProgress(false)
      return undefined
    }
    const timer = window.setTimeout(() => setShowTopProgress(true), 120)
    return () => window.clearTimeout(timer)
  }, [detailLoading])

  const loadWorkflowGraphDetail = useCallback(async (workflowId: string | null, silent = false) => {
    if (!workflowId) {
      setGraphWorkflowDetail(null)
      setWorkflowGraphError(null)
      return
    }
    if (silent && inFlightGraphIdsRef.current.has(workflowId)) return
    const nextSeq = (graphSeqByIdRef.current.get(workflowId) ?? 0) + 1
    graphSeqByIdRef.current.set(workflowId, nextSeq)
    inFlightGraphIdsRef.current.add(workflowId)
    setWorkflowGraphError((prev) => (prev?.workflowId === workflowId ? null : prev))

    const isLatestForWorkflow = () =>
      selectedWorkflowIdRef.current === workflowId &&
      graphSeqByIdRef.current.get(workflowId) === nextSeq

    try {
      const data = await fetchJSON<WorkflowDetailResponse>(
        `/api/workflows/${encodeURIComponent(workflowId)}`,
      )
      if (!isLatestForWorkflow()) return
      setGraphWorkflowDetail({ workflowId, data })
      setWorkflowGraphError(null)
    } catch (err) {
      if (!isLatestForWorkflow()) return
      setWorkflowGraphError({
        workflowId,
        message: err instanceof Error ? err.message : '加载工作流失败',
      })
    } finally {
      if (graphSeqByIdRef.current.get(workflowId) === nextSeq) {
        inFlightGraphIdsRef.current.delete(workflowId)
      }
    }
  }, [])

  const activeRepoId = activeProject?.repoId ?? null
  activeRepoIdRef.current = activeRepoId

  const loadRepoQueueStatus = useCallback(async (repoId: string | null, silent = false) => {
    if (!repoId) {
      setQueueStatus(null)
      return
    }
    if (silent && inFlightQueueReposRef.current.has(repoId)) return
    const nextSeq = (queueSeqByRepoRef.current.get(repoId) ?? 0) + 1
    queueSeqByRepoRef.current.set(repoId, nextSeq)
    inFlightQueueReposRef.current.add(repoId)
    try {
      const raw = await fetchJSON<unknown>(`/api/repos/${encodeURIComponent(repoId)}/queue-status`)
      if (activeRepoIdRef.current !== repoId || queueSeqByRepoRef.current.get(repoId) !== nextSeq) {
        return
      }
      const data = normalizeQueueStatusResponse(raw)
      if (data) {
        setQueueStatus({ repoId, data })
      }
    } catch {
      // 队列可见性属于补充信息；接口不可用时静默降级，不打断工作台主流程
    } finally {
      if (queueSeqByRepoRef.current.get(repoId) === nextSeq) {
        inFlightQueueReposRef.current.delete(repoId)
      }
    }
  }, [])

  // 初始加载 meta、工作项与宿主 Harness 状态
  useEffect(() => {
    void fetchJSON<ConsoleMeta>('/api/meta')
      .then((m) => setMeta(m))
      .catch(() => undefined)
    void loadDoctor(false)
    void loadRecords(false)
  }, [loadRecords, loadDoctor])

  // 选中项或视图切换时按需加载详情：各视图依赖隔离，避免无关 workflow 轮询重排打断工作台慢详情加载
  const firstWorkflowId = workflows[0]?.id ?? null
  useEffect(() => {
    if (viewMode !== 'workspace') return
    const target = activeItemKey ? (activeItemByKeyRef.current.get(activeItemKey) ?? null) : null
    void loadActiveDetail(target, false)
  }, [viewMode, activeItemKey, loadActiveDetail])

  useEffect(() => {
    if (viewMode !== 'workspace') return
    void loadRepoQueueStatus(activeRepoId, false)
  }, [viewMode, activeRepoId, loadRepoQueueStatus])

  useEffect(() => {
    if (viewMode !== 'overview') return
    void loadStats()
  }, [viewMode, loadStats])

  useEffect(() => {
    if (viewMode === 'workflow' && !selectedWorkflowId && firstWorkflowId) {
      setSelectedWorkflowId(firstWorkflowId)
    }
  }, [viewMode, selectedWorkflowId, firstWorkflowId])

  useEffect(() => {
    if (viewMode !== 'workflow') return
    void loadWorkflowGraphDetail(selectedWorkflowId, false)
  }, [viewMode, selectedWorkflowId, loadWorkflowGraphDetail])

  // 5 秒静默轮询
  useEffect(() => {
    if (!autoRefresh) return undefined
    const timer = window.setInterval(() => {
      if (document.hidden) return
      void loadRecords(true)
      if (viewMode === 'workspace') {
        if (activeItemRef.current) void loadActiveDetail(activeItemRef.current, true)
        if (activeRepoIdRef.current) void loadRepoQueueStatus(activeRepoIdRef.current, true)
      } else if (viewMode === 'overview') {
        void loadStats()
      } else if (viewMode === 'workflow' && selectedWorkflowId) {
        void loadWorkflowGraphDetail(selectedWorkflowId, true)
      }
    }, 5000)
    return () => window.clearInterval(timer)
  }, [
    autoRefresh,
    viewMode,
    selectedWorkflowId,
    loadRecords,
    loadActiveDetail,
    loadRepoQueueStatus,
    loadStats,
    loadWorkflowGraphDetail,
  ])

  // 仅当已加载详情的 itemKey 与当前 activeItemKey 完全一致时才构建可写的工作台模型
  const matchedLoadedDetail =
    loadedDetail && activeItemKey && loadedDetail.itemKey === activeItemKey ? loadedDetail : null

  const detailModel: WorkspaceDetailModel | null = useMemo(() => {
    if (!matchedLoadedDetail) return null
    if (matchedLoadedDetail.kind === 'ticket') {
      return buildTicketViewModel(matchedLoadedDetail.data, meta)
    }
    return buildWorkflowFallbackViewModel(matchedLoadedDetail.data, meta)
  }, [matchedLoadedDetail, meta])

  const activeDetailError =
    detailError && activeItemKey && detailError.itemKey === activeItemKey ? detailError.message : ''

  const matchedGraphDetail =
    graphWorkflowDetail &&
    selectedWorkflowId &&
    graphWorkflowDetail.workflowId === selectedWorkflowId
      ? graphWorkflowDetail.data
      : null

  const activeWorkflowGraphError =
    workflowGraphError && selectedWorkflowId && workflowGraphError.workflowId === selectedWorkflowId
      ? workflowGraphError.message
      : ''

  const handleChangeViewMode = useCallback((mode: ViewMode) => {
    if (mode === 'workflow' && activeItemRef.current?.workflow_id) {
      setSelectedWorkflowId(activeItemRef.current.workflow_id)
    }
    setViewMode(mode)
  }, [])

  const handleSelectProject = useCallback(
    (repo: string) => {
      setFocusRequest(null)
      setSelectedRepo(repo)
      const proj = projects.find((p) => p.repo === repo)
      const rememberedId = lastItemByRepoRef.current.get(repo)
      const remembered = rememberedId ? proj?.items.find((it) => it.id === rememberedId) : undefined
      const fallback = proj?.items.find(recordNeedsHuman) ?? proj?.items[0]
      setSelectedItemId(remembered?.id ?? fallback?.id ?? null)
    },
    [projects],
  )

  const handleSelectItem = useCallback((item: WorkItem) => {
    setFocusRequest(null)
    setSelectedRepo(item.repo)
    setSelectedItemId(item.id)
    setViewMode('workspace')
  }, [])

  const handleJumpToTaskId = useCallback(
    (taskId: string) => {
      const found = items.find((i) => i.id === taskId || i.ticket_task_id === taskId)
      if (found) handleSelectItem(found)
    },
    [items, handleSelectItem],
  )

  const handleJumpNextNeedsHuman = useCallback(() => {
    const waitingItems = items.filter(recordNeedsHuman)
    if (waitingItems.length === 0) return
    const currId = activeItemRef.current?.id
    const idx = currId ? waitingItems.findIndex((item) => item.id === currId) : -1
    const next = waitingItems[(idx + 1) % waitingItems.length]
    if (next) handleSelectItem(next)
  }, [items, handleSelectItem])

  const handleManualRefresh = useCallback(() => {
    void loadRecords(false)
    void loadDoctor(false)
    if (viewMode === 'workspace') {
      void loadActiveDetail(activeItemRef.current, false)
      void loadRepoQueueStatus(activeRepoIdRef.current, false)
    } else if (viewMode === 'overview') void loadStats()
    else if (viewMode === 'workflow') void loadWorkflowGraphDetail(selectedWorkflowId, false)
  }, [
    viewMode,
    selectedWorkflowId,
    loadRecords,
    loadDoctor,
    loadActiveDetail,
    loadRepoQueueStatus,
    loadStats,
    loadWorkflowGraphDetail,
  ])

  const handleLogout = async () => {
    try {
      await postAction('/api/logout', {})
    } finally {
      window.location.replace('/login')
    }
  }

  const handleFocusTimelineEvent = useCallback((eventId: string) => {
    focusSeqRef.current += 1
    setFocusRequest({ eventId, seq: focusSeqRef.current })
  }, [])

  const handleFocusConsumed = useCallback((seq: number) => {
    setFocusRequest((prev) => (prev && prev.seq === seq ? null : prev))
  }, [])

  const startResize = (side: 'left' | 'right', e: ReactPointerEvent<HTMLHRElement>) => {
    e.preventDefault()
    e.currentTarget.setPointerCapture?.(e.pointerId)
    const bounds = getPaneWidthBounds()
    const selector = side === 'left' ? '.keel-col-left' : '.keel-col-right'
    const measuredWidth =
      workspaceRef.current?.querySelector(selector)?.getBoundingClientRect().width ?? 0
    const startWidth =
      measuredWidth > 0
        ? Math.round(measuredWidth)
        : side === 'left'
          ? clamp(paneWidthsRef.current.left, bounds.leftMin, bounds.leftMax)
          : clamp(paneWidthsRef.current.right, bounds.rightMin, bounds.rightMax)
    dragStateRef.current = {
      side,
      startX: e.clientX,
      lastClientX: e.clientX,
      startWidth,
      currentWidths: {
        ...paneWidthsRef.current,
        [side]: startWidth,
      },
      rafId: null,
    }
    setResizingSide(side)
  }

  const moveResize = (e: ReactPointerEvent<HTMLHRElement>) => {
    const drag = dragStateRef.current
    if (!drag) return
    drag.lastClientX = e.clientX
    const bounds = getPaneWidthBounds()
    const dx = e.clientX - drag.startX
    if (drag.side === 'left') {
      drag.currentWidths = {
        ...drag.currentWidths,
        left: clamp(drag.startWidth + dx, bounds.leftMin, bounds.leftMax),
      }
    } else {
      drag.currentWidths = {
        ...drag.currentWidths,
        right: clamp(drag.startWidth - dx, bounds.rightMin, bounds.rightMax),
      }
    }
    if (drag.rafId === null) {
      drag.rafId = window.requestAnimationFrame(() => {
        if (!dragStateRef.current) return
        dragStateRef.current.rafId = null
        applyCssWidths(dragStateRef.current.currentWidths)
      })
    }
  }

  const endResize = (e: ReactPointerEvent<HTMLHRElement>) => {
    const drag = dragStateRef.current
    if (!drag) return
    if (drag.rafId !== null) window.cancelAnimationFrame(drag.rafId)
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
    const finalWidths = drag.currentWidths
    dragStateRef.current = null
    setResizingSide(null)
    applyCssWidths(finalWidths)
    setPaneWidths(finalWidths)
    persistWidths(finalWidths)
  }

  const resetPaneWidth = (side: 'left' | 'right') => {
    const bounds = getPaneWidthBounds()
    const next = {
      ...paneWidthsRef.current,
      [side]:
        side === 'left'
          ? clamp(DEFAULT_PANE_WIDTHS.left, bounds.leftMin, bounds.leftMax)
          : clamp(DEFAULT_PANE_WIDTHS.right, bounds.rightMin, bounds.rightMax),
    }
    applyCssWidths(next)
    setPaneWidths(next)
    persistWidths(next)
  }

  const handleSplitterKey = (side: 'left' | 'right', e: ReactKeyboardEvent<HTMLHRElement>) => {
    const step = e.shiftKey ? 24 : 12
    if (e.key === 'Enter' || e.key === 'Home') {
      e.preventDefault()
      resetPaneWidth(side)
      return
    }
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    const bounds = getPaneWidthBounds()
    const selector = side === 'left' ? '.keel-col-left' : '.keel-col-right'
    const measuredWidth =
      workspaceRef.current?.querySelector(selector)?.getBoundingClientRect().width ?? 0
    const baseWidth =
      measuredWidth > 0
        ? Math.round(measuredWidth)
        : side === 'left'
          ? clamp(paneWidthsRef.current.left, bounds.leftMin, bounds.leftMax)
          : clamp(paneWidthsRef.current.right, bounds.rightMin, bounds.rightMax)
    const delta = e.key === 'ArrowRight' ? step : -step
    const next =
      side === 'left'
        ? {
            ...paneWidthsRef.current,
            left: clamp(baseWidth + delta, bounds.leftMin, bounds.leftMax),
          }
        : {
            ...paneWidthsRef.current,
            right: clamp(baseWidth - delta, bounds.rightMin, bounds.rightMax),
          }
    applyCssWidths(next)
    setPaneWidths(next)
    persistWidths(next)
  }

  const effectiveLeftWidth = clamp(paneWidths.left, paneBounds.leftMin, paneBounds.leftMax)
  const effectiveRightWidth = clamp(paneWidths.right, paneBounds.rightMin, paneBounds.rightMax)

  const syncStatus: 'ok' | 'partial' | 'error' | 'loading' = syncing
    ? 'loading'
    : workflowsError
      ? 'error'
      : 'ok'

  const workspaceStyle = {
    '--keel-left-w': `${effectiveLeftWidth}px`,
    '--keel-right-w': `${effectiveRightWidth}px`,
  } as CSSProperties

  return (
    <ConfigProvider
      locale={zhCN}
      theme={{
        algorithm: isDark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
        token: {
          colorPrimary: '#0d8a65',
          borderRadius: 8,
          fontFamily:
            '-apple-system, BlinkMacSystemFont, "Inter", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
          ...(reducedMotion
            ? { motion: false }
            : {
                motionDurationFast: '0.12s',
                motionDurationMid: '0.18s',
                motionDurationSlow: '0.24s',
                motionEaseOut: 'cubic-bezier(0.22, 1, 0.36, 1)',
                motionEaseInOut: 'cubic-bezier(0.4, 0, 0.2, 1)',
              }),
        },
      }}
    >
      <div className="keel-shell">
        <TopBar
          viewMode={viewMode}
          onChangeViewMode={handleChangeViewMode}
          projects={projects}
          activeProject={activeProject}
          onSelectProject={handleSelectProject}
          activeItem={activeItem}
          projectItems={projectItems}
          onSelectItem={handleSelectItem}
          onOpenSearch={() => setSearchOpen(true)}
          syncStatus={syncStatus}
          syncText={lastSyncText}
          autoRefresh={autoRefresh}
          onToggleAutoRefresh={setAutoRefresh}
          onManualRefresh={handleManualRefresh}
          isDark={isDark}
          onToggleTheme={handleToggleTheme}
          onLogout={() => void handleLogout()}
          onJumpNextNeedsHuman={handleJumpNextNeedsHuman}
          doctor={doctor}
          doctorLoading={doctorLoading}
          onRefreshDoctor={() => void loadDoctor(true)}
        />

        {showTopProgress && <div className="keel-top-progress" aria-hidden="true" />}

        {workflowsError && <Alert type="warning" banner title={workflowsError} />}

        {viewMode === 'overview' && (
          <OverviewView
            stats={stats}
            statsError={statsError}
            items={items}
            projects={projects}
            meta={meta}
            doctor={doctor}
            doctorLoading={doctorLoading}
            onRefreshDoctor={() => void loadDoctor(true)}
            onSelectItem={handleSelectItem}
            onSelectProject={(repo) => {
              handleSelectProject(repo)
              setViewMode('workspace')
            }}
          />
        )}

        {viewMode === 'workflow' && (
          <WorkflowView
            workflows={workflows}
            selectedWorkflowId={selectedWorkflowId}
            detail={matchedGraphDetail}
            meta={meta}
            error={workflowsError || activeWorkflowGraphError}
            onSelectWorkflow={(id) => setSelectedWorkflowId(id)}
            onOpenTicket={(tid) => handleJumpToTaskId(tid)}
            onActionSuccess={(wfId) => {
              void loadRecords(false)
              void loadWorkflowGraphDetail(wfId, false)
            }}
          />
        )}

        {viewMode === 'workspace' && (
          <div
            ref={workspaceRef}
            className="keel-workspace keel-view-enter"
            style={workspaceStyle}
            data-resizing={resizingSide !== null ? 'true' : undefined}
          >
            <ProjectSidebar
              project={activeProject}
              items={projectItems}
              workflows={workflows}
              recentUpdates={recentUpdates}
              activeItemId={activeItem?.id ?? null}
              meta={meta}
              relations={detailModel?.relations ?? []}
              prs={detailModel?.prs ?? []}
              queueStatus={
                queueStatus && activeRepoId && queueStatus.repoId === activeRepoId
                  ? queueStatus.data
                  : null
              }
              onSelectItem={handleSelectItem}
              onJumpToTaskId={handleJumpToTaskId}
            />

            <hr
              ref={leftSplitterRef}
              aria-orientation="vertical"
              tabIndex={0}
              aria-label="调整左侧项目栏宽度（双击恢复默认）"
              aria-valuemin={paneBounds.leftMin}
              aria-valuemax={paneBounds.leftMax}
              aria-valuenow={effectiveLeftWidth}
              className={`keel-splitter keel-splitter-left${resizingSide === 'left' ? ' active' : ''}`}
              onPointerDown={(e) => startResize('left', e)}
              onPointerMove={moveResize}
              onPointerUp={endResize}
              onPointerCancel={endResize}
              onDoubleClick={() => resetPaneWidth('left')}
              onKeyDown={(e) => handleSplitterKey('left', e)}
            />

            {unresolvedDeepLink ? (
              syncing ? (
                <main
                  className="keel-col-center"
                  aria-label="正在定位目标工作项"
                  style={{ gridColumn: '3 / span 3' }}
                >
                  <div className="keel-skeleton-wrap">
                    <Skeleton active title={{ width: '48%' }} paragraph={{ rows: 2 }} />
                    <Skeleton.Input active block style={{ height: 38 }} />
                    <Skeleton active title={{ width: '32%' }} paragraph={{ rows: 4 }} />
                  </div>
                </main>
              ) : (
                <main className="keel-col-center" style={{ gridColumn: '3 / span 3' }}>
                  <Alert
                    type="warning"
                    showIcon
                    title="目标工作项暂不可用"
                    description="部分列表同步失败，已保留当前链接且不回退到其他工作项；刷新恢复后将自动打开目标。"
                  />
                </main>
              )
            ) : !activeItem ? (
              <main
                className="keel-col-center"
                style={{ display: 'grid', placeItems: 'center', gridColumn: '3 / span 3' }}
              >
                <Empty description="当前项目暂无可查看的任务或 Ticket" />
              </main>
            ) : activeDetailError && !detailModel ? (
              <main className="keel-col-center" style={{ gridColumn: '3 / span 3' }}>
                <Alert type="error" showIcon title="加载失败" description={activeDetailError} />
              </main>
            ) : !detailModel || !matchedLoadedDetail ? (
              <main
                className="keel-col-center"
                aria-label="正在加载工作项事实数据"
                style={{ gridColumn: '3 / span 3' }}
              >
                <div className="keel-skeleton-wrap">
                  <Skeleton active title={{ width: '48%' }} paragraph={{ rows: 2 }} />
                  <Skeleton.Input active block style={{ height: 38 }} />
                  <Skeleton active title={{ width: '32%' }} paragraph={{ rows: 4 }} />
                </div>
              </main>
            ) : (
              <>
                <CenterTimeline
                  itemId={matchedLoadedDetail.targetId}
                  model={detailModel}
                  focusRequest={focusRequest}
                  onFocusConsumed={handleFocusConsumed}
                  onJumpToTaskId={handleJumpToTaskId}
                  onActionSuccess={() => {
                    void loadRecords(false)
                    void loadActiveDetail(activeItem, false)
                  }}
                />

                <hr
                  ref={rightSplitterRef}
                  aria-orientation="vertical"
                  tabIndex={0}
                  aria-label="调整右侧检查器宽度（双击恢复默认）"
                  aria-valuemin={paneBounds.rightMin}
                  aria-valuemax={paneBounds.rightMax}
                  aria-valuenow={effectiveRightWidth}
                  className={`keel-splitter keel-splitter-right${
                    resizingSide === 'right' ? ' active' : ''
                  }`}
                  onPointerDown={(e) => startResize('right', e)}
                  onPointerMove={moveResize}
                  onPointerUp={endResize}
                  onPointerCancel={endResize}
                  onDoubleClick={() => resetPaneWidth('right')}
                  onKeyDown={(e) => handleSplitterKey('right', e)}
                />

                <RightInspector
                  key={`${matchedLoadedDetail.itemKey}:${detailModel.inspector.gate?.requestId ?? ''}:${detailModel.inspector.gate?.revision ?? ''}`}
                  itemId={matchedLoadedDetail.targetId}
                  model={detailModel}
                  onFocusTimelineEvent={handleFocusTimelineEvent}
                  onActionSuccess={() => {
                    void loadRecords(false)
                    void loadActiveDetail(activeItem, false)
                  }}
                />
              </>
            )}
          </div>
        )}

        <CommandPalette
          open={searchOpen}
          onClose={() => setSearchOpen(false)}
          items={items}
          projects={projects}
          workflows={workflows}
          meta={meta}
          isDark={isDark}
          onSelectItem={handleSelectItem}
          onSelectProject={(repo) => {
            handleSelectProject(repo)
            setViewMode('workspace')
          }}
          onSelectWorkflow={(wfId) => {
            setSelectedWorkflowId(wfId)
            setViewMode('workflow')
          }}
          onChangeViewMode={handleChangeViewMode}
          onToggleTheme={handleToggleTheme}
          onManualRefresh={handleManualRefresh}
        />
      </div>
    </ConfigProvider>
  )
}
