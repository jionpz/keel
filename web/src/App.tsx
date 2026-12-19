import { Alert, theme as antdTheme, ConfigProvider, Empty, Skeleton } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { fetchJSON, postAction } from './api.js'
import { CenterTimeline, type TimelineFocusRequest } from './components/CenterTimeline.js'
import { CommandPalette } from './components/CommandPalette.js'
import { LoginView } from './components/LoginView.js'
import { OverviewView } from './components/OverviewView.js'
import { ProjectDecisionsDrawer } from './components/ProjectDecisionsDrawer.js'
import { ProjectSidebar } from './components/ProjectSidebar.js'
import { type PartialPromotionState, RightInspector } from './components/RightInspector.js'
import { TopBar } from './components/TopBar.js'
import { TriageInboxView } from './components/TriageInboxView.js'
import { WorkflowView } from './components/WorkflowView.js'
import type {
  ConsoleMeta,
  DoctorReportResponse,
  OwnerDecisionCard,
  RepoQueueStatusResponse,
  RepoRecord,
  StatsResponse,
  TicketDetailResponse,
  ViewMode,
  WorkflowDetailResponse,
  WorkflowRecord,
  WorkItem,
} from './types.js'
import { reconcileDecisionSubmissions } from './utils/decisionGate.js'
import {
  buildTicketViewModel,
  buildWorkflowFallbackViewModel,
  type WorkspaceDetailModel,
} from './utils/detailViewModel.js'
import type { OverviewPeriod } from './utils/overviewStats.js'
import {
  buildRecentStatusUpdates,
  loadStatusTrackerState,
  persistStatusTrackerState,
  reconcileRepoStatusTransitions,
  type StatusTrackerState,
} from './utils/statusTransitions.js'
import { buildTriageEntries, type TriageLane } from './utils/triage.js'
import { usePrefersReducedMotion } from './utils/uiHelpers.js'
import {
  groupByRepo,
  groupWorkItems,
  recordIsRedline,
  recordNeedsHuman,
  withOwnerDecisionCards,
  workItems,
} from './utils/workItems.js'

interface InitialHashState {
  mode: ViewMode
  hasExplicitMode: boolean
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

const DEFAULT_PANE_WIDTHS: PaneWidths = { left: 268, right: 368 }
const LEFT_WIDTH_MIN = 216
const LEFT_WIDTH_MAX = 380
const RIGHT_WIDTH_MIN = 300
const RIGHT_WIDTH_MAX = 500
const NARROW_DESKTOP_BREAKPOINT = 1120
const NARROW_LEFT_WIDTH_MIN = 204
const NARROW_LEFT_WIDTH_MAX = 256
const NARROW_RIGHT_WIDTH_MIN = 284
const NARROW_RIGHT_WIDTH_MAX = 356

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

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return target.isContentEditable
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
  const hasExplicitMode =
    modeRaw === 'overview' ||
    modeRaw === 'workflow' ||
    modeRaw === 'triage' ||
    modeRaw === 'workspace'
  const mode: ViewMode = hasExplicitMode ? modeRaw : 'triage'
  return {
    mode,
    hasExplicitMode,
    repo: params.get('repo'),
    itemId: params.get('item') ?? params.get('task'),
    workflowId: params.get('workflow'),
  }
}

export function App() {
  const [isDark, setIsDark] = useState<boolean>(resolveInitialTheme)
  const reducedMotion = usePrefersReducedMotion()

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

  const isLoginRoute = typeof window !== 'undefined' && window.location.pathname === '/login'

  return (
    <ConfigProvider
      locale={zhCN}
      button={{ autoInsertSpace: false }}
      theme={{
        // 不用 compactAlgorithm：它会以 fontSizeSM 为基准重算字号(实测正文 10px)并把 controlHeight 再减 4，
        // 密度改为在下方 seed token 中显式给定。
        algorithm: isDark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
        token: {
          colorPrimary: isDark ? '#d97757' : '#c96442',
          colorLink: isDark ? '#f0a184' : '#a44f31',
          colorLinkHover: isDark ? '#d97757' : '#c96442',
          colorSuccess: isDark ? '#8fb07c' : '#6b8a5a',
          colorWarning: isDark ? '#c9ad62' : '#a08a48',
          colorError: isDark ? '#e07a6a' : '#b4483a',
          colorInfo: isDark ? '#8fabc4' : '#5b7c99',
          colorBgContainer: isDark ? '#272420' : '#fcfaf5',
          colorBgElevated: isDark ? '#312d27' : '#fcfaf5',
          colorBgLayout: isDark ? '#1e1c18' : '#f3eee3',
          colorBorder: isDark ? '#38332c' : '#e4ddcd',
          colorBorderSecondary: isDark ? '#302c26' : '#eee8dc',
          colorText: isDark ? '#efe9dd' : '#2a2620',
          colorTextSecondary: isDark ? '#c9c1b2' : '#544d42',
          colorTextTertiary: isDark ? '#b0a796' : '#625a4b',
          fontSize: 13,
          fontSizeSM: 12,
          fontSizeLG: 14,
          fontSizeHeading1: 18,
          fontSizeHeading2: 15,
          fontSizeHeading3: 13.5,
          fontSizeHeading4: 13,
          lineHeight: 1.5,
          borderRadius: 8,
          borderRadiusSM: 6,
          borderRadiusLG: 12,
          controlHeight: 30,
          controlHeightSM: 24,
          controlHeightLG: 36,
          // 字体栈唯一来源：web/src/styles/app.css 的 --keel-sans
          fontFamily: 'var(--keel-sans)',
          fontFamilyCode:
            '"SF Mono", "JetBrains Mono", SFMono-Regular, ui-monospace, Menlo, Consolas, monospace',
          ...(reducedMotion
            ? { motion: false }
            : {
                motionDurationFast: '0.12s',
                motionDurationMid: '0.2s',
                motionDurationSlow: '0.32s',
                motionEaseOut: 'cubic-bezier(0.22, 1, 0.36, 1)',
                motionEaseInOut: 'cubic-bezier(0.3, 0, 0.5, 1)',
              }),
        },
        components: {
          Card: {
            borderRadiusLG: 12,
            headerHeightSM: 32,
            paddingSM: 12,
          },
          Button: {
            // 主按钮文字需 ≥4.5:1：亮色用深陶土底配白字，暗色保留陶土底改深色字
            colorPrimary: isDark ? '#d97757' : '#a44f31',
            colorPrimaryHover: isDark ? '#e58c6e' : '#8f4329',
            // 暗色按下态改为更亮而非更暗，保持深色字 ≥4.5:1（亦覆盖 primary ghost 前景）
            colorPrimaryActive: isDark ? '#e08566' : '#7d3a23',
            primaryColor: isDark ? '#1e1c18' : '#ffffff',
            // 暗色实心危险按钮：白字在可辨识红底上无法达标，改深色字配浅红底
            ...(isDark
              ? {
                  dangerColor: '#1e1c18',
                  colorError: '#e07a6a',
                  colorErrorHover: '#ea8d7e',
                  colorErrorActive: '#f09d8f',
                }
              : {}),
            fontWeight: 500,
            borderRadius: 16,
            borderRadiusSM: 13,
            paddingInlineSM: 8,
          },
          Tag: {
            borderRadiusSM: 11,
          },
          Alert: {
            defaultPadding: '7px 11px',
            withDescriptionPadding: '9px 11px',
          },
          Collapse: {
            headerPadding: '5px 8px',
            contentPadding: '6px 8px',
          },
          Descriptions: {
            itemPaddingBottom: 4,
          },
          Statistic: {
            contentFontSize: 18,
          },
          Segmented: {
            trackBg: isDark ? '#312d27' : '#ebe5d7',
            itemSelectedBg: isDark ? '#272420' : '#fcfaf5',
          },
          Table: {
            headerBg: isDark ? '#272420' : '#fcfaf5',
            rowHoverBg: isDark ? '#2d2a25' : '#f6f1e7',
            cellPaddingBlockSM: 6,
            cellPaddingInlineSM: 10,
          },
        },
      }}
    >
      {isLoginRoute ? (
        <LoginView isDark={isDark} onToggleTheme={handleToggleTheme} />
      ) : (
        <ConsoleWorkspace isDark={isDark} onToggleTheme={handleToggleTheme} />
      )}
    </ConfigProvider>
  )
}

function ConsoleWorkspace({
  isDark,
  onToggleTheme,
}: {
  readonly isDark: boolean
  readonly onToggleTheme: () => void
}) {
  const initial = useMemo(() => parseInitialHash(), [])
  const [viewMode, setViewMode] = useState<ViewMode>(initial.mode)
  const [triageLane, setTriageLane] = useState<TriageLane>('all')
  const [overviewPeriod, setOverviewPeriod] = useState<OverviewPeriod>('14d')
  const userChangedViewRef = useRef(false)
  const autoLandedRef = useRef(false)
  const [autoRefresh, setAutoRefresh] = useState(true)
  const [searchOpen, setSearchOpen] = useState(false)
  const [decisionsDrawerOpen, setDecisionsDrawerOpen] = useState(false)
  const [decisionsDrawerRepoId, setDecisionsDrawerRepoId] = useState<string | null>(null)
  const [resolvedTriageItems, setResolvedTriageItems] = useState<readonly WorkItem[]>([])
  const [partialPromotionsByItemId, setPartialPromotionsByItemId] = useState<
    Readonly<Record<string, PartialPromotionState>>
  >({})
  const seenWaitingKeysRef = useRef<Set<string>>(new Set())

  const [meta, setMeta] = useState<ConsoleMeta | null>(null)
  const [doctor, setDoctor] = useState<DoctorReportResponse | null>(null)
  const [doctorLoading, setDoctorLoading] = useState(false)
  const [repos, setRepos] = useState<readonly RepoRecord[]>([])
  const [workflows, setWorkflows] = useState<readonly WorkflowRecord[]>([])
  const [items, setItems] = useState<readonly WorkItem[]>([])
  const [stats, setStats] = useState<StatsResponse | null>(null)
  const [statsError, setStatsError] = useState(false)

  const [workflowsError, setWorkflowsError] = useState('')
  const [syncing, setSyncing] = useState(true)
  const [lastSyncText, setLastSyncText] = useState('同步中…')

  const [selectedRepo, setSelectedRepo] = useState<string | null>(initial.repo)
  const [selectedItemId, setSelectedItemId] = useState<string | null>(initial.itemId)
  const [selectedWorkflowId, setSelectedWorkflowId] = useState<string | null>(initial.workflowId)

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
  const watermarkRef = useRef<string | null>(null)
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
      return (
        projectItems.find(recordIsRedline) ??
        projectItems.find(recordNeedsHuman) ??
        projectItems[0] ??
        null
      )
    }
    return items.find(recordIsRedline) ?? items.find(recordNeedsHuman) ?? items[0] ?? null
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

  useEffect(() => {
    if (activeItem?.repo && !unresolvedDeepLink) {
      lastItemByRepoRef.current.set(activeItem.repo, activeItem.id)
    }
  }, [activeItem?.repo, activeItem?.id, unresolvedDeepLink])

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
      const sinceParam =
        silent && watermarkRef.current ? `?since=${encodeURIComponent(watermarkRef.current)}` : ''
      const res = await fetchJSON<{
        unchanged?: boolean
        watermark?: string
        workflows?: WorkflowRecord[]
        repos?: RepoRecord[]
        work_items?: readonly WorkItem[]
        owner_decision_cards?: readonly OwnerDecisionCard[]
      }>(`/api/workflows${sinceParam}`)
      if (recordsSeqRef.current !== nextSeq) return
      if (typeof res.watermark === 'string' && res.watermark !== '') {
        watermarkRef.current = res.watermark
      }
      if (!res.unchanged) {
        setWorkflows(res.workflows ?? [])
        setRepos(res.repos ?? [])
        const page = Array.isArray(res.work_items) ? res.work_items : workItems(res.workflows ?? [])
        const mergedItems = withOwnerDecisionCards(
          page,
          res.owner_decision_cards ?? [],
          res.repos ?? [],
        )
        setItems(mergedItems)
        for (const it of mergedItems) {
          if (recordNeedsHuman(it) || it.is_redline === true) {
            seenWaitingKeysRef.current.add(workItemKey(it))
          }
        }
        setResolvedTriageItems(
          mergedItems.filter(
            (it) =>
              seenWaitingKeysRef.current.has(workItemKey(it)) &&
              it.status !== 'WAITING_HUMAN' &&
              !recordNeedsHuman(it) &&
              it.is_redline !== true,
          ),
        )
      }
      setWorkflowsError('')
      const nowClock = new Date().toLocaleTimeString('zh-CN', { hour12: false })
      setLastSyncText(`已同步 · ${nowClock}`)
      setRecordsComplete(true)
    } catch (err) {
      if (recordsSeqRef.current !== nextSeq) return
      setWorkflowsError(
        err instanceof Error ? err.message : '暂时无法连接后台，请检查 Keel 服务是否运行',
      )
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

  const loadDoctor = useCallback(async (refresh = false): Promise<boolean> => {
    if (refresh) setDoctorLoading(true)
    try {
      const report = await fetchJSON<DoctorReportResponse>(
        refresh ? '/api/doctor?refresh=1' : '/api/doctor',
      )
      if (report && report.format === 'keel-doctor/v1' && Array.isArray(report.harnesses)) {
        setDoctor(report)
        return true
      }
      return false
    } catch {
      // 宿主机 doctor 探测失败不阻断控制台主视图渲染
      return false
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
    if (silent && inFlightDetailKeysRef.current.has(targetKey)) return

    const nextSeq = (detailSeqByKeyRef.current.get(targetKey) ?? 0) + 1
    detailSeqByKeyRef.current.set(targetKey, nextSeq)
    inFlightDetailKeysRef.current.add(targetKey)
    // 只为当前项打开加载条：非当前项的请求结束时不会清除它，否则会卡住
    if (!silent && activeItemKeyRef.current === targetKey) setDetailLoading(true)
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
      const data = await fetchJSON<RepoQueueStatusResponse>(
        `/api/repos/${encodeURIComponent(repoId)}/queue-status`,
      )
      if (activeRepoIdRef.current !== repoId || queueSeqByRepoRef.current.get(repoId) !== nextSeq) {
        return
      }
      if (Array.isArray(data?.queued_capacity)) {
        setQueueStatus({ repoId, data })
      }
    } catch {
      // 队列可见性属于补充信息；接口不可用时静默降级
    } finally {
      if (queueSeqByRepoRef.current.get(repoId) === nextSeq) {
        inFlightQueueReposRef.current.delete(repoId)
      }
    }
  }, [])

  useEffect(() => {
    void fetchJSON<ConsoleMeta>('/api/meta')
      .then((m) => setMeta(m))
      .catch(() => undefined)
    void loadDoctor(false)
    void loadRecords(false)
    void loadStats()
  }, [loadRecords, loadDoctor, loadStats])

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
    if (viewMode !== 'overview' && viewMode !== 'triage') return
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

  // 5 秒静默增量轮询（带 ?since=<watermark> 短路）
  useEffect(() => {
    if (!autoRefresh) return undefined
    const timer = window.setInterval(() => {
      if (document.hidden) return
      void loadRecords(true)
      if (viewMode === 'workspace') {
        if (activeItemRef.current) void loadActiveDetail(activeItemRef.current, true)
        if (activeRepoIdRef.current) void loadRepoQueueStatus(activeRepoIdRef.current, true)
      } else if (viewMode === 'overview' || viewMode === 'triage') {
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

  const matchedLoadedDetail =
    loadedDetail && activeItemKey && loadedDetail.itemKey === activeItemKey ? loadedDetail : null
  // 切换任务时，新详情返回前继续展示上一个任务的详情（半透明、不可操作），避免整块换成骨架屏造成闪烁。
  // 骨架屏只在还没有任何已加载详情时出现。
  const shownDetail = matchedLoadedDetail ?? (activeItemKey ? loadedDetail : null)
  const activeDetailError =
    detailError && activeItemKey && detailError.itemKey === activeItemKey ? detailError.message : ''
  // 新任务加载失败时显示错误提示，不能算作沿用旧详情，否则错误提示会被调暗并设为 inert
  const detailIsStale = shownDetail !== null && matchedLoadedDetail === null && !activeDetailError

  // 旧详情展示期间让中/右两栏 inert：pointer-events 只挡鼠标，inert 同时挡键盘与读屏，杜绝对上一个任务误操作。
  useLayoutEffect(() => {
    const root = workspaceRef.current
    if (!root) return
    for (const el of root.querySelectorAll<HTMLElement>('.keel-col-center, .keel-col-right')) {
      if (detailIsStale) el.setAttribute('inert', '')
      else el.removeAttribute('inert')
    }
  }, [detailIsStale])

  const detailModel: WorkspaceDetailModel | null = useMemo(() => {
    if (!shownDetail) return null
    if (shownDetail.kind === 'ticket') {
      return buildTicketViewModel(shownDetail.data, meta)
    }
    return buildWorkflowFallbackViewModel(shownDetail.data, meta)
  }, [shownDetail, meta])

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
    userChangedViewRef.current = true
    if (mode === 'workflow' && activeItemRef.current?.workflow_id) {
      setSelectedWorkflowId(activeItemRef.current.workflow_id)
    }
    setViewMode(mode)
  }, [])

  // 系统能判断的不留给用户：未指定视图打开控制台时，若当前无需拍板且已有任务，自动进入工作台
  useEffect(() => {
    if (
      autoLandedRef.current ||
      !recordsComplete ||
      initial.hasExplicitMode ||
      userChangedViewRef.current ||
      viewMode !== 'triage'
    ) {
      return
    }
    autoLandedRef.current = true
    const entries = buildTriageEntries(items, meta)
    if (entries.length === 0 && items.length > 0) {
      setViewMode('workspace')
    }
  }, [recordsComplete, initial.hasExplicitMode, viewMode, items, meta])

  const handleSelectProject = useCallback(
    (repo: string) => {
      setFocusRequest(null)
      setSelectedRepo(repo)
      const proj = projects.find((p) => p.repo === repo)
      const rememberedId = lastItemByRepoRef.current.get(repo)
      const remembered = rememberedId ? proj?.items.find((it) => it.id === rememberedId) : undefined
      const fallback =
        proj?.items.find(recordIsRedline) ?? proj?.items.find(recordNeedsHuman) ?? proj?.items[0]
      setSelectedItemId(remembered?.id ?? fallback?.id ?? null)
    },
    [projects],
  )

  // 拍板后的延迟跳转由 App 持有：右栏因 gate 关闭重挂载时不会丢；手动切项或取消勾选时撤销
  const pendingAdvanceRef = useRef<{
    readonly submittedKey: string
    readonly timer: number
  } | null>(null)
  const cancelPendingAdvance = useCallback((): boolean => {
    const pending = pendingAdvanceRef.current
    if (!pending) return false
    window.clearTimeout(pending.timer)
    pendingAdvanceRef.current = null
    return true
  }, [])
  // 导航序号：提交时记下，手动切项、离开工作台、取消勾选或卸载都会递增，使在途提交的跳转意图失效
  const navSeqRef = useRef(0)
  const appMountedRef = useRef(true)
  const invalidateAdvance = useCallback((): boolean => {
    navSeqRef.current += 1
    return cancelPendingAdvance()
  }, [cancelPendingAdvance])
  useEffect(() => {
    appMountedRef.current = true
    return () => {
      appMountedRef.current = false
      navSeqRef.current += 1
      cancelPendingAdvance()
    }
  }, [cancelPendingAdvance])
  // 离开工作台（总览、流程视图等）时使跳转失效，避免 POST 晚返回或到点后把用户拉回工作台
  useEffect(() => {
    if (viewMode !== 'workspace') invalidateAdvance()
  }, [viewMode, invalidateAdvance])

  const handleSelectItem = useCallback(
    (item: WorkItem) => {
      // 撤销了跳转且仍点当前项：工作项不变不会触发详情加载，这里补拉一次，本次提交的刷新不能丢
      if (invalidateAdvance() && activeItemRef.current?.id === item.id) {
        void loadActiveDetail(item, false)
      }
      setFocusRequest(null)
      setSelectedRepo(item.repo)
      setSelectedItemId(item.id)
      userChangedViewRef.current = true
      setViewMode('workspace')
    },
    [invalidateAdvance, loadActiveDetail],
  )

  const handleJumpToTaskId = useCallback(
    (taskId: string) => {
      const found = items.find((i) => i.id === taskId || i.ticket_task_id === taskId)
      if (found) {
        handleSelectItem(found)
        return
      }
      // 历史来源任务可能超出默认前 200 条列表窗口：按任务 ID 直接补读详情并切入工作台
      const fallbackItem: WorkItem = {
        id: taskId,
        item_type: 'ticket',
        title: `任务 ${taskId.slice(0, 8)}`,
        shortRef: taskId.slice(0, 8),
        status: 'RUNNING',
        repo: selectedRepo ?? repos[0]?.repo ?? '',
        repo_id: repos.find((r) => r.repo === selectedRepo)?.id ?? repos[0]?.id ?? null,
        ticket_task_id: taskId,
        updated_at: null,
        raw: { ticket_task_id: taskId },
      }
      handleSelectItem(fallbackItem)
    },
    [items, handleSelectItem, selectedRepo, repos],
  )

  const orderedWaitingItems = useMemo(() => {
    const waiting = items.filter(recordNeedsHuman)
    return [...waiting].sort((a, b) => {
      const ra = recordIsRedline(a) ? 0 : 1
      const rb = recordIsRedline(b) ? 0 : 1
      if (ra !== rb) return ra - rb
      const aMs = a.updated_at ? Date.parse(a.updated_at) : 0
      const bMs = b.updated_at ? Date.parse(b.updated_at) : 0
      return (Number.isFinite(bMs) ? bMs : 0) - (Number.isFinite(aMs) ? aMs : 0)
    })
  }, [items])

  // 列表确认已不需人工处理的非当前项：回收其提交登记（当前项由右栏按最新 gate 回收，避免详情未刷新时放行重复提交）
  useEffect(() => {
    // 以选中项为准判断当前项：切项后原项不再是当前项，也要回收（仅依赖 items 时，服务端返回 unchanged 会一直残留）
    const activeId = selectedItemId ?? activeItemRef.current?.id
    for (const item of items) {
      if (item.id !== activeId && !recordNeedsHuman(item))
        reconcileDecisionSubmissions(item.id, null)
    }
  }, [items, selectedItemId])

  // 延迟跳转可能在队列更新后才执行，始终读取最新队列
  const orderedWaitingItemsRef = useRef(orderedWaitingItems)
  orderedWaitingItemsRef.current = orderedWaitingItems
  const handleJumpNextNeedsHuman = useCallback(
    (excludeId?: string | null) => {
      const latest = orderedWaitingItemsRef.current
      const pool = excludeId ? latest.filter((item) => item.id !== excludeId) : latest
      if (pool.length === 0) return
      const currId = activeItemRef.current?.id
      const idx = currId ? pool.findIndex((item) => item.id === currId) : -1
      const next = pool[(idx + 1) % pool.length]
      if (next) handleSelectItem(next)
    },
    [handleSelectItem],
  )

  // 先让「已拍板」打勾可见再跳；到点时当前项仍是提交的那一项才跳，并读最新队列
  const scheduleAdvance = useCallback(
    (submittedKey: string, token: number) => {
      cancelPendingAdvance()
      const reduceMotion =
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches
      const timer = window.setTimeout(
        () => {
          pendingAdvanceRef.current = null
          const current = activeItemRef.current
          if (navSeqRef.current !== token) return
          if (!current || workItemKey(current) !== submittedKey) return
          // 按到点时的最新队列决定：仍有其他待处理项才跳，否则刷新当前项
          if (orderedWaitingItemsRef.current.some((i) => i.id !== current.id)) {
            handleJumpNextNeedsHuman(current.id)
          } else void loadActiveDetail(current, false)
        },
        reduceMotion ? 300 : 900,
      )
      pendingAdvanceRef.current = { submittedKey, timer }
    },
    [cancelPendingAdvance, handleJumpNextNeedsHuman, loadActiveDetail],
  )

  // 全局快捷键：⌘K 搜索；非输入焦点下 N 跳下一待决，J / K 在当前项目工作项间切换
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.key === 'Process' || e.keyCode === 229) return
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setSearchOpen((prev) => !prev)
        return
      }
      if (searchOpen || e.metaKey || e.ctrlKey || e.altKey || isEditableKeyboardTarget(e.target)) {
        return
      }
      const key = e.key.toLowerCase()
      if (key === 'n') {
        if (orderedWaitingItems.length > 0) {
          e.preventDefault()
          handleJumpNextNeedsHuman()
        }
        return
      }
      if ((key === 'j' || key === 'k') && viewMode === 'workspace' && projectItems.length > 0) {
        e.preventDefault()
        const currId = activeItemRef.current?.id
        const idx = currId ? projectItems.findIndex((it) => it.id === currId) : 0
        const delta = key === 'j' ? 1 : -1
        const nextIdx = (Math.max(0, idx) + delta + projectItems.length) % projectItems.length
        const nextItem = projectItems[nextIdx]
        if (nextItem) handleSelectItem(nextItem)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    searchOpen,
    orderedWaitingItems,
    viewMode,
    projectItems,
    handleJumpNextNeedsHuman,
    handleSelectItem,
  ])

  const handleManualRefresh = useCallback(() => {
    watermarkRef.current = null
    void loadRecords(false)
    void loadDoctor(false)
    if (viewMode === 'workspace') {
      void loadActiveDetail(activeItemRef.current, false)
      void loadRepoQueueStatus(activeRepoIdRef.current, false)
    } else if (viewMode === 'overview' || viewMode === 'triage') void loadStats()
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

  const remainingNeedsCount = useMemo(
    () => orderedWaitingItems.filter((it) => it.id !== activeItem?.id).length,
    [orderedWaitingItems, activeItem?.id],
  )
  const remainingNeedsCountRef = useRef(remainingNeedsCount)
  remainingNeedsCountRef.current = remainingNeedsCount

  return (
    <div className="keel-shell">
      <TopBar
        viewMode={viewMode}
        onChangeViewMode={handleChangeViewMode}
        projects={projects}
        activeProject={activeProject}
        onSelectProject={handleSelectProject}
        activeItem={activeItem}
        projectItems={projectItems}
        allItems={items}
        serviceHealth={stats?.service_health ?? []}
        onSelectItem={handleSelectItem}
        onOpenSearch={() => setSearchOpen(true)}
        syncStatus={syncStatus}
        syncText={lastSyncText}
        autoRefresh={autoRefresh}
        onToggleAutoRefresh={setAutoRefresh}
        onManualRefresh={handleManualRefresh}
        isDark={isDark}
        onToggleTheme={onToggleTheme}
        onLogout={() => void handleLogout()}
        onJumpNextNeedsHuman={() => handleJumpNextNeedsHuman()}
        doctor={doctor}
        doctorLoading={doctorLoading}
        onRefreshDoctor={() => void loadDoctor(true)}
      />

      {showTopProgress && <div className="keel-top-progress" aria-hidden="true" />}

      {workflowsError && <Alert type="warning" banner title={workflowsError} />}

      {viewMode === 'triage' && (
        <TriageInboxView
          items={items}
          meta={meta}
          doctor={doctor}
          serviceHealth={stats?.service_health ?? []}
          resolvedInSession={resolvedTriageItems}
          lane={triageLane}
          onChangeLane={setTriageLane}
          onClearResolvedInSession={() => {
            seenWaitingKeysRef.current.clear()
            setResolvedTriageItems([])
          }}
          onOpenDecisionsDrawer={(repoIdArg) => {
            setDecisionsDrawerRepoId(repoIdArg ?? activeRepoId ?? repos[0]?.id ?? null)
            setDecisionsDrawerOpen(true)
          }}
          onSelectItem={handleSelectItem}
          onOpenWorkspace={() => handleChangeViewMode('workspace')}
          onOpenOverview={() => handleChangeViewMode('overview')}
          onActionSuccess={() => {
            watermarkRef.current = null
            void loadRecords(false)
          }}
        />
      )}

      {viewMode === 'overview' && (
        <OverviewView
          stats={stats}
          statsError={statsError}
          items={items}
          projects={projects}
          meta={meta}
          doctor={doctor}
          doctorLoading={doctorLoading}
          period={overviewPeriod}
          onChangePeriod={setOverviewPeriod}
          onRetryStats={() => void loadStats()}
          onOpenTriageLane={(targetLane) => {
            setTriageLane(targetLane)
            handleChangeViewMode('triage')
          }}
          onRefreshDoctor={() => loadDoctor(true)}
          onSelectItem={handleSelectItem}
          onSelectProject={(repo) => {
            handleSelectProject(repo)
            handleChangeViewMode('workspace')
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
            watermarkRef.current = null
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
          data-detail-stale={detailIsStale ? 'true' : undefined}
          aria-busy={detailIsStale ? 'true' : undefined}
        >
          <ProjectSidebar
            key={activeProject?.repo ?? 'none'}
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
                  description="数据同步暂时失败，已为你保留当前页面，连接恢复后将自动打开目标。"
                />
              </main>
            )
          ) : !activeItem ? (
            <main
              className="keel-col-center"
              style={{ display: 'grid', placeItems: 'center', gridColumn: '3 / span 3' }}
            >
              <Empty description="当前项目暂无任务" />
            </main>
          ) : activeDetailError && !matchedLoadedDetail ? (
            <main className="keel-col-center" style={{ gridColumn: '3 / span 3' }}>
              <Alert type="error" showIcon title="加载失败" description={activeDetailError} />
            </main>
          ) : !detailModel || !shownDetail ? (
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
                itemId={shownDetail.targetId}
                model={detailModel}
                focusRequest={focusRequest}
                onFocusConsumed={handleFocusConsumed}
                onJumpToTaskId={handleJumpToTaskId}
                onActionSuccess={() => {
                  if (!appMountedRef.current) return
                  // 与右栏一致：已切走则只刷新列表，不重拉已离开的工作项
                  const submittedKey = shownDetail.itemKey
                  watermarkRef.current = null
                  void loadRecords(false)
                  const current = activeItemRef.current
                  if (!current || workItemKey(current) !== submittedKey) return
                  void loadActiveDetail(current, false)
                }}
              />

              <hr
                ref={rightSplitterRef}
                aria-orientation="vertical"
                tabIndex={0}
                aria-label="调整右侧详情栏宽度（双击恢复默认）"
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
                key={shownDetail.itemKey}
                itemId={shownDetail.targetId}
                model={detailModel}
                repoId={
                  shownDetail.kind === 'ticket'
                    ? shownDetail.data.ticket.repo_id
                    : (shownDetail.data.workflow.repo_id ?? activeRepoId)
                }
                remainingNeedsCount={remainingNeedsCount}
                partialPromote={partialPromotionsByItemId[shownDetail.targetId] ?? null}
                onPartialPromoteChange={(next) => {
                  const targetKey = shownDetail.targetId
                  setPartialPromotionsByItemId((prev) => {
                    if (next === null) {
                      if (!(targetKey in prev)) return prev
                      const copy = { ...prev }
                      delete copy[targetKey]
                      return copy
                    }
                    return { ...prev, [targetKey]: next }
                  })
                }}
                onOpenDecisionsDrawer={(rid) => {
                  setDecisionsDrawerRepoId(rid)
                  setDecisionsDrawerOpen(true)
                }}
                onFocusTimelineEvent={handleFocusTimelineEvent}
                onBeginSubmit={() => navSeqRef.current}
                onActionSuccess={(opts) => {
                  // App 已卸载：不再发请求、不排定跳转
                  if (!appMountedRef.current) return
                  // 闭包里的 itemKey 是提交时的那一项；已切走则只刷新列表，不抢导航也不重拉旧项
                  const submittedKey = shownDetail.itemKey
                  watermarkRef.current = null
                  const refresh = loadRecords(false)
                  const current = activeItemRef.current
                  if (!current || workItemKey(current) !== submittedKey) return
                  const token = opts?.navToken
                  if (opts?.advanceNext && token !== undefined && token === navSeqRef.current) {
                    // 等本次提交触发的列表刷新返回后再排定，目的地由到点时的最新队列决定
                    void refresh.then(() => {
                      if (!appMountedRef.current || navSeqRef.current !== token) return
                      scheduleAdvance(submittedKey, token)
                    })
                  } else {
                    void loadActiveDetail(current, false)
                  }
                }}
                onCancelPendingAdvance={() => {
                  // 撤销跳转后补拉当前项详情，本次提交的刷新不能丢
                  // 无论定时器是否已排定都使跳转意图失效（新 gate 上取消勾选也要生效）
                  if (!invalidateAdvance()) return
                  const current = activeItemRef.current
                  if (current) void loadActiveDetail(current, false)
                }}
              />
            </>
          )}
        </div>
      )}

      <ProjectDecisionsDrawer
        open={decisionsDrawerOpen}
        repos={repos}
        repoId={decisionsDrawerRepoId ?? activeRepoId ?? repos[0]?.id ?? null}
        onChangeRepo={(rid) => setDecisionsDrawerRepoId(rid)}
        onClose={() => setDecisionsDrawerOpen(false)}
        onJumpToTaskId={(tid) => handleJumpToTaskId(tid)}
        onDecisionMutated={() => {
          watermarkRef.current = null
          void loadRecords(false)
        }}
      />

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
        onToggleTheme={onToggleTheme}
        onManualRefresh={handleManualRefresh}
      />
    </div>
  )
}
