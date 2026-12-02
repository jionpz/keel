import {
  AppstoreOutlined,
  BranchesOutlined,
  CheckCircleOutlined,
  DownOutlined,
  FolderOutlined,
  LogoutOutlined,
  MoonOutlined,
  ReloadOutlined,
  SearchOutlined,
  SunOutlined,
} from '@ant-design/icons'
import type { MenuProps } from 'antd'
import { Badge, Button, Dropdown, Space, Switch, Tooltip } from 'antd'
import type { ProjectGroup, ViewMode, WorkItem } from '../types.js'
import { shortRepoTitle } from '../utils/format.js'

interface TopBarProps {
  readonly viewMode: ViewMode
  readonly onChangeViewMode: (mode: ViewMode) => void
  readonly projects: readonly ProjectGroup[]
  readonly activeProject: ProjectGroup | null
  readonly onSelectProject: (repo: string) => void
  readonly activeItem: WorkItem | null
  readonly projectItems: readonly WorkItem[]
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
}

export function TopBar({
  viewMode,
  onChangeViewMode,
  projects,
  activeProject,
  onSelectProject,
  activeItem,
  projectItems,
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
}: TopBarProps) {
  const viewMenu: MenuProps = {
    items: [
      {
        key: 'workspace',
        icon: <CheckCircleOutlined />,
        label: 'Issue 工作台（三栏）',
        onClick: () => onChangeViewMode('workspace'),
      },
      {
        key: 'overview',
        icon: <AppstoreOutlined />,
        label: '项目总览与 14 天统计',
        onClick: () => onChangeViewMode('overview'),
      },
      {
        key: 'workflow',
        icon: <BranchesOutlined />,
        label: '托管工作流图谱',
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
    items: projectItems.slice(0, 20).map((it) => ({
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

  return (
    <header className="keel-topbar">
      <div className="keel-topbar-left">
        <button
          type="button"
          className="keel-brand"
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

        <nav className="keel-breadcrumb" aria-label="导航路径">
          <Dropdown menu={viewMenu} trigger={['click']}>
            <button type="button" className="keel-crumb-btn" data-testid="nav-view-switch">
              <span>
                {viewMode === 'overview' ? '总览' : viewMode === 'workflow' ? '工作流' : '项目'}
              </span>
              <DownOutlined style={{ fontSize: 10 }} />
            </button>
          </Dropdown>

          {viewMode === 'workspace' && (
            <>
              <span className="keel-crumb-sep">/</span>
              <Dropdown menu={projectMenu} trigger={['click']} disabled={projects.length === 0}>
                <button type="button" className="keel-crumb-btn" title={projectFullName}>
                  <span className="keel-crumb-ref">{projectDisplay}</span>
                  <DownOutlined style={{ fontSize: 10 }} />
                </button>
              </Dropdown>

              <span className="keel-crumb-sep">/</span>
              <Dropdown menu={itemMenu} trigger={['click']} disabled={projectItems.length === 0}>
                <button
                  type="button"
                  className="keel-crumb-btn active keel-crumb-item"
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
        className="keel-search-trigger"
        onClick={onOpenSearch}
        data-testid="global-search-trigger"
      >
        <SearchOutlined />
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          搜索任务、项目、分支或提交 (⌘K)
        </span>
      </button>

      <div className="keel-topbar-right">
        <Tooltip title={autoRefresh ? '每 5 秒自动同步中（可点击切换）' : '自动同步已暂停'}>
          <div className="keel-sync-pill">
            <span
              className={`keel-sync-dot ${
                syncStatus === 'error' ? 'err' : syncStatus === 'partial' ? 'warn' : ''
              }`}
            />
            <span>{syncText}</span>
            <Switch
              size="small"
              checked={autoRefresh}
              onChange={onToggleAutoRefresh}
              aria-label="自动刷新"
            />
          </div>
        </Tooltip>

        <Tooltip title="立即刷新">
          <Button
            type="text"
            size="small"
            icon={<ReloadOutlined spin={syncStatus === 'loading'} />}
            onClick={onManualRefresh}
            aria-label="刷新"
          />
        </Tooltip>

        <Tooltip title={isDark ? '切换亮色主题' : '切换暗色主题'}>
          <Button
            type="text"
            size="small"
            icon={isDark ? <SunOutlined /> : <MoonOutlined />}
            onClick={onToggleTheme}
            aria-label="切换主题"
          />
        </Tooltip>

        <Tooltip title="退出登录">
          <Button
            type="text"
            size="small"
            icon={<LogoutOutlined />}
            onClick={onLogout}
            data-testid="logout-btn"
          >
            退出
          </Button>
        </Tooltip>
      </div>
    </header>
  )
}
