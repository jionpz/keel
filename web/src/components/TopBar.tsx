import {
  AppstoreOutlined,
  BranchesOutlined,
  CaretRightOutlined,
  CheckCircleOutlined,
  DownOutlined,
  ExclamationCircleFilled,
  FireOutlined,
  FolderOutlined,
  LogoutOutlined,
  MoonOutlined,
  PauseOutlined,
  ReloadOutlined,
  SearchOutlined,
  SunOutlined,
} from '@ant-design/icons'
import type { MenuProps } from 'antd'
import { Badge, Button, Dropdown, Popover, Space, Tag, Tooltip } from 'antd'
import type {
  DoctorReportResponse,
  ProjectGroup,
  ViewMode,
  WorkerHealthItem,
  WorkItem,
} from '../types.js'
import { shortRepoTitle } from '../utils/format.js'
import { isMacPlatform } from '../utils/uiHelpers.js'
import { recordHasUncertainGateway, recordIsRedline } from '../utils/workItems.js'
import { harnessDisplayName } from './HarnessStatusPanel.js'

interface TopBarProps {
  readonly viewMode: ViewMode
  readonly onChangeViewMode: (mode: ViewMode) => void
  readonly projects: readonly ProjectGroup[]
  readonly activeProject: ProjectGroup | null
  readonly onSelectProject: (repo: string) => void
  readonly activeItem: WorkItem | null
  readonly projectItems: readonly WorkItem[]
  readonly allItems?: readonly WorkItem[]
  readonly serviceHealth?: readonly WorkerHealthItem[]
  readonly onSelectItem: (item: WorkItem) => void
  readonly onOpenSearch: () => void
  readonly syncStatus: 'ok' | 'partial' | 'error' | 'loading'
  readonly syncText: string
  readonly autoRefresh: boolean
  readonly onToggleAutoRefresh: (on: boolean) => void
  readonly onManualRefresh: () => void
  readonly isDark: boolean
  readonly onToggleTheme: () => void
  readonly onLogout: () => void
  readonly onJumpNextNeedsHuman?: () => void
  readonly doctor?: DoctorReportResponse | null
  readonly doctorLoading?: boolean
  readonly onRefreshDoctor?: () => void
}

const VIEW_TABS: readonly { key: ViewMode; label: string }[] = [
  { key: 'workspace', label: '工作台' },
  { key: 'triage', label: '拍板中心' },
  { key: 'overview', label: '总览' },
  { key: 'workflow', label: '工作流' },
]

export function TopBar({
  viewMode,
  onChangeViewMode,
  projects,
  activeProject,
  onSelectProject,
  activeItem,
  projectItems,
  allItems = [],
  serviceHealth = [],
  onSelectItem,
  onOpenSearch,
  syncStatus,
  syncText,
  autoRefresh,
  onToggleAutoRefresh,
  onManualRefresh,
  isDark,
  onToggleTheme,
  onLogout,
  onJumpNextNeedsHuman,
  doctor = null,
  doctorLoading = false,
  onRefreshDoctor,
}: TopBarProps) {
  const isMac = isMacPlatform()
  const shortcutLabel = isMac ? '⌘K' : 'Ctrl+K'
  const totalNeedsYou = projects.reduce((sum, p) => sum + p.needsYou, 0)
  const redlineCount = allItems.filter(recordIsRedline).length
  const anomalyCount = allItems.filter(
    (it) => recordHasUncertainGateway(it) || it.liveness_tone === 'stuck',
  ).length
  const triageBadgeCount = totalNeedsYou + anomalyCount

  const unhealthyDaemons = serviceHealth.filter(
    (w) => w.status === 'DEGRADED' || w.status === 'STOPPED' || w.stale === true,
  )
  const harnessHasBlocker = Boolean(doctor && (!doctor.ok || doctor.blockers.length > 0))
  const infraHasAlert = harnessHasBlocker || unhealthyDaemons.length > 0

  const viewMenu: MenuProps = {
    items: [
      {
        key: 'workspace',
        icon: <CheckCircleOutlined />,
        label: 'Issue 工作台',
        onClick: () => onChangeViewMode('workspace'),
      },
      {
        key: 'triage',
        icon: <FireOutlined />,
        label: '红线与异常拍板中心',
        onClick: () => onChangeViewMode('triage'),
      },
      {
        key: 'overview',
        icon: <AppstoreOutlined />,
        label: '项目总览与统计',
        onClick: () => onChangeViewMode('overview'),
      },
      {
        key: 'workflow',
        icon: <BranchesOutlined />,
        label: '工作流编排',
        onClick: () => onChangeViewMode('workflow'),
      },
    ],
  }

  const projectMenu: MenuProps = {
    items: projects.map((p) => ({
      key: p.repo,
      icon: <FolderOutlined />,
      label: (
        <Space size={8} style={{ width: '100%', justifyContent: 'space-between' }}>
          <span>{p.shortName}</span>
          {p.needsYou > 0 ? <Badge count={`${p.needsYou} 待处理`} color="#d97706" /> : null}
        </Space>
      ),
      onClick: () => {
        onSelectProject(p.repo)
        onChangeViewMode('workspace')
      },
    })),
  }

  const itemMenu: MenuProps = {
    items: projectItems.slice(0, 30).map((it) => ({
      key: it.id,
      label: (
        <span>
          <strong style={{ marginRight: 6 }}>{it.shortRef}</strong>
          {it.title}
        </span>
      ),
      onClick: () => {
        onSelectItem(it)
        onChangeViewMode('workspace')
      },
    })),
  }

  const projectDisplay = activeProject ? shortRepoTitle(activeProject.repo) : '全部项目'
  const projectFullName = activeProject?.repo ?? projectDisplay
  const itemRef = activeItem?.shortRef ?? '选择任务'
  const itemTitle = activeItem?.title ?? ''
  const itemDisplay = activeItem ? `${itemRef} · ${itemTitle}` : itemRef

  const dotClass =
    syncStatus === 'error'
      ? 'err'
      : syncStatus === 'partial'
        ? 'warn'
        : !autoRefresh
          ? 'paused'
          : syncStatus === 'loading'
            ? 'syncing'
            : 'ok'

  const syncLabel =
    syncStatus === 'loading'
      ? '同步中'
      : syncStatus === 'error'
        ? '同步失败'
        : syncStatus === 'partial'
          ? '部分同步'
          : autoRefresh
            ? '实时同步'
            : '已暂停'

  return (
    <header className="keel-topbar">
      <div className="keel-topbar-left">
        <button
          type="button"
          className="keel-brand keel-pressable-compact"
          onClick={() => onChangeViewMode('workspace')}
          title="返回 Keel 工作台"
        >
          <svg
            width="16"
            height="18"
            viewBox="0 0 14 18"
            fill="none"
            stroke="var(--keel-emerald)"
            strokeWidth="1.8"
            aria-hidden="true"
          >
            <path d="M2 2V11L5.2 15.8h3.6L12 11V6" strokeLinejoin="miter" />
          </svg>
          <span>Keel</span>
        </button>

        <span className="keel-divider-v" />

        <nav className="keel-nav-pills" aria-label="主视图">
          {VIEW_TABS.map((tab) => {
            const active = viewMode === tab.key
            return (
              <button
                key={tab.key}
                type="button"
                aria-current={active ? 'page' : undefined}
                className={`keel-nav-pill-btn keel-pressable-compact${active ? ' active' : ''}`}
                onClick={() => onChangeViewMode(tab.key)}
              >
                <span>{tab.label}</span>
                {tab.key === 'triage' && triageBadgeCount > 0 ? (
                  <span
                    className={`keel-nav-needs-badge${redlineCount > 0 ? ' danger' : ''}`}
                    title={
                      redlineCount > 0
                        ? `${redlineCount} 项红线待拍板 / 共 ${triageBadgeCount} 项待分诊`
                        : `${triageBadgeCount} 项待分诊`
                    }
                  >
                    {triageBadgeCount}
                  </span>
                ) : null}
              </button>
            )
          })}
        </nav>

        <nav className="keel-breadcrumb" aria-label="导航路径">
          <Dropdown menu={viewMenu} trigger={['click']}>
            <button
              type="button"
              className="keel-crumb-btn keel-crumb-view-mobile keel-pressable-compact"
              data-testid="nav-view-switch"
            >
              <span>
                {viewMode === 'overview'
                  ? '总览'
                  : viewMode === 'workflow'
                    ? '工作流'
                    : viewMode === 'triage'
                      ? '拍板中心'
                      : '项目'}
              </span>
              <DownOutlined style={{ fontSize: 10 }} />
            </button>
          </Dropdown>

          {viewMode === 'workspace' && (
            <>
              <span className="keel-crumb-sep keel-crumb-view-mobile">/</span>
              <Dropdown menu={projectMenu} trigger={['click']} disabled={projects.length === 0}>
                <button
                  type="button"
                  className="keel-crumb-btn keel-pressable-compact"
                  title={projectFullName}
                >
                  <span className="keel-crumb-ref">{projectDisplay}</span>
                  <DownOutlined style={{ fontSize: 10 }} />
                </button>
              </Dropdown>

              <span className="keel-crumb-sep">/</span>
              <Dropdown menu={itemMenu} trigger={['click']} disabled={projectItems.length === 0}>
                <button
                  type="button"
                  className="keel-crumb-btn active keel-crumb-item keel-pressable-compact"
                  title={itemDisplay}
                >
                  <span className="keel-crumb-ref">{itemRef}</span>
                  {itemTitle ? <span className="keel-crumb-title"> · {itemTitle}</span> : null}
                  <DownOutlined style={{ fontSize: 10 }} />
                </button>
              </Dropdown>
            </>
          )}
        </nav>
      </div>

      <button
        type="button"
        className="keel-search-trigger keel-pressable"
        onClick={onOpenSearch}
        data-testid="global-search-trigger"
        aria-label={`搜索任务、项目、分支或提交 (${shortcutLabel})`}
      >
        <SearchOutlined />
        <span className="keel-search-text">搜索任务、项目、分支…</span>
        <kbd className="keel-kbd">{shortcutLabel}</kbd>
      </button>

      <div className="keel-topbar-right">
        {totalNeedsYou > 0 && onJumpNextNeedsHuman && (
          <Tooltip title="点击跳转到下一项待你处理的工作项（快捷键 N）">
            <button
              type="button"
              className={`keel-needs-jump-btn keel-pressable-compact${redlineCount > 0 ? ' redline' : ''}`}
              onClick={onJumpNextNeedsHuman}
              data-testid="jump-needs-human"
            >
              <span className="keel-needs-jump-dot" aria-hidden="true" />
              <span>
                {redlineCount > 0 ? `红线待批 · ${redlineCount}` : `待你处理 · ${totalNeedsYou}`}
              </span>
            </button>
          </Tooltip>
        )}
        {doctor !== null && Array.isArray(doctor.harnesses) && (
          <Popover
            trigger="click"
            placement="bottomRight"
            title={
              <Space style={{ width: '100%', justifyContent: 'space-between' }}>
                <span>宿主 Harness 与守护进程</span>
                {onRefreshDoctor ? (
                  <Button
                    type="link"
                    size="small"
                    icon={<ReloadOutlined spin={doctorLoading} />}
                    onClick={onRefreshDoctor}
                    style={{ padding: 0 }}
                  >
                    刷新
                  </Button>
                ) : null}
              </Space>
            }
            content={
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 280 }}>
                {doctor.blockers.length > 0 && (
                  <div className="keel-popover-blocker">
                    {doctor.blockers.map((b) => (
                      <div key={b}>阻断：{b}</div>
                    ))}
                  </div>
                )}
                {doctor.harnesses.map((h) => (
                  <div
                    key={h.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      fontSize: 12,
                    }}
                  >
                    <Space size={4}>
                      <span>{harnessDisplayName(h.id)}</span>
                      {h.id === doctor.selected_harness && <Tag color="green">默认</Tag>}
                    </Space>
                    <Space size={4}>
                      <Tag
                        color={
                          h.available
                            ? 'success'
                            : h.id === doctor.selected_harness
                              ? 'error'
                              : 'default'
                        }
                      >
                        {h.available ? (h.version ?? '可用') : '缺失'}
                      </Tag>
                      <Tag
                        color={
                          h.credentials.status === 'ready'
                            ? 'success'
                            : h.credentials.status === 'missing'
                              ? 'error'
                              : 'warning'
                        }
                      >
                        {h.credentials.status === 'ready'
                          ? '凭据就绪'
                          : h.credentials.status === 'missing'
                            ? '凭据缺失'
                            : '未验证'}
                      </Tag>
                    </Space>
                  </div>
                ))}
                {serviceHealth.length > 0 && (
                  <div className="keel-popover-workers">
                    <div className="keel-popover-workers-title">守护循环（worker_health）</div>
                    {serviceHealth.map((w) => {
                      const bad = w.status === 'DEGRADED' || w.status === 'STOPPED' || w.stale
                      const healthy = !bad && (w.status === 'OK' || w.status === 'RUNNING')
                      return (
                        <div key={w.name} className="keel-popover-worker-row">
                          <span className="mono">{w.name}</span>
                          <Tag color={bad ? 'error' : healthy ? 'success' : 'default'}>
                            {w.stale
                              ? '心跳超时'
                              : w.status === 'OK'
                                ? '正常'
                                : w.status === 'RUNNING'
                                  ? '运行中'
                                  : w.status}
                          </Tag>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            }
          >
            <button
              type="button"
              className={`keel-crumb-btn keel-harness-pill keel-pressable-compact${infraHasAlert ? ' keel-harness-pill-alert' : ''}`}
              data-testid="topbar-harness-pill"
              title={
                harnessHasBlocker
                  ? '宿主默认 Harness 存在阻断项，点击查看详情'
                  : unhealthyDaemons.length > 0
                    ? `${unhealthyDaemons.length} 个后台守护进程异常或心跳超时，点击查看详情`
                    : '查看检测到的宿主 Harness 与守护进程状态'
              }
            >
              {infraHasAlert ? (
                <ExclamationCircleFilled
                  style={{ color: 'var(--keel-red)', fontSize: 12 }}
                  aria-hidden="true"
                />
              ) : (
                <span className="keel-status-dot done" aria-hidden="true" />
              )}
              <span>
                {harnessHasBlocker
                  ? `Harness 异常 · ${doctor.harnesses.filter((h) => h.available).length}/${doctor.harnesses.length}`
                  : unhealthyDaemons.length > 0
                    ? `守护异常 · ${unhealthyDaemons.length}`
                    : `Harness ${doctor.harnesses.filter((h) => h.available).length}/${doctor.harnesses.length}`}
              </span>
            </button>
          </Popover>
        )}
        <div className="keel-sync-pill" data-status={syncStatus}>
          <Tooltip title={`${syncText}（点击立即刷新）`}>
            <button
              type="button"
              className="keel-sync-refresh keel-pressable-compact"
              onClick={onManualRefresh}
              aria-label="刷新"
            >
              <span className={`keel-sync-dot ${dotClass}`} />
              <span className="keel-sync-label">{syncLabel}</span>
              <ReloadOutlined
                spin={syncStatus === 'loading'}
                style={{ fontSize: 11, color: 'var(--keel-ink-3)' }}
              />
            </button>
          </Tooltip>
          <span className="keel-sync-sep" aria-hidden="true" />
          <Tooltip title={autoRefresh ? '暂停 5 秒自动同步' : '恢复 5 秒自动同步'}>
            <button
              type="button"
              className="keel-sync-toggle keel-pressable-compact"
              onClick={() => onToggleAutoRefresh(!autoRefresh)}
              aria-label="自动刷新"
              aria-pressed={autoRefresh}
            >
              {autoRefresh ? <PauseOutlined /> : <CaretRightOutlined />}
            </button>
          </Tooltip>
        </div>

        <Tooltip title={isDark ? '切换浅色外观' : '切换深色外观'}>
          <Button
            type="text"
            size="small"
            className="keel-pressable-compact"
            icon={
              <span key={isDark ? 'sun' : 'moon'} className="keel-icon-swap">
                {isDark ? <SunOutlined /> : <MoonOutlined />}
              </span>
            }
            onClick={onToggleTheme}
            aria-label="切换主题"
          />
        </Tooltip>

        <span className="keel-divider-v" />

        <Tooltip title="退出控制台登录">
          <Button
            type="text"
            size="small"
            className="keel-pressable-compact keel-logout-btn"
            icon={<LogoutOutlined />}
            onClick={onLogout}
            data-testid="logout-btn"
          >
            <span className="keel-logout-label">退出</span>
          </Button>
        </Tooltip>
      </div>
    </header>
  )
}
