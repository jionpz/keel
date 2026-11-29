import { Alert, theme as antdTheme, ConfigProvider, Empty, Spin } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { fetchJSON, postAction } from './api.js'
import { CenterTimeline } from './components/CenterTimeline.js'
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
import { groupByRepo, workItems } from './utils/workItems.js'

interface InitialHashState {
  mode: ViewMode
  repo: string | null
  itemId: string | null
  workflowId: string | null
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
  const [isDark, setIsDark] = useState<boolean>(() => localStorage.getItem('keel-theme') === 'dark')
  const [autoRefresh, setAutoRefresh] = useState(true)
  const [searchOpen, setSearchOpen] = useState(false)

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

  const [ticketDetail, setTicketDetail] = useState<TicketDetailResponse | null>(null)
  const [taskDetail, setTaskDetail] = useState<LegacyTaskDetailResponse | null>(null)
  const [workflowDetail, setWorkflowDetail] = useState<WorkflowDetailResponse | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState('')

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light')
    localStorage.setItem('keel-theme', isDark ? 'dark' : 'light')
  }, [isDark])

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

  const activeItem = useMemo(() => {
    if (selectedItemId) {
      const foundInProj = projectItems.find((i) => i.id === selectedItemId)
      if (foundInProj) return foundInProj
      const foundAnywhere = items.find((i) => i.id === selectedItemId)
      if (foundAnywhere) return foundAnywhere
    }
    return projectItems[0] ?? items[0] ?? null
  }, [selectedItemId, projectItems, items])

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
      setTicketDetail(null)
      setTaskDetail(null)
      setWorkflowDetail(null)
      return
    }
    if (!silent) setDetailLoading(true)
    setDetailError('')
    try {
      if (item.item_type === 'ticket' && item.ticket_task_id) {
        const data = await fetchJSON<TicketDetailResponse>(
          `/api/tickets/${encodeURIComponent(item.ticket_task_id)}`,
        )
        setTicketDetail(data)
        setTaskDetail(null)
        setWorkflowDetail(null)
      } else if (item.item_type === 'task') {
        const data = await fetchJSON<LegacyTaskDetailResponse>(
          `/api/tasks/${encodeURIComponent(item.id)}`,
        )
        setTaskDetail(data)
        setTicketDetail(null)
        setWorkflowDetail(null)
      } else if (item.workflow_id) {
        const data = await fetchJSON<WorkflowDetailResponse>(
          `/api/workflows/${encodeURIComponent(item.workflow_id)}`,
        )
        setWorkflowDetail(data)
        setTicketDetail(null)
        setTaskDetail(null)
      }
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : '加载详情失败')
    } finally {
      setDetailLoading(false)
    }
  }, [])

  const loadWorkflowGraphDetail = useCallback(async (workflowId: string | null) => {
    if (!workflowId) {
      setWorkflowDetail(null)
      return
    }
    try {
      const data = await fetchJSON<WorkflowDetailResponse>(
        `/api/workflows/${encodeURIComponent(workflowId)}`,
      )
      setWorkflowDetail(data)
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : '加载工作流失败')
    }
  }, [])

  // 初始加载 meta 与工作项
  useEffect(() => {
    void fetchJSON<ConsoleMeta>('/api/meta')
      .then((m) => setMeta(m))
      .catch(() => undefined)
    void loadRecords(false)
  }, [loadRecords])

  // 选中项变化时加载详情
  useEffect(() => {
    if (viewMode === 'workspace') {
      void loadActiveDetail(activeItem, false)
    } else if (viewMode === 'overview') {
      void loadStats()
    } else if (viewMode === 'workflow') {
      const wfId = selectedWorkflowId ?? workflows[0]?.id ?? null
      if (wfId && wfId !== selectedWorkflowId) setSelectedWorkflowId(wfId)
      void loadWorkflowGraphDetail(wfId)
    }
  }, [
    viewMode,
    activeItem,
    selectedWorkflowId,
    workflows,
    loadActiveDetail,
    loadStats,
    loadWorkflowGraphDetail,
  ])

  // 5 秒轮询
  useEffect(() => {
    if (!autoRefresh) return undefined
    const timer = window.setInterval(() => {
      if (document.hidden) return
      void loadRecords(true)
      if (viewMode === 'workspace' && activeItem) {
        void loadActiveDetail(activeItem, true)
      } else if (viewMode === 'overview') {
        void loadStats()
      } else if (viewMode === 'workflow' && selectedWorkflowId) {
        void loadWorkflowGraphDetail(selectedWorkflowId)
      }
    }, 5000)
    return () => window.clearInterval(timer)
  }, [
    autoRefresh,
    viewMode,
    activeItem,
    selectedWorkflowId,
    loadRecords,
    loadActiveDetail,
    loadStats,
    loadWorkflowGraphDetail,
  ])

  const detailModel: WorkspaceDetailModel | null = useMemo(() => {
    if (ticketDetail && activeItem?.item_type === 'ticket') {
      return buildTicketViewModel(ticketDetail, meta)
    }
    if (taskDetail && activeItem?.item_type === 'task') {
      return buildLegacyTaskViewModel(taskDetail, meta)
    }
    if (workflowDetail) {
      return buildWorkflowFallbackViewModel(workflowDetail, meta)
    }
    return null
  }, [ticketDetail, taskDetail, workflowDetail, activeItem, meta])

  const handleSelectProject = (repo: string) => {
    setSelectedRepo(repo)
    const proj = projects.find((p) => p.repo === repo)
    setSelectedItemId(proj?.items[0]?.id ?? null)
  }

  const handleSelectItem = (item: WorkItem) => {
    setSelectedRepo(item.repo)
    setSelectedItemId(item.id)
    setViewMode('workspace')
  }

  const handleJumpToTaskId = (taskId: string) => {
    const found = items.find((i) => i.id === taskId || i.ticket_task_id === taskId)
    if (found) handleSelectItem(found)
  }

  const handleLogout = async () => {
    try {
      await postAction('/api/logout', {})
    } finally {
      window.location.replace('/login')
    }
  }

  const syncStatus: 'ok' | 'partial' | 'error' | 'loading' = syncing
    ? 'loading'
    : tasksError && workflowsError
      ? 'error'
      : tasksError || workflowsError
        ? 'partial'
        : 'ok'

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
        },
      }}
    >
      <div className="keel-shell">
        <TopBar
          viewMode={viewMode}
          onChangeViewMode={setViewMode}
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
          onManualRefresh={() => {
            void loadRecords(false)
            if (viewMode === 'workspace') void loadActiveDetail(activeItem, false)
            else if (viewMode === 'overview') void loadStats()
            else if (viewMode === 'workflow') void loadWorkflowGraphDetail(selectedWorkflowId)
          }}
          isDark={isDark}
          onToggleTheme={() => setIsDark((d) => !d)}
          onLogout={() => void handleLogout()}
        />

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
            detail={workflowDetail}
            meta={meta}
            error={workflowsError}
            onSelectWorkflow={(id) => setSelectedWorkflowId(id)}
            onOpenTicket={(tid) => handleJumpToTaskId(tid)}
          />
        )}

        {viewMode === 'workspace' && (
          <div className="keel-workspace">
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

            {detailLoading && !detailModel ? (
              <main className="keel-col-center" style={{ display: 'grid', placeItems: 'center' }}>
                <Spin tip="正在加载工作项事实数据…" />
              </main>
            ) : detailError && !detailModel ? (
              <main className="keel-col-center">
                <Alert type="error" showIcon title="加载失败" description={detailError} />
              </main>
            ) : detailModel && activeItem ? (
              <>
                <CenterTimeline model={detailModel} />
                <RightInspector
                  key={`${activeItem.id}:${detailModel.inspector.gate?.requestId ?? ''}:${detailModel.inspector.gate?.revision ?? ''}:${detailModel.inspector.gate?.kind ?? ''}`}
                  itemId={activeItem.ticket_task_id ?? activeItem.id}
                  model={detailModel}
                  onActionSuccess={() => {
                    void loadRecords(false)
                    void loadActiveDetail(activeItem, false)
                  }}
                />
              </>
            ) : (
              <main
                className="keel-col-center"
                style={{ display: 'grid', placeItems: 'center', gridColumn: '2 / span 2' }}
              >
                <Empty description="当前项目暂无可查看的任务或 Ticket" />
              </main>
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
          onSelectItem={handleSelectItem}
          onSelectProject={(repo) => {
            handleSelectProject(repo)
            setViewMode('workspace')
          }}
          onSelectWorkflow={(wfId) => {
            setSelectedWorkflowId(wfId)
            setViewMode('workflow')
          }}
        />
      </div>
    </ConfigProvider>
  )
}
