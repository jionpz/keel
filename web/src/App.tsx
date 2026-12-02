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
  LegacyTaskDetailResponse,
  LegacyTaskRow,
  RepoRecord,
  StatsResponse,
  TicketDetailResponse,
  ViewMode,
  WorkflowDetailResponse,
  WorkflowRecord,
  WorkItem,
} from './types.js'
import {
  buildLegacyTaskViewModel,
  buildTicketViewModel,
  buildWorkflowFallbackViewModel,
  type WorkspaceDetailModel,
} from './utils/detailViewModel.js'
import { usePrefersReducedMotion } from './utils/uiHelpers.js'
import { groupByRepo, recordNeedsHuman, workItems } from './utils/workItems.js'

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
      readonly kind: 'task'
      readonly data: LegacyTaskDetailResponse
    }
  | {
      readonly itemKey: string
      readonly targetId: string
      readonly kind: 'workflow'
      readonly data: WorkflowDetailResponse
    }

const DEFAULT_PANE_WIDTHS: PaneWidths = { left: 264, right: 364 }
const LEFT_WIDTH_MIN = 210
const LEFT_WIDTH_MAX = 380
const RIGHT_WIDTH_MIN = 300
const RIGHT_WIDTH_MAX = 520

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
          ? clamp(parsed.right, RIGHT_WIDTH_MIN, RIGHT_WIDTH_MAX)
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
  const [tasks, setTasks] = useState<readonly LegacyTaskRow[]>([])
  const [repos, setRepos] = useState<readonly RepoRecord[]>([])
  const [workflows, setWorkflows] = useState<readonly WorkflowRecord[]>([])
  const [stats, setStats] = useState<StatsResponse | null>(null)
  const [statsError, setStatsError] = useState(false)

  const [tasksError, setTasksError] = useState('')
  const [workflowsError, setWorkflowsError] = useState('')
  const [syncing, setSyncing] = useState(true)
  const [lastSyncText, setLastSyncText] = useState('同步中…')

  const [selectedRepo, setSelectedRepo] = useState<string | null>(initial.repo)
  const [selectedItemId, setSelectedItemId] = useState<string | null>(initial.itemId)
  const [selectedWorkflowId, setSelectedWorkflowId] = useState<string | null>(initial.workflowId)

  // 工作台详情与工作流图谱详情彻底分离，且工作台详情必须携带 itemKey 校验身份
  const [loadedDetail, setLoadedDetail] = useState<LoadedWorkspaceDetail | null>(null)
  const [graphWorkflowDetail, setGraphWorkflowDetail] = useState<WorkflowDetailResponse | null>(
    null,
  )
  const [detailLoading, setDetailLoading] = useState(false)
  const [showTopProgress, setShowTopProgress] = useState(false)
  const [detailError, setDetailError] = useState<{ itemKey: string; message: string } | null>(null)
  const [workflowGraphError, setWorkflowGraphError] = useState('')
  const [focusRequest, setFocusRequest] = useState<TimelineFocusRequest | null>(null)

  const [paneWidths, setPaneWidths] = useState<PaneWidths>(readStoredPaneWidths)
  const [resizingSide, setResizingSide] = useState<'left' | 'right' | null>(null)
  const workspaceRef = useRef<HTMLDivElement | null>(null)
  const dragStateRef = useRef<{
    side: 'left' | 'right'
    startX: number
    startWidth: number
    currentWidths: PaneWidths
    rafId: number | null
  } | null>(null)
  const paneWidthsRef = useRef<PaneWidths>(paneWidths)
  paneWidthsRef.current = paneWidths

  const inFlightDetailKeysRef = useRef<Set<string>>(new Set())
  const inFlightGraphIdsRef = useRef<Set<string>>(new Set())
  const activeItemKeyRef = useRef<string | null>(null)
  const selectedWorkflowIdRef = useRef<string | null>(selectedWorkflowId)
  selectedWorkflowIdRef.current = selectedWorkflowId
  const lastItemByRepoRef = useRef<Map<string, string>>(new Map())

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

  // 全局 ⌘K / Ctrl+K 搜索快捷键
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setSearchOpen((prev) => !prev)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const items = useMemo(() => workItems(tasks, workflows), [tasks, workflows])
  const projects = useMemo(
    () => groupByRepo(items, repos, workflows, meta),
    [items, repos, workflows, meta],
  )

  const activeProject = useMemo(() => {
    if (projects.length === 0) return null
    if (selectedRepo) {
      const found = projects.find((p) => p.repo === selectedRepo)
      if (found) return found
    }
    if (selectedItemId) {
      const item = items.find((i) => i.id === selectedItemId)
      if (item) {
        const byItem = projects.find((p) => p.repo === item.repo)
        if (byItem) return byItem
      }
    }
    return projects.find((p) => p.items.length > 0) ?? projects[0] ?? null
  }, [projects, selectedRepo, selectedItemId, items])

  const projectItems = useMemo(() => activeProject?.items ?? [], [activeProject])

  // 严格只从当前选中项目挑选工作项；空项目绝不回退到其他仓库
  const activeItem = useMemo(() => {
    if (selectedItemId) {
      const foundInProj = projectItems.find((i) => i.id === selectedItemId)
      if (foundInProj) return foundInProj
      if (!selectedRepo) {
        const foundAnywhere = items.find((i) => i.id === selectedItemId)
        if (foundAnywhere) return foundAnywhere
      }
    }
    if (activeProject) {
      return projectItems.find(recordNeedsHuman) ?? projectItems[0] ?? null
    }
    return items.find(recordNeedsHuman) ?? items[0] ?? null
  }, [selectedItemId, selectedRepo, activeProject, projectItems, items])

  // 首次或切项目后锁定默认选中 ID，避免 5 秒轮询时后台其他项状态变化把用户当前阅读项抢走
  useEffect(() => {
    if (!selectedItemId && activeItem) {
      setSelectedItemId(activeItem.id)
    }
  }, [selectedItemId, activeItem])

  const activeItemKey = activeItem ? workItemKey(activeItem) : null
  activeItemKeyRef.current = activeItemKey

  const activeItemByKey = useMemo(() => {
    const map = new Map<string, WorkItem>()
    for (const item of items) {
      map.set(workItemKey(item), item)
    }
    return map
  }, [items])
  const activeItemRef = useRef<WorkItem | null>(activeItem)
  activeItemRef.current = activeItem
  const activeItemByKeyRef = useRef(activeItemByKey)
  activeItemByKeyRef.current = activeItemByKey

  // 记录每个仓库最后查看的工作项，并在切换工作项时清除未消费的跳转请求
  useEffect(() => {
    if (activeItem?.repo) {
      lastItemByRepoRef.current.set(activeItem.repo, activeItem.id)
    }
  }, [activeItem?.repo, activeItem?.id])

  // 同步 URL Hash
  useEffect(() => {
    const params = new URLSearchParams()
    params.set('mode', viewMode)
    if (activeProject) params.set('repo', activeProject.repo)
    if (activeItem) params.set('item', activeItem.id)
    if (viewMode === 'workflow' && selectedWorkflowId) params.set('workflow', selectedWorkflowId)
    const nextHash = `#${params.toString()}`
    if (window.location.hash !== nextHash) {
      window.history.replaceState(null, '', nextHash)
    }
  }, [viewMode, activeProject, activeItem, selectedWorkflowId])

  const loadRecords = useCallback(async (silent = false) => {
    if (!silent) setSyncing(true)
    const [tasksRes, workflowsRes] = await Promise.allSettled([
      fetchJSON<{ tasks: LegacyTaskRow[]; repos?: RepoRecord[] }>('/api/tasks'),
      fetchJSON<{ workflows: WorkflowRecord[] }>('/api/workflows'),
    ])

    let hasErr = false
    if (tasksRes.status === 'fulfilled') {
      setTasks(tasksRes.value.tasks ?? [])
      setRepos(tasksRes.value.repos ?? [])
      setTasksError('')
    } else {
      hasErr = true
      setTasksError(tasksRes.reason instanceof Error ? tasksRes.reason.message : '无法加载任务')
    }

    if (workflowsRes.status === 'fulfilled') {
      setWorkflows(workflowsRes.value.workflows ?? [])
      setWorkflowsError('')
    } else {
      hasErr = true
      setWorkflowsError(
        workflowsRes.reason instanceof Error ? workflowsRes.reason.message : '无法加载工作流',
      )
    }

    const nowClock = new Date().toLocaleTimeString('zh-CN', { hour12: false })
    setLastSyncText(hasErr ? `部分同步 · ${nowClock}` : `已同步 · ${nowClock}`)
    setSyncing(false)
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

    inFlightDetailKeysRef.current.add(targetKey)
    if (!silent) setDetailLoading(true)
    setDetailError((prev) => (prev?.itemKey === targetKey ? null : prev))
    try {
      if (item.item_type === 'ticket' && item.ticket_task_id) {
        const data = await fetchJSON<TicketDetailResponse>(
          `/api/tickets/${encodeURIComponent(item.ticket_task_id)}`,
        )
        if (activeItemKeyRef.current !== targetKey) return
        setLoadedDetail({
          itemKey: targetKey,
          targetId: data.ticket.id,
          kind: 'ticket',
          data,
        })
        setDetailError(null)
      } else if (item.item_type === 'task') {
        const data = await fetchJSON<LegacyTaskDetailResponse>(
          `/api/tasks/${encodeURIComponent(item.id)}`,
        )
        if (activeItemKeyRef.current !== targetKey) return
        setLoadedDetail({
          itemKey: targetKey,
          targetId: data.task.id,
          kind: 'task',
          data,
        })
        setDetailError(null)
      } else if (item.workflow_id) {
        const data = await fetchJSON<WorkflowDetailResponse>(
          `/api/workflows/${encodeURIComponent(item.workflow_id)}`,
        )
        if (activeItemKeyRef.current !== targetKey) return
        setLoadedDetail({
          itemKey: targetKey,
          targetId: data.workflow.id,
          kind: 'workflow',
          data,
        })
        setDetailError(null)
      }
    } catch (err) {
      if (activeItemKeyRef.current !== targetKey) return
      setDetailError({
        itemKey: targetKey,
        message: err instanceof Error ? err.message : '加载详情失败',
      })
    } finally {
      inFlightDetailKeysRef.current.delete(targetKey)
      if (activeItemKeyRef.current === targetKey) {
        setDetailLoading(false)
        setShowTopProgress(false)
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
      setWorkflowGraphError('')
      return
    }
    if (silent && inFlightGraphIdsRef.current.has(workflowId)) return
    inFlightGraphIdsRef.current.add(workflowId)
    try {
      const data = await fetchJSON<WorkflowDetailResponse>(
        `/api/workflows/${encodeURIComponent(workflowId)}`,
      )
      if (selectedWorkflowIdRef.current !== workflowId) return
      setGraphWorkflowDetail(data)
      setWorkflowGraphError('')
    } catch (err) {
      if (selectedWorkflowIdRef.current !== workflowId) return
      setWorkflowGraphError(err instanceof Error ? err.message : '加载工作流失败')
    } finally {
      inFlightGraphIdsRef.current.delete(workflowId)
    }
  }, [])

  // 初始加载 meta 与工作项
  useEffect(() => {
    void fetchJSON<ConsoleMeta>('/api/meta')
      .then((m) => setMeta(m))
      .catch(() => undefined)
    void loadRecords(false)
  }, [loadRecords])

  // 选中项或视图切换时加载详情（使用稳定的 activeItemKey，避免 5s 轮询触发重复加载）
  const firstWorkflowId = workflows[0]?.id ?? null
  useEffect(() => {
    if (viewMode === 'workspace') {
      const target = activeItemKey ? (activeItemByKeyRef.current.get(activeItemKey) ?? null) : null
      void loadActiveDetail(target, false)
    } else if (viewMode === 'overview') {
      void loadStats()
    } else if (viewMode === 'workflow') {
      const wfId = selectedWorkflowId ?? firstWorkflowId
      if (wfId && wfId !== selectedWorkflowId) setSelectedWorkflowId(wfId)
      void loadWorkflowGraphDetail(wfId, false)
    }
  }, [
    viewMode,
    activeItemKey,
    selectedWorkflowId,
    firstWorkflowId,
    loadActiveDetail,
    loadStats,
    loadWorkflowGraphDetail,
  ])

  // 5 秒静默轮询
  useEffect(() => {
    if (!autoRefresh) return undefined
    const timer = window.setInterval(() => {
      if (document.hidden) return
      void loadRecords(true)
      if (viewMode === 'workspace' && activeItemRef.current) {
        void loadActiveDetail(activeItemRef.current, true)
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
    if (matchedLoadedDetail.kind === 'task') {
      return buildLegacyTaskViewModel(matchedLoadedDetail.data, meta)
    }
    return buildWorkflowFallbackViewModel(matchedLoadedDetail.data, meta)
  }, [matchedLoadedDetail, meta])

  const activeDetailError =
    detailError && activeItemKey && detailError.itemKey === activeItemKey ? detailError.message : ''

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

  const handleManualRefresh = useCallback(() => {
    void loadRecords(false)
    if (viewMode === 'workspace') void loadActiveDetail(activeItemRef.current, false)
    else if (viewMode === 'overview') void loadStats()
    else if (viewMode === 'workflow') void loadWorkflowGraphDetail(selectedWorkflowId, false)
  }, [
    viewMode,
    selectedWorkflowId,
    loadRecords,
    loadActiveDetail,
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
    setFocusRequest((prev) => ({ eventId, seq: (prev?.seq ?? 0) + 1 }))
  }, [])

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
    el.style.setProperty('--keel-left-w', `${widths.left}px`)
    el.style.setProperty('--keel-right-w', `${widths.right}px`)
  }, [])

  const startResize = (side: 'left' | 'right', e: ReactPointerEvent<HTMLHRElement>) => {
    e.preventDefault()
    e.currentTarget.setPointerCapture?.(e.pointerId)
    dragStateRef.current = {
      side,
      startX: e.clientX,
      startWidth: side === 'left' ? paneWidthsRef.current.left : paneWidthsRef.current.right,
      currentWidths: { ...paneWidthsRef.current },
      rafId: null,
    }
    setResizingSide(side)
  }

  const moveResize = (e: ReactPointerEvent<HTMLHRElement>) => {
    const drag = dragStateRef.current
    if (!drag) return
    const dx = e.clientX - drag.startX
    if (drag.side === 'left') {
      drag.currentWidths = {
        ...drag.currentWidths,
        left: clamp(drag.startWidth + dx, LEFT_WIDTH_MIN, LEFT_WIDTH_MAX),
      }
    } else {
      drag.currentWidths = {
        ...drag.currentWidths,
        right: clamp(drag.startWidth - dx, RIGHT_WIDTH_MIN, RIGHT_WIDTH_MAX),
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
    const next = {
      ...paneWidthsRef.current,
      [side]: DEFAULT_PANE_WIDTHS[side],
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
    const delta = e.key === 'ArrowRight' ? step : -step
    const next =
      side === 'left'
        ? {
            ...paneWidthsRef.current,
            left: clamp(paneWidthsRef.current.left + delta, LEFT_WIDTH_MIN, LEFT_WIDTH_MAX),
          }
        : {
            ...paneWidthsRef.current,
            right: clamp(paneWidthsRef.current.right - delta, RIGHT_WIDTH_MIN, RIGHT_WIDTH_MAX),
          }
    applyCssWidths(next)
    setPaneWidths(next)
    persistWidths(next)
  }

  const syncStatus: 'ok' | 'partial' | 'error' | 'loading' = syncing
    ? 'loading'
    : tasksError && workflowsError
      ? 'error'
      : tasksError || workflowsError
        ? 'partial'
        : 'ok'

  const workspaceStyle = {
    '--keel-left-w': `${paneWidths.left}px`,
    '--keel-right-w': `${paneWidths.right}px`,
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
        />

        {showTopProgress && <div className="keel-top-progress" aria-hidden="true" />}

        {(tasksError || workflowsError) && (
          <Alert
            type="warning"
            banner
            title={[tasksError, workflowsError].filter(Boolean).join('；')}
          />
        )}

        {viewMode === 'overview' && (
          <OverviewView
            stats={stats}
            statsError={statsError}
            items={items}
            projects={projects}
            meta={meta}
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
            detail={graphWorkflowDetail}
            meta={meta}
            error={workflowsError || workflowGraphError}
            onSelectWorkflow={(id) => setSelectedWorkflowId(id)}
            onOpenTicket={(tid) => handleJumpToTaskId(tid)}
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
              activeItemId={activeItem?.id ?? null}
              meta={meta}
              relations={detailModel?.relations ?? []}
              prs={detailModel?.prs ?? []}
              onSelectItem={handleSelectItem}
              onJumpToTaskId={handleJumpToTaskId}
            />

            <hr
              aria-orientation="vertical"
              tabIndex={0}
              aria-label="调整左侧项目栏宽度（双击恢复默认）"
              aria-valuemin={LEFT_WIDTH_MIN}
              aria-valuemax={LEFT_WIDTH_MAX}
              aria-valuenow={paneWidths.left}
              className={`keel-splitter keel-splitter-left${resizingSide === 'left' ? ' active' : ''}`}
              onPointerDown={(e) => startResize('left', e)}
              onPointerMove={moveResize}
              onPointerUp={endResize}
              onPointerCancel={endResize}
              onDoubleClick={() => resetPaneWidth('left')}
              onKeyDown={(e) => handleSplitterKey('left', e)}
            />

            {!activeItem ? (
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
                <CenterTimeline model={detailModel} focusRequest={focusRequest} />

                <hr
                  aria-orientation="vertical"
                  tabIndex={0}
                  aria-label="调整右侧检查器宽度（双击恢复默认）"
                  aria-valuemin={RIGHT_WIDTH_MIN}
                  aria-valuemax={RIGHT_WIDTH_MAX}
                  aria-valuenow={paneWidths.right}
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
                  key={`${matchedLoadedDetail.itemKey}:${detailModel.inspector.gate?.requestId ?? ''}:${detailModel.inspector.gate?.revision ?? ''}:${detailModel.inspector.gate?.kind ?? ''}`}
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
