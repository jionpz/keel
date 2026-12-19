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
import {
  Alert,
  Badge,
  Button,
  Divider,
  Dropdown,
  Popconfirm,
  Popover,
  Space,
  Tag,
  Tooltip,
} from 'antd'
import { useMemo } from 'react'
import type {
  DoctorReportResponse,
  ProjectGroup,
  ViewMode,
  WorkerHealthItem,
  WorkItem,
} from '../types.js'
import { shortRepoTitle } from '../utils/format.js'
import { workerComponentLabel, workerHealthStatusLabel } from '../utils/statusText.js'
import { buildTriageEntries } from '../utils/triage.js'
import { isMacPlatform } from '../utils/uiHelpers.js'
import { recordIsRedline } from '../utils/workItems.js'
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
  const triageEntries = useMemo(() => buildTriageEntries(allItems, null), [allItems])
  const redlineGroups = triageEntries.filter((entry) => entry.lane === 'redline').length
  const humanGroups = triageEntries.filter(
    (entry) => entry.lane === 'redline' || entry.lane === 'human',
  ).length
  const triageBadgeCount = triageEntries.length
  const redlineCount = redlineGroups > 0 ? redlineGroups : allItems.filter(recordIsRedline).length
  const displayNeedsCount = humanGroups > 0 ? humanGroups : totalNeedsYou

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
        label: '工作台',
        onClick: () => onChangeViewMode('workspace'),
      },
      {
        key: 'triage',
        icon: <FireOutlined />,
        label: '拍板中心',
        onClick: () => onChangeViewMode('triage'),
      },
      {
        key: 'overview',
        icon: <AppstoreOutlined />,
        label: '总览',
        onClick: () => onChangeViewMode('overview'),
      },
      {
        key: 'workflow',
        icon: <BranchesOutlined />,
        label: '工作流',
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
          {p.needsYou > 0 ? <Badge count={`${p.needsYou} 待处理`} color="#b45309" /> : null}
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
          <strong className="mono" style={{ marginRight: 6 }}>
            {it.shortRef}
          </strong>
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

  const syncBadgeStatus =
    syncStatus === 'error'
      ? 'error'
      : syncStatus === 'partial'
        ? 'warning'
        : !autoRefresh
          ? 'default'
          : syncStatus === 'loading'
            ? 'processing'
            : 'success'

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
        <Button
          type="text"
          size="small"
          className="keel-brand"
          onClick={() => onChangeViewMode('workspace')}
          title="返回 Keel 工作台"
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 18 18"
            fill="none"
            stroke="var(--keel-emerald)"
            strokeWidth="1.9"
            aria-hidden="true"
          >
            <path
              d="M9 2v13M4 6.5l5 3.2 5-3.2M5.2 12.2L9 15l3.8-2.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span>Keel</span>
        </Button>

        <Divider orientation="vertical" style={{ margin: '0 2px', height: 16 }} />

        <nav className="keel-nav-tabs" aria-label="主视图">
          {VIEW_TABS.map((tab) => {
            const active = viewMode === tab.key
            return (
              <button
                key={tab.key}
                type="button"
                className={`keel-nav-tab${active ? ' active' : ''}`}
                aria-current={active ? 'page' : undefined}
                onClick={() => onChangeViewMode(tab.key)}
              >
                <span>{tab.label}</span>
                {tab.key === 'triage' && triageBadgeCount > 0 ? (
                  <span
                    className={`keel-nav-badge ${redlineGroups > 0 ? 'red' : 'amber'}`}
                    title={
                      redlineGroups > 0
                        ? `${redlineGroups} 项安全红线待拍板，共 ${triageBadgeCount} 项待处理`
                        : `${triageBadgeCount} 项待处理`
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
            <Button
              type="text"
              size="small"
              className="keel-crumb-btn keel-crumb-view-mobile"
              data-testid="nav-view-switch"
            >
              <span>
                {viewMode === 'overview'
                  ? '总览'
                  : viewMode === 'workflow'
                    ? '工作流'
                    : viewMode === 'triage'
                      ? '拍板中心'
                      : '工作台'}
              </span>
              <DownOutlined style={{ fontSize: 9 }} />
            </Button>
          </Dropdown>

          {viewMode === 'workspace' && (
            <>
              <span className="keel-crumb-sep keel-crumb-view-mobile">/</span>
              <Dropdown menu={projectMenu} trigger={['click']} disabled={projects.length === 0}>
                <Button type="text" size="small" className="keel-crumb-btn" title={projectFullName}>
                  <span className="keel-crumb-ref">{projectDisplay}</span>
                  <DownOutlined style={{ fontSize: 9 }} />
                </Button>
              </Dropdown>

              <span className="keel-crumb-sep">/</span>
              <Dropdown menu={itemMenu} trigger={['click']} disabled={projectItems.length === 0}>
                <Button
                  type="text"
                  size="small"
                  className="keel-crumb-btn keel-crumb-item"
                  title={itemDisplay}
                >
                  <span className="keel-crumb-ref mono">{itemRef}</span>
                  {itemTitle ? <span className="keel-crumb-title">· {itemTitle}</span> : null}
                  <DownOutlined style={{ fontSize: 9, flexShrink: 0 }} />
                </Button>
              </Dropdown>
            </>
          )}
        </nav>
      </div>

      <Button
        size="small"
        className="keel-search-trigger"
        onClick={onOpenSearch}
        data-testid="global-search-trigger"
        aria-label={`搜索任务、项目、分支或提交 (${shortcutLabel})`}
      >
        <span className="keel-search-trigger-left">
          <SearchOutlined style={{ fontSize: 12 }} />
          <span className="keel-search-text">搜索任务、项目、分支…</span>
        </span>
        <kbd className="keel-kbd">{shortcutLabel}</kbd>
      </Button>

      <div className="keel-topbar-right">
        {totalNeedsYou > 0 && onJumpNextNeedsHuman && (
          <Tooltip title="跳转到下一项待你处理的任务（快捷键 N）">
            <Button
              size="small"
              color={redlineCount > 0 ? 'danger' : 'orange'}
              variant="filled"
              onClick={onJumpNextNeedsHuman}
              data-testid="jump-needs-human"
            >
              <Badge status={redlineCount > 0 ? 'error' : 'warning'} />
              <span className="tabular">
                {redlineCount > 0
                  ? `红线待批 · ${redlineCount}`
                  : `待你处理 · ${displayNeedsCount}`}
              </span>
            </Button>
          </Tooltip>
        )}

        {doctor !== null && Array.isArray(doctor.harnesses) && (
          <Popover
            trigger="click"
            placement="bottomRight"
            title={
              <Space style={{ width: '100%', justifyContent: 'space-between' }}>
                <span>AI 编程工具与后台服务</span>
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
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 276 }}>
                {doctor.blockers.length > 0 && (
                  <Alert
                    type="error"
                    showIcon
                    title={doctor.blockers.map((b) => `阻塞问题：${b}`).join('；')}
                  />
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
                    <Space size={5}>
                      <span>{harnessDisplayName(h.id)}</span>
                      {h.id === doctor.selected_harness && (
                        <span className="keel-meta-pill">默认</span>
                      )}
                    </Space>
                    <Space size={4}>
                      <Tag
                        className="keel-compact-tag"
                        color={
                          h.available
                            ? 'success'
                            : h.id === doctor.selected_harness
                              ? 'error'
                              : 'default'
                        }
                      >
                        {h.available ? (h.version ?? '已安装') : '未安装'}
                      </Tag>
                      {(h.available || h.id === doctor.selected_harness) && (
                        <Tag
                          className="keel-compact-tag"
                          color={
                            h.credentials.status === 'ready'
                              ? 'success'
                              : h.credentials.status === 'missing'
                                ? 'error'
                                : 'warning'
                          }
                        >
                          {h.credentials.status === 'ready'
                            ? '账号就绪'
                            : h.credentials.status === 'missing'
                              ? '缺少密钥'
                              : '待验证'}
                        </Tag>
                      )}
                    </Space>
                  </div>
                ))}
                {serviceHealth.length > 0 && (
                  <div className="keel-popover-workers">
                    <div className="keel-popover-workers-title">后台服务状态</div>
                    {serviceHealth.map((w) => {
                      const bad = w.status === 'DEGRADED' || w.status === 'STOPPED' || w.stale
                      const healthy = !bad && (w.status === 'OK' || w.status === 'RUNNING')
                      const compLabel = workerComponentLabel(w.name)
                      return (
                        <div key={w.name} className="keel-popover-worker-row" title={w.name}>
                          <span>{compLabel}</span>
                          <Tag
                            className="keel-compact-tag"
                            color={bad ? 'error' : healthy ? 'success' : 'default'}
                          >
                            {workerHealthStatusLabel(w.status, w.stale)}
                          </Tag>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            }
          >
            <Button
              size="small"
              color={infraHasAlert ? 'danger' : 'default'}
              variant={infraHasAlert ? 'filled' : 'outlined'}
              data-testid="topbar-harness-pill"
              title={
                harnessHasBlocker
                  ? '默认 AI 编程工具存在环境问题，点击查看详情'
                  : unhealthyDaemons.length > 0
                    ? `${unhealthyDaemons.length} 个后台服务异常或心跳超时，点击查看详情`
                    : '查看本机 AI 编程工具与后台服务状态'
              }
            >
              {infraHasAlert ? (
                <ExclamationCircleFilled style={{ fontSize: 11 }} aria-hidden="true" />
              ) : (
                <Badge status="success" />
              )}
              <span className="tabular">
                {harnessHasBlocker
                  ? `工具异常 · ${doctor.harnesses.filter((h) => h.available).length}/${doctor.harnesses.length}`
                  : unhealthyDaemons.length > 0
                    ? `后台异常 · ${unhealthyDaemons.length}`
                    : `AI 工具 ${doctor.harnesses.filter((h) => h.available).length}/${doctor.harnesses.length}`}
              </span>
            </Button>
          </Popover>
        )}

        <Space.Compact size="small" data-status={syncStatus}>
          <Tooltip title={`${syncText}（点击立即刷新）`}>
            <Button size="small" onClick={onManualRefresh} aria-label="刷新">
              <Badge status={syncBadgeStatus} />
              <span className="keel-sync-label">{syncLabel}</span>
              <ReloadOutlined
                spin={syncStatus === 'loading'}
                style={{ fontSize: 11, color: 'var(--keel-ink-3)', marginLeft: 3 }}
              />
            </Button>
          </Tooltip>
          <Tooltip title={autoRefresh ? '暂停 5 秒自动同步' : '恢复 5 秒自动同步'}>
            <Button
              size="small"
              icon={autoRefresh ? <PauseOutlined /> : <CaretRightOutlined />}
              onClick={() => onToggleAutoRefresh(!autoRefresh)}
              aria-label="自动刷新"
              aria-pressed={autoRefresh}
            />
          </Tooltip>
        </Space.Compact>

        <Tooltip title={isDark ? '切换为浅色外观' : '切换为深色外观'}>
          <Button
            type="text"
            size="small"
            icon={
              <span key={isDark ? 'sun' : 'moon'} className="keel-icon-swap">
                {isDark ? <SunOutlined /> : <MoonOutlined />}
              </span>
            }
            onClick={onToggleTheme}
            aria-label="切换主题"
          />
        </Tooltip>

        <Divider orientation="vertical" style={{ margin: '0 1px', height: 14 }} />

        <Popconfirm
          title="确认退出控制台登录？"
          description="退出后需要重新输入访问口令，未提交的输入内容不会保留。"
          okText="确认退出"
          cancelText="取消"
          placement="bottomRight"
          onConfirm={onLogout}
        >
          <Tooltip title="退出控制台登录">
            <Button type="text" size="small" icon={<LogoutOutlined />} data-testid="logout-btn">
              <span className="keel-logout-label">退出</span>
            </Button>
          </Tooltip>
        </Popconfirm>
      </div>
    </header>
  )
}
