import {
  AppstoreOutlined,
  BranchesOutlined,
  FireOutlined,
  FolderOutlined,
  MoonOutlined,
  ReloadOutlined,
  SearchOutlined,
  SunOutlined,
} from '@ant-design/icons'
import { Empty, Input, Modal, Tag, Typography } from 'antd'
import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ConsoleMeta, ProjectGroup, ViewMode, WorkflowRecord, WorkItem } from '../types.js'
import { extractIssueRefNumber, shortId, shortRepo } from '../utils/format.js'
import { antdTagColor, humanStatusLabel, statusToneOf } from '../utils/statusText.js'
import { workflowDisplayTitle } from '../utils/workflowRequest.js'
import { groupWorkItems, recordNeedsHuman, statusDisplayLabel } from '../utils/workItems.js'

interface CommandPaletteProps {
  readonly open: boolean
  readonly onClose: () => void
  readonly items: readonly WorkItem[]
  readonly projects: readonly ProjectGroup[]
  readonly workflows: readonly WorkflowRecord[]
  readonly meta: ConsoleMeta | null
  readonly isDark: boolean
  readonly onSelectItem: (item: WorkItem) => void
  readonly onSelectProject: (repo: string) => void
  readonly onSelectWorkflow: (workflowId: string) => void
  readonly onChangeViewMode: (mode: ViewMode) => void
  readonly onToggleTheme: () => void
  readonly onManualRefresh: () => void
}

interface PaletteCommand {
  readonly id: string
  readonly domId: string
  readonly section: 'groups' | 'projects' | 'workflows' | 'actions'
  readonly onExecute: () => void
}

function toDomOptionId(prefix: string, idx: number): string {
  return `${prefix}-opt-${idx}`
}

export function CommandPalette({
  open,
  onClose,
  items,
  projects,
  workflows,
  meta,
  isDark,
  onSelectItem,
  onSelectProject,
  onSelectWorkflow,
  onChangeViewMode,
  onToggleTheme,
  onManualRefresh,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const listboxId = useId()

  const q = query.trim().toLowerCase()

  const groups = useMemo(
    () => (open ? groupWorkItems(items, workflows) : []),
    [open, items, workflows],
  )

  const matchedGroups = useMemo(() => {
    if (!open) return []
    if (!q) return groups.slice(0, 8)
    return groups
      .filter((group) => {
        const hay = [
          group.shortRef,
          group.title,
          group.repo,
          group.primary.id,
          ...group.children.flatMap((it) => [
            it.title,
            it.shortRef,
            it.id,
            it.work_branch ?? '',
            it.ticket_id ?? '',
            it.external_issue ?? '',
            it.pr_number != null ? `#${it.pr_number} pr${it.pr_number}` : '',
            it.status,
          ]),
        ]
          .join(' ')
          .toLowerCase()
        return hay.includes(q)
      })
      .slice(0, 12)
  }, [open, groups, q])

  const matchedProjects = useMemo(() => {
    if (!q) return projects.slice(0, 4)
    return projects
      .filter((p) => p.repo.toLowerCase().includes(q) || p.shortName.toLowerCase().includes(q))
      .slice(0, 5)
  }, [projects, q])

  const matchedWorkflows = useMemo(() => {
    if (!q) return []
    const groupedIssueKeys = new Set(matchedGroups.map((group) => group.key))
    const groupedIds = new Set(
      matchedGroups.flatMap((group) => group.children.map((item) => item.id)),
    )
    return workflows
      .filter((w) => {
        if (
          w.tickets?.some((t) =>
            groupedIds.has(t.ticket_task_id ?? `${w.id}:${t.ticket_id ?? t.node_key ?? 'node'}`),
          )
        )
          return false
        const issueRef = extractIssueRefNumber(w.external_issue)
        if (issueRef && groupedIssueKeys.has(`${w.repo}|${issueRef}`)) return false
        const hay =
          `${w.id} ${w.request ?? ''} ${w.baseline_commit ?? ''} ${w.repo ?? ''}`.toLowerCase()
        return hay.includes(q)
      })
      .slice(0, 5)
  }, [workflows, q, matchedGroups])

  const quickActions = useMemo(() => {
    const all = [
      {
        id: 'act-workspace',
        label: '切换到任务工作台',
        keywords: '工作台 workspace 三栏 issue',
        icon: <AppstoreOutlined style={{ marginRight: 6 }} />,
        run: () => onChangeViewMode('workspace'),
      },
      {
        id: 'act-triage',
        label: '打开待拍板与异常处理',
        keywords: '拍板 红线 分诊 待处理 triage redline',
        icon: <FireOutlined style={{ marginRight: 6, color: 'var(--keel-red)' }} />,
        run: () => onChangeViewMode('triage'),
      },
      {
        id: 'act-overview',
        label: '打开运行总览与统计',
        keywords: '总览 统计 overview stats',
        icon: <AppstoreOutlined style={{ marginRight: 6 }} />,
        run: () => onChangeViewMode('overview'),
      },
      {
        id: 'act-workflow',
        label: '打开工作流编排',
        keywords: '工作流 编排 图谱 workflow dag',
        icon: <BranchesOutlined style={{ marginRight: 6 }} />,
        run: () => onChangeViewMode('workflow'),
      },
      {
        id: 'act-theme',
        label: isDark ? '切换为浅色外观' : '切换为深色外观',
        keywords: '主题 外观 深色 浅色 dark light theme',
        icon: isDark ? (
          <SunOutlined style={{ marginRight: 6 }} />
        ) : (
          <MoonOutlined style={{ marginRight: 6 }} />
        ),
        run: () => onToggleTheme(),
      },
      {
        id: 'act-refresh',
        label: '立即刷新全部数据',
        keywords: '刷新 同步 refresh sync',
        icon: <ReloadOutlined style={{ marginRight: 6 }} />,
        run: () => onManualRefresh(),
      },
    ]
    if (!q) return []
    return all.filter((a) => `${a.label} ${a.keywords}`.toLowerCase().includes(q))
  }, [q, isDark, onChangeViewMode, onToggleTheme, onManualRefresh])

  const flatCommands = useMemo<PaletteCommand[]>(() => {
    const list: PaletteCommand[] = []
    const pushCmd = (id: string, section: PaletteCommand['section'], onExecute: () => void) => {
      list.push({ id, domId: toDomOptionId(listboxId, list.length), section, onExecute })
    }
    for (const group of matchedGroups) {
      pushCmd(`group:${group.key}`, 'groups', () => {
        onSelectItem(group.primary)
        onClose()
      })
    }
    for (const p of matchedProjects) {
      pushCmd(`proj:${p.repo}`, 'projects', () => {
        onSelectProject(p.repo)
        onClose()
      })
    }
    for (const w of matchedWorkflows) {
      pushCmd(`wf:${w.id}`, 'workflows', () => {
        onSelectWorkflow(w.id)
        onClose()
      })
    }
    for (const a of quickActions) {
      pushCmd(`act:${a.id}`, 'actions', () => {
        a.run()
        onClose()
      })
    }
    return list
  }, [
    listboxId,
    matchedGroups,
    matchedProjects,
    matchedWorkflows,
    quickActions,
    onSelectItem,
    onSelectProject,
    onSelectWorkflow,
    onClose,
  ])

  const commandById = useMemo(() => {
    const map = new Map<string, { index: number; cmd: PaletteCommand }>()
    for (const [index, cmd] of flatCommands.entries()) {
      map.set(cmd.id, { index, cmd })
    }
    return map
  }, [flatCommands])

  const activeIndex = useMemo(() => {
    if (flatCommands.length === 0) return -1
    if (selectedId) {
      const found = commandById.get(selectedId)
      if (found) return found.index
    }
    return 0
  }, [flatCommands.length, selectedId, commandById])

  const activeCommand = activeIndex >= 0 ? (flatCommands[activeIndex] ?? null) : null

  useEffect(() => {
    if (!open) return
    if (activeCommand && selectedId !== activeCommand.id) {
      setSelectedId(activeCommand.id)
    }
  }, [open, activeCommand, selectedId])

  useEffect(() => {
    if (!open) {
      setQuery('')
      setSelectedId(null)
    }
  }, [open])

  const handleQueryChange = (nextQuery: string) => {
    setQuery(nextQuery)
    setSelectedId(null)
  }

  useEffect(() => {
    if (!activeCommand || !listRef.current) return
    const el = listRef.current.querySelector<HTMLElement>(`#${CSS.escape(activeCommand.domId)}`)
    el?.scrollIntoView?.({ block: 'nearest' })
  }, [activeCommand])

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (flatCommands.length === 0) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      const nextIdx = (Math.max(0, activeIndex) + 1) % flatCommands.length
      setSelectedId(flatCommands[nextIdx]?.id ?? null)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      const nextIdx = (Math.max(0, activeIndex) - 1 + flatCommands.length) % flatCommands.length
      setSelectedId(flatCommands[nextIdx]?.id ?? null)
    } else if (e.key === 'Enter') {
      if (activeCommand) {
        e.preventDefault()
        activeCommand.onExecute()
      }
    }
  }

  return (
    <Modal
      open={open}
      onCancel={onClose}
      footer={null}
      closable={false}
      width={580}
      styles={{ body: { padding: 12 } }}
      destroyOnHidden
      className="keel-palette-modal"
    >
      <Input
        autoFocus
        size="middle"
        variant="borderless"
        role="combobox"
        aria-expanded={open}
        aria-controls={listboxId}
        aria-autocomplete="list"
        aria-activedescendant={activeCommand?.domId}
        prefix={<SearchOutlined style={{ color: 'var(--keel-ink-3)' }} />}
        placeholder="搜索 Issue 编号、标题、项目、分支，或输入「总览 / 深色 / 刷新」…"
        value={query}
        onChange={(e) => handleQueryChange(e.target.value)}
        onKeyDown={handleKeyDown}
        allowClear
      />
      <div
        id={listboxId}
        ref={listRef}
        role="listbox"
        aria-label="搜索结果"
        style={{
          borderTop: '1px solid var(--keel-border)',
          marginTop: 6,
          paddingTop: 8,
          maxHeight: 380,
          overflowY: 'auto',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        }}
      >
        {matchedGroups.length > 0 && (
          <div>
            <div className="keel-side-label" style={{ marginBottom: 4 }}>
              任务与需求
            </div>
            {matchedGroups.map((group) => {
              const needsHuman = group.children.some(recordNeedsHuman)
              const primary = group.primary
              const cmdId = `group:${group.key}`
              const entry = commandById.get(cmdId)
              const isSelected = activeCommand?.id === cmdId
              const tone = statusToneOf(primary.status, {
                needsHuman,
                decisionStatus: primary.decision_status ?? null,
                controlMode: primary.control_mode ?? null,
                completionTarget: primary.completion_target ?? null,
              })
              return (
                <button
                  key={group.key}
                  id={entry?.cmd.domId}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={`keel-issue-item keel-palette-row${
                    isSelected ? ' palette-active active' : ''
                  }`}
                  onMouseEnter={() => setSelectedId(cmdId)}
                  onClick={() => {
                    onSelectItem(primary)
                    onClose()
                  }}
                >
                  <span className="keel-issue-body">
                    <span className="keel-issue-text">
                      <strong className="keel-issue-ref">{group.shortRef}</strong>
                      {group.title}
                    </span>
                    <span
                      className="keel-issue-meta"
                      style={{ fontSize: 11, color: 'var(--keel-ink-3)' }}
                    >
                      <span>{shortRepo(group.repo)}</span>
                      {group.children.length > 1 ? (
                        <span>· {group.children.length} 个关联项</span>
                      ) : null}
                    </span>
                  </span>
                  <Tag color={antdTagColor(tone)} className="keel-compact-tag">
                    {statusDisplayLabel(primary, meta)}
                  </Tag>
                </button>
              )
            })}
          </div>
        )}

        {matchedProjects.length > 0 && (
          <div>
            <div className="keel-side-label" style={{ marginBottom: 4 }}>
              项目
            </div>
            {matchedProjects.map((p) => {
              const cmdId = `proj:${p.repo}`
              const entry = commandById.get(cmdId)
              const isSelected = activeCommand?.id === cmdId
              return (
                <button
                  key={p.repo}
                  id={entry?.cmd.domId}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={`keel-issue-item keel-palette-row${
                    isSelected ? ' palette-active active' : ''
                  }`}
                  onMouseEnter={() => setSelectedId(cmdId)}
                  onClick={() => {
                    onSelectProject(p.repo)
                    onClose()
                  }}
                >
                  <span className="keel-issue-text">
                    <FolderOutlined style={{ marginRight: 6 }} />
                    {p.shortName}
                  </span>
                  <span className="tabular" style={{ fontSize: 11, color: 'var(--keel-ink-3)' }}>
                    {p.counts.all} 项{p.needsYou > 0 ? ` · ${p.needsYou} 待处理` : ''}
                  </span>
                </button>
              )
            })}
          </div>
        )}

        {matchedWorkflows.length > 0 && (
          <div>
            <div className="keel-side-label" style={{ marginBottom: 4 }}>
              工作流
            </div>
            {matchedWorkflows.map((w) => {
              const cmdId = `wf:${w.id}`
              const entry = commandById.get(cmdId)
              const isSelected = activeCommand?.id === cmdId
              const wfTone = statusToneOf(w.status)
              const wfRef = extractIssueRefNumber(w.external_issue)
              const wfTitle = workflowDisplayTitle(w.request, shortId(w.id))
              return (
                <button
                  key={w.id}
                  id={entry?.cmd.domId}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={`keel-issue-item keel-palette-row${
                    isSelected ? ' palette-active active' : ''
                  }`}
                  onMouseEnter={() => setSelectedId(cmdId)}
                  onClick={() => {
                    onSelectWorkflow(w.id)
                    onClose()
                  }}
                >
                  <span className="keel-issue-text">
                    <BranchesOutlined style={{ marginRight: 6 }} />
                    {wfRef ? <strong style={{ marginRight: 6 }}>{wfRef}</strong> : null}
                    {wfTitle}
                  </span>
                  <Tag color={antdTagColor(wfTone)} className="keel-compact-tag">
                    {humanStatusLabel(w.status, meta)}
                  </Tag>
                </button>
              )
            })}
          </div>
        )}

        {quickActions.length > 0 && (
          <div>
            <div className="keel-side-label" style={{ marginBottom: 4 }}>
              快捷操作
            </div>
            {quickActions.map((act) => {
              const cmdId = `act:${act.id}`
              const entry = commandById.get(cmdId)
              const isSelected = activeCommand?.id === cmdId
              return (
                <button
                  key={act.id}
                  id={entry?.cmd.domId}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={`keel-issue-item keel-palette-row${
                    isSelected ? ' palette-active active' : ''
                  }`}
                  onMouseEnter={() => setSelectedId(cmdId)}
                  onClick={() => {
                    act.run()
                    onClose()
                  }}
                >
                  <span className="keel-issue-text">
                    {act.icon}
                    {act.label}
                  </span>
                  <span className="keel-meta-pill">命令</span>
                </button>
              )
            })}
          </div>
        )}

        {flatCommands.length === 0 && (
          <Empty
            description="没有匹配的任务、项目或快捷操作"
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            styles={{ image: { height: 32, marginBottom: 6 } }}
          />
        )}
      </div>

      <div className="keel-palette-footer">
        <span>
          <Typography.Text keyboard>↑↓</Typography.Text> 选择
        </span>
        <span>
          <Typography.Text keyboard>↵</Typography.Text> 打开
        </span>
        <span>
          <Typography.Text keyboard>Esc</Typography.Text> 关闭
        </span>
      </div>
    </Modal>
  )
}
