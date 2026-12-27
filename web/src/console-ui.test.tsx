// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  projectTicketViewModel,
  projectWorkflowFallbackViewModel,
  projectWorkItems,
} from '../../src/cli/console-projection.js'
import type {
  WorkflowRecord as ServerWorkflowRecord,
  TicketDetailInput,
  WorkflowDetailInput,
} from '../../src/cli/console-projection-types.js'
import { App } from './App.js'
import { ConsoleApiError, isConflictApiError, resolveSafeNextPath } from './api.js'
import { CenterTimeline } from './components/CenterTimeline.js'
import { CommandPalette } from './components/CommandPalette.js'
import { HarnessStatusPanel } from './components/HarnessStatusPanel.js'
import { LoginView } from './components/LoginView.js'
import { MarkdownContent } from './components/MarkdownContent.js'
import { OverviewView } from './components/OverviewView.js'
import { ProjectDecisionsDrawer } from './components/ProjectDecisionsDrawer.js'
import { ProjectSidebar } from './components/ProjectSidebar.js'
import { RightInspector } from './components/RightInspector.js'
import { TeamChatBox } from './components/TeamChatBox.js'
import { TopBar } from './components/TopBar.js'
import { TriageInboxView } from './components/TriageInboxView.js'
import { WorkflowView } from './components/WorkflowView.js'
import type {
  ConsoleMeta,
  DoctorReportResponse,
  OwnerDecisionCard,
  RepoQueueStatusResponse,
  TicketDetailResponse,
  WorkflowDetailResponse,
  WorkflowRecord,
  WorkItem,
} from './types.js'
import {
  decisionSubmissionCount,
  resetDecisionSubmissions,
  resolveDefaultGateOption,
} from './utils/decisionGate.js'
import { groupTimelineByDay, type WorkspaceDetailModel } from './utils/detailViewModel.js'
import { overviewPeriodLabel, sliceStatsForPeriod } from './utils/overviewStats.js'
import { antdTagColor, humanStatusLabel, statusToneOf } from './utils/statusText.js'
import {
  buildRecentStatusUpdates,
  createEmptyStatusTrackerState,
  reconcileRepoStatusTransitions,
} from './utils/statusTransitions.js'
import { parseWorkflowRequest, workflowDisplayTitle } from './utils/workflowRequest.js'
import {
  completionTargetLabel,
  evaluateWorkflowRetry,
  workflowShortTitle,
  workflowStageLabel,
} from './utils/workflowView.js'
import {
  formatReportedTokens,
  groupByRepo,
  groupWorkItems,
  isTerminalWorkItem,
  parseSubTicketRef,
  recordHasActivePr,
  recordNeedsHuman,
  statusDisplayLabel,
  sumGroupReportedTokens,
  taskDirectoryStatus,
  withOwnerDecisionCards,
} from './utils/workItems.js'

const REPO_URL = 'https://github.com/jionpz/keel.git'
const DECISION_ID = '77777777-7777-4777-8777-777777777777'
const NOW_ISO = new Date().toISOString()

beforeAll(() => {
  Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1440 })
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  })
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = vi.fn()
  }
})

afterEach(() => {
  cleanup()
  resetDecisionSubmissions()
  vi.restoreAllMocks()
  window.location.hash = ''
  window.history.replaceState(null, '', '/')
  document.querySelector('meta[name="keel-console-token"]')?.remove()
  localStorage.clear()
})

function must<T>(value: T | null | undefined, label = 'expected value'): T {
  if (value === null || value === undefined) throw new Error(`Missing ${label}`)
  return value
}

function setTokenMeta(token = 'csrf-token-xyz'): void {
  let meta = document.querySelector('meta[name="keel-console-token"]')
  if (!meta) {
    meta = document.createElement('meta')
    meta.setAttribute('name', 'keel-console-token')
    document.head.appendChild(meta)
  }
  meta.setAttribute('content', token)
}

function makeWorkflowRecord(overrides: Partial<WorkflowRecord> = {}): WorkflowRecord {
  return {
    id: 'wf-1',
    repo_id: 'r1',
    package_digest: 'pkg-1',
    request: 'GitHub issue #180: 控制台交互优化',
    status: 'RUNNING',
    completion_target: 'pr_ready',
    current_graph_version: 1,
    external_issue: 'jionpz/keel#180',
    last_error: null,
    created_at: '2026-12-01T09:00:00Z',
    updated_at: NOW_ISO,
    repo: REPO_URL,
    repo_provider: 'github',
    tickets: [],
    ...overrides,
  }
}

function makeTicketRes(
  overrides: {
    readonly ticket?: Partial<TicketDetailInput['ticket']>
    readonly node?: TicketDetailResponse['node']
    readonly siblings?: TicketDetailResponse['siblings']
    readonly stages?: TicketDetailResponse['stages']
    readonly events?: TicketDetailResponse['events']
    readonly decisions?: TicketDetailResponse['decisions']
    readonly proposals?: TicketDetailResponse['proposals']
    readonly resolutions?: TicketDetailResponse['resolutions']
    readonly actions?: TicketDetailResponse['actions']
    readonly checkTargets?: TicketDetailResponse['checkTargets']
    readonly issueDeliveries?: TicketDetailInput['issueDeliveries']
    readonly writebackEvents?: TicketDetailInput['writebackEvents']
    readonly evidence?: TicketDetailResponse['evidence']
  } = {},
): TicketDetailResponse {
  const raw: TicketDetailInput = {
    projection: 'jstack-managed-v1',
    ticket: {
      id: 't-1',
      repo_id: 'r1',
      package_digest: 'a'.repeat(64),
      ticket_id: 'keel-180',
      ticket_title: '控制台交互优化',
      baseline_commit: '75c5fd2abc',
      worktree_path: '/tmp/wt-keel',
      current_stage: 'execute',
      status: 'RUNNING',
      completion_target: 'pr_ready',
      attempts: 1,
      max_attempts: 10,
      rework_count: 0,
      pending_decision_id: null,
      pending_decision_revision: null,
      last_error: null,
      handoff: null,
      created_at: '2026-12-01T09:00:00Z',
      updated_at: NOW_ISO,
      repo: REPO_URL,
      repo_provider: 'github',
      ...overrides.ticket,
    },
    node:
      overrides.node !== undefined
        ? overrides.node
        : {
            node_key: 'main',
            external_issue: 'jionpz/keel#180',
            acceptance: ['完成交互收敛'],
          },
    siblings: (overrides.siblings ?? []) as TicketDetailInput['siblings'],
    stages: (overrides.stages ?? []) as TicketDetailInput['stages'],
    events: (overrides.events ?? []) as TicketDetailInput['events'],
    decisions: (overrides.decisions ?? []) as TicketDetailInput['decisions'],
    proposals: (overrides.proposals ?? []) as TicketDetailInput['proposals'],
    resolutions: (overrides.resolutions ?? []) as TicketDetailInput['resolutions'],
    actions: (overrides.actions ?? []) as TicketDetailInput['actions'],
    checkTargets: (overrides.checkTargets ?? []) as TicketDetailInput['checkTargets'],
    ...(overrides.issueDeliveries === undefined
      ? {}
      : { issueDeliveries: overrides.issueDeliveries }),
    ...(overrides.writebackEvents === undefined
      ? {}
      : { writebackEvents: overrides.writebackEvents }),
    evidence: overrides.evidence ?? [],
  }
  const vm = projectTicketViewModel(raw) as unknown as WorkspaceDetailModel
  return { ...(raw as unknown as TicketDetailResponse), view_model: vm }
}

function makeWorkflowRes(
  wfOverrides: Partial<WorkflowRecord> = {},
  nodes: WorkflowDetailResponse['nodes'] = [],
  evidence: WorkflowDetailResponse['evidence'] = [],
): WorkflowDetailResponse {
  const wf = makeWorkflowRecord(wfOverrides)
  const raw: WorkflowDetailInput = {
    projection: 'jstack-managed-v1',
    workflow: wf as unknown as ServerWorkflowRecord,
    graph: { version: wf.current_graph_version ?? 1, status: 'COMMITTED' },
    nodes: nodes as unknown as WorkflowDetailInput['nodes'],
    evidence,
  }
  const vm = projectWorkflowFallbackViewModel(raw) as unknown as WorkspaceDetailModel
  return { ...(raw as unknown as WorkflowDetailResponse), view_model: vm }
}

function makeDoctorReport(ready = true): DoctorReportResponse {
  return {
    format: 'keel-doctor/v1',
    observed_at: NOW_ISO,
    scope: 'full',
    selected_harness: 'claude',
    ok: ready,
    blockers: [],
    warnings: [],
    managed_write: { supported: true, backend: 'host', detail: 'ok' },
    harnesses: ['omp', 'pi', 'claude', 'codex'].map((id) => ({
      id,
      binary: id,
      available: ready || id !== 'codex',
      version: '1.0.0',
      tier: 'L2',
      capabilities: ['run', 'edit'],
      credentials: { status: ready ? 'ready' : 'missing', method: 'oauth' },
      config: {
        config_present: true,
        config_path: `~/.${id}`,
        skills_count: 3,
        mcp_count: 1,
        hooks_configured: true,
        extensions_count: 0,
        hints: [],
      },
      verification: 'native-live',
      evidence: 'ok',
      limits: [],
    })),
  }
}

function makeMeta(): ConsoleMeta {
  return {
    statuses: {
      workflow: [
        'ROUTING',
        'READY',
        'RUNNING',
        'WAITING_HUMAN',
        'PAUSED',
        'DONE',
        'FAILED',
        'CANCELLED',
      ],
      workflowTerminal: ['DONE', 'FAILED', 'CANCELLED', 'ARCHIVED'],
      ticket: [
        'READY',
        'RUNNING',
        'WAITING_HUMAN',
        'PAUSED',
        'PR_READY',
        'MERGED',
        'DONE',
        'FAILED',
        'CANCELLED',
      ],
      ticketTerminal: ['DONE', 'MERGED', 'ARCHIVED', 'FAILED', 'CANCELLED'],
      stages: ['execute', 'verify', 'review', 'land'],
    },
  }
}

function mockConsoleApi(handlers: {
  readonly workflows: readonly WorkflowRecord[]
  readonly ownerDecisionCards?: readonly OwnerDecisionCard[]
  readonly workItemsList?: readonly WorkItem[]
  readonly includeWorkItems?: boolean
  readonly repos?: readonly { id: string; repo: string; provider: string; default_branch: string }[]
  readonly ticketDetail?: (id: string) => Promise<TicketDetailResponse> | TicketDetailResponse
  readonly workflowDetail?: (id: string) => Promise<WorkflowDetailResponse> | WorkflowDetailResponse
  readonly queueStatus?: RepoQueueStatusResponse
  readonly doctor?: DoctorReportResponse
  readonly onPost?: (
    url: string,
    body: unknown,
    headers: HeadersInit | undefined,
  ) => Promise<Response> | Response
}) {
  const projectedItems =
    handlers.workItemsList ??
    (projectWorkItems(
      handlers.workflows as unknown as readonly ServerWorkflowRecord[],
    ) as unknown as WorkItem[])
  const repos = handlers.repos ?? [
    { id: 'r1', repo: REPO_URL, provider: 'github', default_branch: 'main' },
  ]
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof Request ? input.url : String(input)
    if (init?.method === 'POST' && handlers.onPost) {
      const parsed = typeof init.body === 'string' ? JSON.parse(init.body) : init.body
      return handlers.onPost(url, parsed, init.headers)
    }
    if (url.endsWith('/api/meta')) return new Response(JSON.stringify(makeMeta()), { status: 200 })
    if (url.includes('/api/doctor')) {
      return new Response(JSON.stringify(handlers.doctor ?? makeDoctorReport()), { status: 200 })
    }
    if (url.includes('/api/stats')) {
      return new Response(
        JSON.stringify({
          days: [
            {
              date: '2026-12-01',
              time_zone: 'UTC',
              work_completed: 1,
              runs: 2,
              runs_ok: 2,
              runs_failed: 0,
              cost_usd: '0.2',
              tasks_done: 1,
              tasks_failed: 0,
              issues_solved: 1,
            },
          ],
          totals: { tasks: 1, tasks_done: 1, runs: 2, cost_usd: '0.2' },
          generated_at: NOW_ISO,
        }),
        { status: 200 },
      )
    }
    if (url.includes('/queue-status')) {
      return new Response(
        JSON.stringify(
          handlers.queueStatus ?? {
            ok: true,
            counts: {
              running: 1,
              waiting_human: 0,
              queued_capacity: 0,
              blocked_dependency: 0,
              filtered_out: 0,
            },
            queued_capacity: [],
            blocked_dependency: [],
            filtered_out: [],
          },
        ),
        { status: 200 },
      )
    }
    if (url.endsWith('/api/workflows')) {
      return new Response(
        JSON.stringify({
          projection: 'jstack-managed-v1',
          workflows: handlers.workflows,
          repos,
          work_items: handlers.includeWorkItems === false ? undefined : projectedItems,
          owner_decision_cards: handlers.ownerDecisionCards,
        }),
        { status: 200 },
      )
    }
    const wfMatch = /\/api\/workflows\/([^?]+)/.exec(url)
    if (wfMatch?.[1] && handlers.workflowDetail) {
      const res = await handlers.workflowDetail(decodeURIComponent(wfMatch[1]))
      return new Response(JSON.stringify(res), { status: 200 })
    }
    const ticketMatch = /\/api\/tickets\/([^?]+)/.exec(url)
    if (ticketMatch?.[1] && handlers.ticketDetail) {
      const res = await handlers.ticketDetail(decodeURIComponent(ticketMatch[1]))
      return new Response(JSON.stringify(res), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  })
}

describe('前端 UI 辅助工具函数', () => {
  it('颜色对应事实，不把自动处理当成人工等待，不把取消当成失败', () => {
    for (const [status, tone] of Object.entries({
      READY: 'neutral',
      PAUSED: 'paused',
      CANCELLED: 'cancelled',
      CHECKING: 'running',
      WAITING_HUMAN: 'waiting',
      PR_CHECKS_FAILED: 'failed',
      DONE: 'done',
      UNKNOWN: 'neutral',
    }))
      expect(statusToneOf(status)).toBe(tone)
    expect(statusToneOf('CANCELLED', { needsHuman: true })).toBe('cancelled')
    expect(statusToneOf('WAITING_HUMAN', { needsHuman: true, decisionStatus: 'PROCESSING' })).toBe(
      'running',
    )
    expect(statusToneOf('PR_READY', { completionTarget: 'pr_ready' })).toBe('done')
    expect(antdTagColor(statusToneOf('CANCELLED'))).toBe('default')
  })

  it('statusText / overviewStats / workflowRequest / parseSubTicketRef 与 timelineByDay 口径一致', () => {
    expect(statusToneOf('PR_READY', { completionTarget: 'merged' })).toBe('running')
    expect(humanStatusLabel('PR_READY', null, { completionTarget: 'merged' })).toBe('待自动合并')
    expect(humanStatusLabel('WAITING_HUMAN', null, { decisionStatus: 'PROCESSING' })).toBe(
      '天问处理中',
    )
    expect(antdTagColor('done')).toBe('success')

    expect(overviewPeriodLabel('7d')).toBe('近 7 天')
    expect(sliceStatsForPeriod([], '7d').days).toHaveLength(0)

    const parsed = parseWorkflowRequest(
      'GitHub issue #99: 标题\n\n第一行正文\n\n来源: https://github.com/jionpz/keel/issues/99',
    )
    expect(parsed.title).toBe('标题')
    expect(parsed.body).toBe('第一行正文')
    expect(parsed.sourceUrl).toBe('https://github.com/jionpz/keel/issues/99')
    expect(workflowDisplayTitle('GitHub issue #99: 标题', '默认')).toBe('标题')
    expect(workflowShortTitle('很长的工作流标题超过了十八个字符长度上限', 10)).toContain('…')
    expect(workflowStageLabel('verify')).toBe('验证')
    expect(completionTargetLabel('merged')).toBe('自动合并')
    expect(
      evaluateWorkflowRetry(makeWorkflowRecord({ status: 'PAUSED', current_graph_version: 0 }), [])
        .canRetry,
    ).toBe(true)

    expect(parseSubTicketRef('2859-2')).toEqual({
      parentRef: '#2859',
      index: 2,
      displayRef: '2859-2',
    })
    expect(parseSubTicketRef('JT-2859-1')).toEqual({
      parentRef: 'JT-2859',
      index: 1,
      displayRef: 'JT-2859-1',
    })
    expect(parseSubTicketRef('keel-173')).toBeNull()
    expect(parseSubTicketRef('T-203')).toBeNull()

    const groups = groupTimelineByDay([
      {
        id: '1',
        timeIso: '2026-12-01T10:00:00Z',
        actorName: '开发代理',
        actorKind: 'dev',
        tagLabel: '阶段',
        summary: 'a',
        isToolEvent: false,
        rawType: 'ManagedTicketStageStarted',
      },
      {
        id: '2',
        timeIso: '2026-12-02T10:00:00Z',
        actorName: '验证代理',
        actorKind: 'verify',
        tagLabel: '阶段',
        summary: 'b',
        isToolEvent: false,
        rawType: 'ManagedTicketStageCompleted',
      },
    ])
    expect(groups).toHaveLength(2)
  })

  it('任务目录区分未上报、部分与真实零，并且旧 PR 不算正在检查', () => {
    expect(formatReportedTokens(1_234_567)).toBe('1.23 M tokens')
    expect(formatReportedTokens(18_420)).toBe('0.02 M tokens')
    expect(formatReportedTokens(7)).toBe('<0.01 M tokens')
    expect(formatReportedTokens(0)).toBe('0.00 M tokens')
    expect(formatReportedTokens(null)).toBe('用量暂未上报')
    expect(formatReportedTokens(18_420, true)).toBe('0.02 M tokens（已上报，总量未齐）')
    const one = {
      id: 'one',
      item_type: 'ticket',
      repo: REPO_URL,
      status: 'MERGED',
      shortRef: '#7',
      title: '任务',
      pr_number: 5,
      updated_at: null,
      raw: {},
      reported_tokens: 18_420,
    } as const
    expect(taskDirectoryStatus(one)).toBe('PR 已合并，待收尾')
    expect(taskDirectoryStatus({ ...one, node_status: 'ARCHIVED' })).toBe('已完成（PR 已合并）')
    expect(recordHasActivePr({ ...one, status: 'DONE' })).toBe(false)
    expect(recordHasActivePr({ ...one, status: 'CHECKING' })).toBe(true)
    expect(sumGroupReportedTokens([one, one, { ...one, id: 'two', reported_tokens: null }])).toBe(
      '0.02 M tokens（已上报，总量未齐）',
    )
  })

  it('任务目录实际渲染：用量原地变化，只有可见跃迁改名次', () => {
    const run = (
      id: string,
      time: string,
      activityAt = time,
      reportedTokens: number | null = null,
      status = 'RUNNING',
    ) => ({
      ...makeWorkflowRecord({ id, external_issue: `#${id}` }),
      tickets: [
        {
          node_key: id,
          ticket_task_id: id,
          ticket_id: id,
          ticket_title: `任务 ${id}`,
          ticket_status: status,
          status_updated_at: time,
          activity_at: activityAt,
          reported_tokens: reportedTokens,
        },
      ],
    })
    const rows = (thirdActivity: string, count: number | null, thirdState = 'RUNNING') => [
      run('101', '2026-12-01T12:00:00Z'),
      run('102', '2026-12-01T11:00:00Z'),
      run(
        '103',
        thirdState === 'RUNNING' ? '2026-12-01T10:00:00Z' : thirdActivity,
        thirdActivity,
        count,
        thirdState,
      ),
    ]
    const view = (workflows: WorkflowRecord[]) => {
      const items = projectWorkItems(
        workflows as unknown as ServerWorkflowRecord[],
      ) as unknown as WorkItem[]
      return (
        <ProjectSidebar
          project={null}
          items={items}
          workflows={workflows}
          activeItemId={null}
          meta={null}
          relations={[]}
          prs={[]}
          onSelectItem={vi.fn()}
          onJumpToTaskId={vi.fn()}
        />
      )
    }
    const { container, rerender } = render(view(rows('2026-12-01T10:00:00Z', null)))
    const order = () =>
      [...container.querySelectorAll('.keel-issue-ref')].map((el) => el.textContent)
    expect(order()).toEqual(['#101', '#102', '#103'])
    for (let i = 0; i < 10; i++) rerender(view(rows(`2026-12-01T13:0${i}:00Z`, 18_420)))
    expect(order()).toEqual(['#101', '#102', '#103'])
    expect(screen.getByText('0.02 M tokens')).toBeTruthy()
    rerender(view(rows('2026-12-01T14:00:00Z', 18_420, 'CHECKING')))
    expect(order()).toEqual(['#103', '#101', '#102'])
    expect(screen.getAllByText('CI 检查中').length).toBeGreaterThan(0)
  })

  it('statusTransitions 仅捕获真实跃迁且不在无变化时噪声刷屏', () => {
    const wf = makeWorkflowRecord({
      tickets: [
        {
          id: 'n1',
          node_key: 'n1',
          ticket_task_id: 't1',
          ticket_id: 'keel-1',
          ticket_title: '优化任务',
          ticket_status: 'RUNNING',
          status_updated_at: NOW_ISO,
          updated_at: NOW_ISO,
        },
      ],
    })
    const items = projectWorkItems([wf as unknown as ServerWorkflowRecord]) as unknown as WorkItem[]
    const r1 = reconcileRepoStatusTransitions(
      createEmptyStatusTrackerState(),
      REPO_URL,
      items,
      null,
    )
    const same = reconcileRepoStatusTransitions(r1.state, REPO_URL, items, null)
    expect(same.changed).toBe(false)

    const first = must(items[0])
    const itemsDone = [{ ...first, status: 'MERGED' }]
    const r2 = reconcileRepoStatusTransitions(r1.state, REPO_URL, itemsDone, null)
    expect(r2.changed).toBe(true)
    const updates = buildRecentStatusUpdates(itemsDone, r2.state.events[REPO_URL] ?? [], null)
    expect(updates[0]?.toLabel).toBe('已合并')
  })
})

describe('SPA 登录页（<LoginView /> 与 /login 路由）', () => {
  it('/login 路由只渲染登录表单，不发起受保护工作流请求', () => {
    setTokenMeta('login-csrf')
    window.history.replaceState(null, '', '/login')
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    window.location.hash = '#mode=workspace'
    render(<App />)
    expect(document.querySelector('#login-form')).not.toBeNull()
    expect(screen.getByText('进入控制台')).toBeTruthy()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('提交登录携带 X-Keel-Console，正确处理 401/429 错误并支持主题切换与登录成功回调', async () => {
    setTokenMeta('tok-login-1')
    const onToggle = vi.fn()
    const onSuccess = vi.fn()
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: '口令不正确' }), { status: 401 }))
      .mockResolvedValueOnce(new Response('{}', { status: 429, headers: { 'retry-after': '45' } }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, csrf_token: 'rotated-csrf-2' }), { status: 200 }),
      )

    render(<LoginView isDark={false} onToggleTheme={onToggle} onLoginSuccess={onSuccess} />)
    fireEvent.click(screen.getByRole('button', { name: '切换为深色外观' }))
    expect(onToggle).toHaveBeenCalledTimes(1)

    fireEvent.change(must(document.querySelector('#password')), { target: { value: 'bad-pass' } })
    fireEvent.submit(must(document.querySelector('#login-form')))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('口令不正确'))

    fireEvent.submit(must(document.querySelector('#login-form')))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('45 秒后再试'))

    fireEvent.click(must(document.querySelector('#remember')))
    fireEvent.change(must(document.querySelector('#password')), { target: { value: 'good-pass' } })
    fireEvent.submit(must(document.querySelector('#login-form')))
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1))
    expect(document.querySelector('meta[name="keel-console-token"]')?.getAttribute('content')).toBe(
      'rotated-csrf-2',
    )

    const call2 = must(fetchSpy.mock.calls[2])
    const lastHeaders = call2[1]?.headers as Record<string, string> | undefined
    expect(lastHeaders?.['x-keel-console']).toBe('tok-login-1')
    expect(JSON.parse(String(call2[1]?.body))).toEqual({ password: 'good-pass', remember: true })
  })
})

describe('三栏工作台、父子树与关键用户交互', () => {
  it.each([true, false])(
    '拍板中心只报控制面判定，不从上次查看或时间戳推断异常（服务端提供工作项：%s）',
    async (includeWorkItems) => {
      setTokenMeta()
      const now = Date.now()
      const hour = 3_600_000
      localStorage.setItem('keel-console-last-viewed-ms', String(now - 2 * hour))
      mockConsoleApi({
        includeWorkItems,
        workflows: [
          makeWorkflowRecord({
            tickets: [
              {
                ticket_id: 'stalled',
                control_has_lease: true,
                control_lease_until: new Date(now + hour).toISOString(),
                ticket_status: 'RUNNING',
                last_progress_at: new Date(now - 3 * hour).toISOString(),
              },
              {
                ticket_id: 'progressed',
                control_has_lease: true,
                control_lease_until: new Date(now + hour).toISOString(),
                ticket_status: 'RUNNING',
                last_progress_at: new Date(now - 6 * 60_000).toISOString(),
              },
            ],
          }),
        ],
      })
      window.location.hash = '#mode=triage'
      render(<App />)
      if (includeWorkItems) await screen.findByTestId('triage-row-stalled')
      else {
        await screen.findByTestId('triage-inbox-view')
        expect(screen.queryByTestId('triage-row-stalled')).toBeNull()
      }
      expect(screen.queryByTestId('triage-row-progressed')).toBeNull()
    },
  )

  it('拍板中心按服务端原因卡计数，展开每项只处理选中 PR，普通待人与异常仍可操作', async () => {
    setTokenMeta()
    const path = '.github/workflows/ci.yml'
    const reason = `命中受保护路径（${path}）`
    const members = [41, 42].map((pr) => ({
      task_id: `task-${pr}`,
      ticket_id: `ticket-${pr}`,
      ticket_title: `修改 CI ${pr}`,
      request_id: `request-${pr}`,
      request_revision: 1,
      task_status: 'WAITING_HUMAN',
      decision_key: `merge-redline.${String(pr).repeat(32)}`,
      created_at: NOW_ISO,
      question: `PR #${pr} 触发自动合并红线：${reason}`,
      pr_number: pr,
      pr_url: `https://example.test/pull/${pr}`,
      head_sha: (pr === 41 ? 'a' : 'b').repeat(40),
    }))
    const card: OwnerDecisionCard = {
      dedup_key: 'r1:group',
      repo_id: 'r1',
      action_category: 'merge_pr.redline',
      root_cause: {
        reasons: [reason],
        matched_files: [path],
        matched_rules: ['protected_paths:.github/workflows/**'],
      },
      fact: reason,
      affected_tasks: members,
      created_at: NOW_ISO,
    }
    const first = must(members[0])
    const second = must(members[1])
    const wf = makeWorkflowRecord({
      tickets: [
        {
          ticket_task_id: first.task_id,
          ticket_id: first.ticket_id,
          ticket_title: first.ticket_title,
          ticket_status: 'WAITING_HUMAN',
          decision_status: 'WAITING_HUMAN',
          decision_category: card.action_category,
          pending_decision_id: first.request_id,
          pending_decision_revision: 1,
          pr_number: first.pr_number,
          pr_url: first.pr_url,
        },
        {
          ticket_task_id: 'ordinary',
          ticket_id: 'ordinary',
          ticket_status: 'WAITING_HUMAN',
          decision_question: '请选择发布说明语言',
        },
        { ticket_task_id: 'failed', ticket_id: 'failed', ticket_status: 'PR_CHECKS_FAILED' },
      ],
    })
    const posts = vi.fn(() => new Response('{"ok":true}'))
    mockConsoleApi({
      workflows: [wf],
      ownerDecisionCards: [card],
      onPost: posts,
      ticketDetail: (id) => {
        const m = must(members.find((member) => member.task_id === id))
        return makeTicketRes({
          ticket: {
            id,
            ticket_title: m.ticket_title,
            status: m.task_status,
            pending_decision_id: m.request_id,
            pending_decision_revision: m.request_revision,
            handoff: {
              redline_downgrade: {
                triggered: true,
                reasons: [reason],
                matched_files: [path],
                decision_request_id: m.request_id,
                head_sha: m.head_sha,
                pr_number: m.pr_number,
              },
            },
          },
          decisions: [
            {
              id: m.request_id,
              revision: 1,
              decision_key: m.decision_key,
              kind: 'approval',
              question: m.question,
              options: [],
              action_category: card.action_category,
              status: 'WAITING_HUMAN',
              created_at: NOW_ISO,
              updated_at: NOW_ISO,
            },
          ],
        })
      },
    })
    window.location.hash = '#mode=triage'
    render(<App />)
    const group = await screen.findByTestId('triage-decision-group')
    expect(group.textContent).toContain(reason)
    expect(group.textContent).not.toContain('protected_paths:.github/workflows/**')
    expect(screen.getByTestId('triage-lane-all').textContent).toContain('3')
    expect(screen.getByTestId('triage-lane-redline').textContent).toContain('1')
    expect(screen.getByRole('button', { name: /立即处理/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /重新检查 CI/ })).toBeTruthy()
    fireEvent.click(within(group).getByRole('button', { name: '展开待决请求' }))
    expect(screen.getAllByRole('button', { name: /审阅红线并拍板/ })).toHaveLength(2)
    const row = screen.getByTestId(`triage-row-${second.ticket_id}`)
    expect(within(row).getByRole('link', { name: '查看 PR' }).getAttribute('href')).toBe(
      second.pr_url,
    )
    fireEvent.click(within(row).getByRole('button', { name: /审阅红线并拍板/ }))
    fireEvent.click(await screen.findByRole('button', { name: /批准合并当前 PR/ }))
    fireEvent.click(screen.getByRole('button', { name: /^(?:send )?批准合并$/i }))
    await waitFor(() => expect(posts).toHaveBeenCalledTimes(1))
    expect(posts).toHaveBeenCalledWith(
      `/api/tickets/${second.task_id}/pr-decision`,
      { decision: 'approve', head_sha: second.head_sha },
      expect.anything(),
    )
  })

  it('父子结构树收拢 2859-1/-2/-3 并展示完成度，支持「待处理」筛选与队列显示', async () => {
    const wf = makeWorkflowRecord({
      id: 'wf-2859',
      external_issue: 'jionpz/keel#2859',
      request: 'GitHub issue #2859: 拆解架构任务',
      tickets: [
        {
          id: 'n1',
          node_key: 's1',
          ticket_task_id: 't-1',
          ticket_id: '2859-1',
          ticket_title: '子票一',
          ticket_status: 'DONE',
          updated_at: NOW_ISO,
        },
        {
          id: 'n2',
          node_key: 's2',
          ticket_task_id: 't-2',
          ticket_id: '2859-2',
          ticket_title: '子票二待决',
          ticket_status: 'WAITING_HUMAN',
          decision_status: 'WAITING_HUMAN',
          updated_at: NOW_ISO,
        },
        {
          id: 'n3',
          node_key: 's3',
          ticket_task_id: 't-3',
          ticket_id: '2859-3',
          ticket_title: '子票三',
          ticket_status: 'READY',
          updated_at: NOW_ISO,
        },
      ],
    })
    const wf2 = makeWorkflowRecord({
      id: 'wf-other',
      external_issue: 'jionpz/keel#2900',
      request: '另一个任务',
      tickets: [
        {
          id: 'n4',
          node_key: 'other',
          ticket_task_id: 't-other',
          ticket_id: 'keel-2900',
          ticket_title: '无关进行中任务',
          ticket_status: 'RUNNING',
          updated_at: NOW_ISO,
        },
      ],
    })
    const items = projectWorkItems([
      wf as unknown as ServerWorkflowRecord,
      wf2 as unknown as ServerWorkflowRecord,
    ]) as unknown as WorkItem[]
    const projects = groupByRepo(
      items,
      [{ id: 'r1', repo: REPO_URL, provider: 'github', default_branch: 'main' }],
      [wf, wf2],
      null,
    )
    const onSelect = vi.fn()
    const queueStatus: RepoQueueStatusResponse = {
      ok: true,
      counts: {
        running: 1,
        waiting_human: 1,
        queued_capacity: 1,
        blocked_dependency: 0,
        filtered_out: 1,
      },
      queued_capacity: [
        {
          issue_number: 500,
          issue_title: '排队等待',
          status: 'queued_capacity',
          reason: '并发已满',
          blocker_numbers: [],
          active_count: 2,
          concurrency_limit: 2,
          comment_id: null,
          first_seen_at: NOW_ISO,
          updated_at: NOW_ISO,
        },
      ],
      blocked_dependency: [],
      filtered_out: [
        {
          issue_number: 501,
          issue_title: '非工作标签',
          status: 'filtered_out',
          reason: '标签不匹配',
          blocker_numbers: [],
          active_count: null,
          concurrency_limit: null,
          comment_id: null,
          first_seen_at: NOW_ISO,
          updated_at: NOW_ISO,
        },
      ],
    }

    expect(groupWorkItems(items, [wf])[0]?.completedSubCount).toBe(1)
    const prevItems = items.map((it) =>
      it.id === 't-2' ? { ...it, status: 'RUNNING', decision_status: null } : it,
    )
    const prevRec = reconcileRepoStatusTransitions(
      createEmptyStatusTrackerState(),
      REPO_URL,
      prevItems,
      null,
    )
    const nextRec = reconcileRepoStatusTransitions(prevRec.state, REPO_URL, items, null)
    const recentUpdates = buildRecentStatusUpdates(
      items,
      nextRec.state.events[REPO_URL] ?? [],
      null,
    )

    render(
      <ProjectSidebar
        project={must(projects[0])}
        items={items}
        workflows={[wf, wf2]}
        recentUpdates={recentUpdates}
        activeItemId="t-2"
        meta={null}
        relations={[]}
        prs={[]}
        queueStatus={queueStatus}
        onSelectItem={onSelect}
        onJumpToTaskId={vi.fn()}
      />,
    )
    expect(screen.getByText('1/3')).toBeTruthy()
    expect(screen.getByText(/#500/)).toBeTruthy()
    const intakeToggle = screen.getByRole('button', { name: /待接单队列/ })
    expect(intakeToggle.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(intakeToggle)
    expect(intakeToggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(intakeToggle)
    expect(intakeToggle.getAttribute('aria-expanded')).toBe('true')

    fireEvent.click(
      within(screen.getByRole('group', { name: '筛选工作项' })).getByRole('button', {
        name: /待你处理/,
      }),
    )
    fireEvent.click(must(screen.getAllByText('子票二待决')[0]))
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 't-2' }))
  })

  it('工作台分栏拖拽更新 CSS 变量与 ARIA，深链 #item=t-1 在 503 时不丢失并在切到慢任务时清理旧动作', async () => {
    setTokenMeta('tok-ws')
    const wf = makeWorkflowRecord({
      tickets: [
        {
          id: 'n1',
          node_key: 'a',
          ticket_task_id: 't-a',
          ticket_id: 'keel-a',
          ticket_title: '任务 Alpha',
          ticket_status: 'RUNNING',
          updated_at: NOW_ISO,
        },
        {
          id: 'n2',
          node_key: 'b',
          ticket_task_id: 't-b',
          ticket_id: 'keel-b',
          ticket_title: '任务 Beta',
          ticket_status: 'DONE',
          updated_at: NOW_ISO,
        },
      ],
    })
    let resolveBeta!: (res: TicketDetailResponse) => void
    const fetchSpy = mockConsoleApi({
      workflows: [wf],
      ticketDetail: (id) =>
        id === 't-a'
          ? makeTicketRes({ ticket: { id: 't-a', ticket_title: '任务 Alpha' } })
          : new Promise<TicketDetailResponse>((r) => {
              resolveBeta = r
            }),
    })

    window.location.hash = '#mode=workspace'
    render(<App />)
    await waitFor(() => expect(screen.getByRole('heading', { name: /任务 Alpha/ })).toBeTruthy())

    const leftSplit = screen.getByRole('separator', { name: /左侧项目栏宽度/ })
    fireEvent.keyDown(leftSplit, { key: 'ArrowRight', shiftKey: true })
    expect(Number(leftSplit.getAttribute('aria-valuenow'))).toBeGreaterThan(264)

    fireEvent.click(must(screen.getAllByText('任务 Beta')[0]))
    // 慢任务返回前沿用旧详情（不闪烁），但旧动作必须处于 inert 区域，鼠标与键盘都无法触发
    for (const btn of screen.queryAllByRole('button', { name: /取消/ })) {
      expect(btn.closest('[inert]')).not.toBeNull()
    }
    resolveBeta(makeTicketRes({ ticket: { id: 't-b', ticket_title: '任务 Beta', status: 'DONE' } }))
    await waitFor(() => expect(screen.getByRole('heading', { name: /任务 Beta/ })).toBeTruthy())
    expect(screen.queryByRole('button', { name: /取消/ })).toBeNull()
    expect(document.querySelector('.keel-col-right[inert], .keel-col-center[inert]')).toBeNull()
    expect(fetchSpy).toHaveBeenCalled()
  })

  function setupTwoWaitingItems(
    onPost: (url: string) => Promise<Response> | Response,
    revisionOf: (id: string) => number = () => 1,
    // 传入时列表改由 workflows 客户端投影，用例可原地修改 wf 模拟服务端状态变化
    onWorkflow?: (wf: WorkflowRecord) => void,
  ) {
    setTokenMeta('tok-p2')
    const ids = ['t-a', 't-b'] as const
    const titleOf = (id: string): string =>
      id === 't-a' ? '任务 Alpha' : id === 't-b' ? '任务 Beta' : '任务 Gamma'
    const reqId = (id: string) =>
      id === 't-a' ? DECISION_ID : '88888888-8888-4888-8888-888888888888'
    // C 是普通进行中项：手动切项目标与自动跳转目标（B）不同，过期导航才能被识别
    const wf = makeWorkflowRecord({
      status: 'WAITING_HUMAN',
      tickets: [
        ...ids.map((id, i) => ({
          id: `n${i + 1}`,
          node_key: id,
          ticket_task_id: id,
          ticket_id: `keel-${id}`,
          ticket_title: titleOf(id),
          ticket_status: 'WAITING_HUMAN',
          decision_status: 'WAITING_HUMAN',
          decision_question: `${titleOf(id)} 选哪个方案？`,
          pending_decision_id: reqId(id),
          pending_decision_revision: 1,
          updated_at: NOW_ISO,
        })),
        {
          id: 'n3',
          node_key: 't-c',
          ticket_task_id: 't-c',
          ticket_id: 'keel-t-c',
          ticket_title: titleOf('t-c'),
          ticket_status: 'RUNNING',
          updated_at: NOW_ISO,
        },
      ],
    })
    const detailCalls: Record<string, number> = { 't-a': 0, 't-b': 0, 't-c': 0 }
    onWorkflow?.(wf)
    mockConsoleApi({
      workflows: [wf],
      ...(onWorkflow ? { includeWorkItems: false } : {}),
      onPost: (url) => onPost(url),
      ticketDetail: (id) => {
        detailCalls[id] = (detailCalls[id] ?? 0) + 1
        if (id === 't-c') {
          return makeTicketRes({
            ticket: { id, ticket_title: titleOf(id), status: 'RUNNING' },
          })
        }
        return makeTicketRes({
          ticket: {
            id,
            ticket_title: titleOf(id),
            status: 'WAITING_HUMAN',
            pending_decision_id: reqId(id),
            pending_decision_revision: revisionOf(id),
          },
          decisions: [
            {
              id: reqId(id),
              revision: revisionOf(id),
              decision_key: `dk-${id}`,
              kind: 'choice',
              status: 'WAITING_HUMAN',
              question: `${titleOf(id)} 选哪个方案？`,
              options: [{ id: 'opt-1', label: '方案一' }],
              created_at: NOW_ISO,
              updated_at: NOW_ISO,
            },
          ] as unknown as TicketDetailResponse['decisions'],
        })
      },
    })
    return detailCalls
  }

  it('P2：A 提交 POST 在途时切到 C，返回后不重拉 A 详情、不抢导航到 B、加载条不残留', async () => {
    let resolvePost!: (res: Response) => void
    const detailCalls = setupTwoWaitingItems(
      () =>
        new Promise<Response>((r) => {
          resolvePost = r
        }),
    )
    window.location.hash = '#mode=workspace&item=t-a'
    render(<App />)
    await waitFor(() => expect(screen.getByRole('heading', { name: /任务 Alpha/ })).toBeTruthy())
    fireEvent.click(await screen.findByRole('button', { name: /方案一/ }))
    fireEvent.click(await screen.findByRole('button', { name: /提交决定/ }))
    await waitFor(() => expect(resolvePost).toBeTypeOf('function'))

    // 基线必须在切到 C 之前记录，才能发现切项过程中多余的 A 详情重拉
    const aCallsBefore = detailCalls['t-a']
    fireEvent.click(must(screen.getAllByText('任务 Gamma')[0]))
    await waitFor(() => expect(screen.getByRole('heading', { name: /任务 Gamma/ })).toBeTruthy())

    resolvePost(new Response('{"ok":true}', { status: 200 }))
    await new Promise((r) => setTimeout(r, 800))

    expect(detailCalls['t-a']).toBe(aCallsBefore)
    expect(detailCalls['t-b']).toBe(0)
    expect(screen.getByRole('heading', { name: /任务 Gamma/ })).toBeTruthy()
    expect(document.querySelector('.keel-top-progress')).toBeNull()
  })

  it('P2：无干预时 A 拍板后自动跳到 B', async () => {
    setupTwoWaitingItems(() => new Response('{"ok":true}', { status: 200 }))
    window.location.hash = '#mode=workspace&item=t-a'
    render(<App />)
    await waitFor(() => expect(screen.getByRole('heading', { name: /任务 Alpha/ })).toBeTruthy())
    fireEvent.click(await screen.findByRole('button', { name: /方案一/ }))
    fireEvent.click(await screen.findByRole('button', { name: /提交决定/ }))
    await waitFor(() => expect(screen.getByRole('heading', { name: /任务 Beta/ })).toBeTruthy(), {
      timeout: 2000,
    })
  })

  it('P2：A 已拍板后在跳转延迟内切到 C，到点不跳到 B 也不重拉 A 详情', async () => {
    const detailCalls = setupTwoWaitingItems(() => new Response('{"ok":true}', { status: 200 }))
    window.location.hash = '#mode=workspace&item=t-a'
    render(<App />)
    await waitFor(() => expect(screen.getByRole('heading', { name: /任务 Alpha/ })).toBeTruthy())
    fireEvent.click(await screen.findByRole('button', { name: /方案一/ }))
    fireEvent.click(await screen.findByRole('button', { name: /提交决定/ }))
    await waitFor(() => expect(document.querySelector('[data-decided="true"]')).not.toBeNull())

    // 基线必须在切到 C 之前记录，才能发现切项过程中多余的 A 详情重拉
    const aCallsBefore = detailCalls['t-a']
    fireEvent.click(must(screen.getAllByText('任务 Gamma')[0]))
    await waitFor(() => expect(screen.getByRole('heading', { name: /任务 Gamma/ })).toBeTruthy())

    await new Promise((r) => setTimeout(r, 800))

    expect(detailCalls['t-a']).toBe(aCallsBefore)
    expect(detailCalls['t-b']).toBe(0)
    expect(screen.getByRole('heading', { name: /任务 Gamma/ })).toBeTruthy()
    expect(document.querySelector('.keel-top-progress')).toBeNull()
  })

  it('第 7 条：A 的 POST 在途时轮询发现 gate 变成 revision 2、右栏重挂，POST 返回后仍自动跳到 B', async () => {
    let resolvePost!: (res: Response) => void
    let aRevision = 1
    setupTwoWaitingItems(
      () =>
        new Promise<Response>((r) => {
          resolvePost = r
        }),
      (id) => (id === 't-a' ? aRevision : 1),
    )
    window.location.hash = '#mode=workspace&item=t-a'
    render(<App />)
    await waitFor(() => expect(screen.getByRole('heading', { name: /任务 Alpha/ })).toBeTruthy())
    fireEvent.click(await screen.findByRole('button', { name: /方案一/ }))
    fireEvent.click(await screen.findByRole('button', { name: /提交决定/ }))
    await waitFor(() => expect(resolvePost).toBeTypeOf('function'))

    // 在途期间服务端把 A 的 gate 升到 revision 2，等一个 5 秒轮询周期让右栏重挂
    aRevision = 2
    await new Promise((r) => setTimeout(r, 5600))
    expect(screen.getByRole('heading', { name: /任务 Alpha/ })).toBeTruthy()

    resolvePost(new Response('{"ok":true}', { status: 200 }))
    await waitFor(() => expect(screen.getByRole('heading', { name: /任务 Beta/ })).toBeTruthy(), {
      timeout: 2000,
    })
  }, 12000)

  it('第 5 条：A 拍板后列表确认 A 已处理并自动跳到 B，A 的提交登记随即回收', async () => {
    let wfRef!: WorkflowRecord
    setupTwoWaitingItems(
      () => {
        // 服务端在 POST 成功时关闭 A 的 gate，随后的列表刷新会投影出 A 已处理
        const t = (wfRef.tickets as unknown as Record<string, unknown>[])[0]!
        t.ticket_status = 'DONE'
        t.decision_status = undefined
        t.decision_question = undefined
        t.pending_decision_id = undefined
        t.pending_decision_revision = undefined
        return new Response('{"ok":true}', { status: 200 })
      },
      () => 1,
      (wf) => {
        wfRef = wf
      },
    )
    window.location.hash = '#mode=workspace&item=t-a'
    render(<App />)
    await waitFor(() => expect(screen.getByRole('heading', { name: /任务 Alpha/ })).toBeTruthy())
    fireEvent.click(await screen.findByRole('button', { name: /方案一/ }))
    fireEvent.click(await screen.findByRole('button', { name: /提交决定/ }))
    await waitFor(() => expect(screen.getByRole('heading', { name: /任务 Beta/ })).toBeTruthy(), {
      timeout: 2000,
    })
    // 不等 5 秒轮询：跳转本身就应触发回收
    await waitFor(() => expect(decisionSubmissionCount()).toBe(0), { timeout: 1000 })
  })

  it('第 3 条：A 的 POST 在途时右栏因 revision 2 重挂，在新右栏取消自动跳转，POST 返回后停在 A', async () => {
    let resolvePost!: (res: Response) => void
    let aRevision = 1
    const detailCalls = setupTwoWaitingItems(
      () =>
        new Promise<Response>((r) => {
          resolvePost = r
        }),
      (id) => (id === 't-a' ? aRevision : 1),
    )
    window.location.hash = '#mode=workspace&item=t-a'
    render(<App />)
    await waitFor(() => expect(screen.getByRole('heading', { name: /任务 Alpha/ })).toBeTruthy())
    fireEvent.click(await screen.findByRole('button', { name: /方案一/ }))
    fireEvent.click(await screen.findByRole('button', { name: /提交决定/ }))
    await waitFor(() => expect(resolvePost).toBeTypeOf('function'))

    // 在途期间 gate 升到 revision 2，等一个 5 秒轮询让右栏重挂
    aRevision = 2
    await new Promise((r) => setTimeout(r, 5600))
    // 在新右栏上取消勾选：定时器尚未排定，跳转意图也必须失效
    const box = screen.getByRole('checkbox', {
      name: /拍板后自动跳至下一待处理项/,
    }) as HTMLInputElement
    expect(box.checked).toBe(true)
    fireEvent.click(box)
    expect(box.checked).toBe(false)

    resolvePost(new Response('{"ok":true}', { status: 200 }))
    await new Promise((r) => setTimeout(r, 900))
    expect(screen.getByRole('heading', { name: /任务 Alpha/ })).toBeTruthy()
    expect(detailCalls['t-b']).toBe(0)
  }, 12000)

  it('第 6 条：A 的 POST 在途时轮询发现 B 已处理，提交后的列表刷新返回新待办 C，页面跳到 C', async () => {
    let resolvePost!: (res: Response) => void
    let wfRef!: WorkflowRecord
    setupTwoWaitingItems(
      () =>
        new Promise<Response>((r) => {
          resolvePost = r
        }),
      () => 1,
      (wf) => {
        wfRef = wf
      },
    )
    const tickets = () => wfRef.tickets as unknown as Record<string, unknown>[]
    window.location.hash = '#mode=workspace&item=t-a'
    render(<App />)
    await waitFor(() => expect(screen.getByRole('heading', { name: /任务 Alpha/ })).toBeTruthy())
    fireEvent.click(await screen.findByRole('button', { name: /方案一/ }))
    fireEvent.click(await screen.findByRole('button', { name: /提交决定/ }))
    await waitFor(() => expect(resolvePost).toBeTypeOf('function'))

    // 在途期间 B 被处理：轮询后剩余待办降为 0
    const b = tickets()[1]!
    b.ticket_status = 'DONE'
    b.decision_status = undefined
    b.decision_question = undefined
    b.pending_decision_id = undefined
    b.pending_decision_revision = undefined
    await new Promise((r) => setTimeout(r, 5600))
    // 剩余数为 0 时右栏不渲染勾选行：以该行消失作为「B 已不在待办」的信号
    await waitFor(() => expect(screen.queryByText(/拍板后自动跳至下一待处理项/)).toBeNull())

    // 返回前出现新待办 C，只能由提交触发的那次列表刷新带回
    const c = tickets()[2]!
    c.ticket_status = 'WAITING_HUMAN'
    c.decision_status = 'WAITING_HUMAN'
    c.decision_question = '任务 Gamma 选哪个方案？'
    c.pending_decision_id = '99999999-9999-4999-8999-999999999999'
    c.pending_decision_revision = 1

    resolvePost(new Response('{"ok":true}', { status: 200 }))
    await waitFor(() => expect(screen.getByRole('heading', { name: /任务 Gamma/ })).toBeTruthy(), {
      timeout: 2000,
    })
  }, 12000)

  it('CenterTimeline 5 步步进条手动收起不被轮询打断，目标 3 行折叠与 Markdown 安全渲染', () => {
    const longGoal = '第1行目标描述\n第2行目标描述\n第3行目标描述\n第4行补充细节\n第5行验收条件'
    const res = makeTicketRes({
      events: [
        {
          task_id: 't-1',
          seq: 1,
          type: 'ManagedTicketStageCompleted',
          payload: { stage: 'execute', attempt: 1 },
          occurred_at: NOW_ISO,
        },
      ],
      stages: [
        {
          id: 's1',
          task_id: 't-1',
          stage: 'execute',
          attempt: 1,
          status: 'SUCCEEDED',
          baseline_commit: 'a1',
          input_commit: 'a1',
          output_commit: 'b2',
          result: { claim: '已实现核心逻辑' },
          evidence: null,
          usage: { cost_usd: 0.1 },
          error: null,
          started_at: NOW_ISO,
          ended_at: NOW_ISO,
        },
      ],
    })
    const model: WorkspaceDetailModel = {
      ...must(res.view_model),
      objectiveMarkdown: longGoal,
    }
    const { rerender } = render(<CenterTimeline itemId="t-1" model={model} />)
    expect(document.querySelector('.keel-objective-body.clamped')).not.toBeNull()
    fireEvent.click(screen.getByText('展开看全部'))
    expect(document.querySelector('.keel-objective-body.clamped')).toBeNull()

    fireEvent.click(screen.getByText('排查日志'))
    const devStep = must(document.querySelectorAll('.keel-step-btn')[0])
    expect(document.querySelector('.keel-stage-head')?.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(devStep)
    expect(document.querySelector('.keel-stage-head')?.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(devStep)
    expect(document.querySelector('.keel-stage-head')?.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(devStep)
    expect(document.querySelector('.keel-stage-head')?.getAttribute('aria-expanded')).toBe('false')

    rerender(<CenterTimeline itemId="t-1" model={{ ...model, statusLabel: '刷新态' }} />)
    expect(document.querySelector('.keel-stage-head')?.getAttribute('aria-expanded')).toBe('false')

    render(
      <MarkdownContent
        content={
          '<script>alert(1)</script>\n\n[危险](javascript:alert(1))\n\n![svg](data:image/svg+xml;base64,PHN2Zy8+)\n\n![ok](data:image/png;base64,AA==)'
        }
      />,
    )
    expect(document.querySelector('script')).toBeNull()
    expect(document.querySelector('a[href^="javascript:"]')).toBeNull()
    expect(document.querySelector('img[src*="svg+xml"]')).toBeNull()
    expect(document.querySelector('img[src^="data:image/png"]')).not.toBeNull()
  })

  it('恢复建议用人话展示，模型引用的编号不被当成答复编号、推荐或执行授权', async () => {
    setTokenMeta('tok-owner-copy')
    const post = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }))
    const model = must(
      makeTicketRes({
        ticket: {
          status: 'WAITING_HUMAN',
          pending_decision_id: DECISION_ID,
          pending_decision_revision: 3,
        },
        decisions: [
          {
            id: DECISION_ID,
            revision: 3,
            decision_key: 'recovery.preference',
            kind: 'preference',
            action_category: 'owner_decision',
            status: 'WAITING_HUMAN',
            question: '希望下一步怎么处理？',
            options: [
              {
                id: 'option-1',
                text: 'reverify (option-2): 检查现有提交',
                control_effect: 'business_choice',
              },
              {
                id: 'option-2',
                text: 'targeted_investigate（option-8）：只排查验证为何停住',
                control_effect: 'business_choice',
              },
              {
                id: 'unknown',
                text: 'future_recovery (option-3): 保留现场',
                control_effect: 'business_choice',
              },
              { id: 'stop', text: '取消并停止当前任务', control_effect: 'stop_and_wait' },
            ],
            created_at: NOW_ISO,
            updated_at: NOW_ISO,
          },
        ],
      }).view_model,
    )
    const gate = must(model.inspector.gate)
    expect(gate.suggestedOptionId).toBeNull()
    expect(gate.options.map((o) => [o.id, o.controlEffect])).toEqual([
      ['option-1', 'business_choice'],
      ['option-2', 'business_choice'],
      ['unknown', 'business_choice'],
      ['stop', 'stop_and_wait'],
    ])
    render(
      <TeamChatBox
        itemId="ticket-owner-copy"
        itemTitle="验证停住"
        messages={model.chatMessages}
        gate={gate}
        onActionSuccess={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /在群聊中回复/ }))
    const send = screen.getByRole('button', { name: /发送回复/ }) as HTMLButtonElement
    expect(send.disabled).toBe(true)
    expect(screen.queryByRole('button', { name: /reverify|option-8/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '重新检查已有改动' }))
    expect(screen.getByRole('note').textContent).toContain('不必先重写代码')
    fireEvent.click(screen.getByRole('button', { name: '其他处理建议：保留现场' }))
    expect(screen.getByRole('note').textContent).toContain('没有足够信息')
    fireEvent.click(screen.getByRole('button', { name: '先查为什么卡住' }))
    expect(screen.getByRole('note').textContent).toContain('不等于操作已启动')
    expect(screen.getByRole('note').textContent).toContain('只排查验证为何停住')
    expect(post).not.toHaveBeenCalled()
    fireEvent.click(send)
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1))
    const [url, args] = must(post.mock.calls[0])
    expect(url).toBe('/api/tickets/ticket-owner-copy/decision')
    expect(JSON.parse(String(args?.body))).toMatchObject({
      request_id: DECISION_ID,
      revision: 3,
      option_id: 'option-2',
    })
  })

  it('TeamChatBox 就地回复提交决策，RightInspector 展示天问建议、#327 指引、PR 显式裁决与危险操作二次确认', async () => {
    setTokenMeta('tok-act')
    const headSha = 'e'.repeat(40)
    const onSuccess = vi.fn()
    const postSpy = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }))
    vi.spyOn(globalThis, 'fetch').mockImplementation(postSpy)

    const chatModel = must(
      makeTicketRes({
        ticket: {
          status: 'WAITING_HUMAN',
          pending_decision_id: DECISION_ID,
          pending_decision_revision: 1,
        },
        node: { node_key: 'n1', workflow_scope_paths: ['web/'] },
        decisions: [
          {
            id: DECISION_ID,
            revision: 1,
            decision_key: 'dk-scope',
            kind: 'scope_expansion',
            action_category: 'scope_expansion',
            status: 'WAITING_HUMAN',
            question: '是否扩大范围？',
            impact: { affected_resources: ['src/cli/console.ts'] },
            options: [
              {
                id: 'expand_ticket_scope',
                label: '批准扩展当前节点 scope_paths 至 src/cli/console.ts',
              },
              { id: 'rework_in_scope', label: '在原范围内返工' },
            ],
            created_at: NOW_ISO,
            updated_at: NOW_ISO,
          },
        ],
        proposals: [
          {
            id: 'p1',
            request_id: DECISION_ID,
            request_revision: 1,
            payload: {
              recommended_option_id: 'rework_in_scope',
              operator_summary: '简明建议：范围受限回退返工',
              rationale: '完整依据：outer workflow scope 约束',
            },
            created_at: NOW_ISO,
          },
        ],
      }).view_model,
    )

    render(
      <TeamChatBox
        itemId="t-1"
        itemTitle="测试任务"
        messages={chatModel.chatMessages}
        gate={chatModel.inspector.gate}
        onActionSuccess={onSuccess}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /在群聊中回复/ }))
    fireEvent.click(screen.getByRole('button', { name: /在原范围内返工/ }))
    fireEvent.click(screen.getByRole('button', { name: /发送回复/ }))
    await waitFor(() => expect(postSpy).toHaveBeenCalled())
    expect(postSpy.mock.calls[0]?.[0]).toContain('/api/tickets/t-1/decision')

    cleanup()
    const prDetail = must(
      makeTicketRes({
        ticket: {
          status: 'WAITING_HUMAN',
          pending_decision_id: DECISION_ID,
          pending_decision_revision: 1,
        },
        decisions: [
          {
            id: DECISION_ID,
            revision: 1,
            decision_key: 'dk-pr',
            kind: 'execution_gate',
            action_category: 'merge_pr.approval',
            status: 'WAITING_HUMAN',
            question: '请裁决 PR #88 是否合并',
            options: [
              { id: 'approve', label: '批准合并' },
              { id: 'rework', label: '退回返工' },
            ],
            created_at: NOW_ISO,
            updated_at: NOW_ISO,
          },
        ],
        checkTargets: [
          {
            id: 'chk-88',
            pr_number: 88,
            pr_url: 'https://github.com/jionpz/keel/pull/88',
            base_branch: 'main',
            head_branch: 'feat/88',
            head_sha: headSha,
            required_checks: ['ci'],
            status: 'READY',
            attempts: 1,
            last_observed_at: NOW_ISO,
            last_error: null,
            created_at: NOW_ISO,
            updated_at: NOW_ISO,
          },
        ],
      }).view_model,
    )

    render(<RightInspector itemId="t-1" model={prDetail} onActionSuccess={onSuccess} />)
    fireEvent.click(screen.getByRole('button', { name: /退回返工/ }))
    expect(screen.getByText(/必须填写修改意见/)).toBeTruthy()

    fireEvent.change(screen.getByPlaceholderText(/输入修改意见/), {
      target: { value: '请补充单测' },
    })
    const submitPrBtn = must(screen.getAllByRole('button', { name: /退回返工/ }).at(-1))
    fireEvent.click(submitPrBtn)
    await waitFor(() =>
      expect(postSpy).toHaveBeenCalledWith('/api/tickets/t-1/pr-decision', expect.anything()),
    )

    fireEvent.click(screen.getByRole('button', { name: /暂停/ }))
    expect(screen.getAllByText(/确认暂停/).length).toBeGreaterThan(0)
  })

  it('PR head 变化时清空右栏与群聊的已选决策，旧 head 上的批准不会提交到新 head', async () => {
    setTokenMeta('tok-head')
    const postSpy = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }))
    vi.spyOn(globalThis, 'fetch').mockImplementation(postSpy)
    const makePrRes = (sha: string) =>
      makeTicketRes({
        ticket: {
          status: 'WAITING_HUMAN',
          pending_decision_id: DECISION_ID,
          pending_decision_revision: 1,
        },
        decisions: [
          {
            id: DECISION_ID,
            revision: 1,
            decision_key: 'dk-pr-head',
            kind: 'execution_gate',
            action_category: 'merge_pr.approval',
            status: 'WAITING_HUMAN',
            question: '请裁决 PR #88 是否合并',
            options: [
              { id: 'approve', label: '批准合并' },
              { id: 'rework', label: '退回返工' },
            ],
            created_at: NOW_ISO,
            updated_at: NOW_ISO,
          },
        ],
        checkTargets: [
          {
            id: 'chk-88',
            pr_number: 88,
            pr_url: 'https://github.com/jionpz/keel/pull/88',
            base_branch: 'main',
            head_branch: 'feat/88',
            head_sha: sha,
            required_checks: ['ci'],
            status: 'READY',
            attempts: 1,
            last_observed_at: NOW_ISO,
            last_error: null,
            created_at: NOW_ISO,
            updated_at: NOW_ISO,
          },
        ],
      })
    const headA = 'a'.repeat(40)
    const headB = 'b'.repeat(40)
    let head = headA
    postSpy.mockReset()
    const wf = makeWorkflowRecord({
      status: 'WAITING_HUMAN',
      tickets: [
        {
          id: 'n1',
          node_key: 't-1',
          ticket_task_id: 't-1',
          ticket_id: 'keel-180',
          ticket_title: '控制台交互优化',
          ticket_status: 'WAITING_HUMAN',
          decision_status: 'WAITING_HUMAN',
          decision_question: '请裁决 PR #88 是否合并',
          pending_decision_id: DECISION_ID,
          pending_decision_revision: 1,
          updated_at: NOW_ISO,
        },
      ],
    })
    mockConsoleApi({
      workflows: [wf],
      onPost: (url, body) => {
        postSpy(url, body)
        return new Response('{"ok":true}', { status: 200 })
      },
      ticketDetail: () => makePrRes(head),
    })
    window.location.hash = '#mode=workspace&item=t-1'
    render(<App />)
    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: /批准合并/ }).length).toBeGreaterThan(0),
    )

    // 右栏与群聊都在 head A 上选中「批准」；限定到选项按钮，避免点到文案同为「批准合并」的右栏主按钮
    const rightApprove = screen
      .getAllByRole('button', { name: /批准合并/ })
      .find((b) => b.classList.contains('keel-decision-option'))
    fireEvent.click(must(rightApprove))
    expect(rightApprove?.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: /在群聊中回复/ }))
    const chatApprove = screen
      .getAllByRole('button', { name: /批准合并/ })
      .find(
        (b) =>
          b.hasAttribute('aria-pressed') &&
          !b.classList.contains('keel-decision-option') &&
          !b.closest('.keel-gate-dock'),
      )
    fireEvent.click(must(chatApprove))
    expect(chatApprove?.getAttribute('aria-pressed')).toBe('true')
    expect(postSpy).not.toHaveBeenCalled()

    // 经生产 App 轮询拿到 head B：右栏由 App 的 key 重挂载，群聊由自身逻辑清空
    head = headB
    await waitFor(
      () => {
        const dock = document.querySelector<HTMLButtonElement>('.keel-gate-dock .ant-btn-primary')
        expect(dock).not.toBeNull()
        expect(must(dock).disabled).toBe(true)
      },
      { timeout: 8000 },
    )
    const toggle = screen.queryByRole('button', { name: /在群聊中回复/ })
    if (toggle) fireEvent.click(toggle)
    const send = await screen.findByRole('button', { name: /发送回复/ })
    expect(send.hasAttribute('disabled')).toBe(true)
    fireEvent.click(
      must(document.querySelector<HTMLButtonElement>('.keel-gate-dock .ant-btn-primary')),
    )
    fireEvent.click(send)
    expect(postSpy).not.toHaveBeenCalled()
  }, 15000)

  it('总览明确失败标红，取消与暂停不计作明确失败，历史总数不重复累加', () => {
    const { rerender } = render(
      <OverviewView
        stats={{
          days: [],
          generated_at: NOW_ISO,
          totals: { tasks: 8, tasks_done: 0, runs: 0, cost_usd: '0' },
          funnel: {
            queued: 1,
            running: 1,
            waiting_human: 1,
            pr_checking: 1,
            completed: 1,
            failed: 3,
            stopped: 2,
          },
        }}
        items={[]}
        projects={[]}
        meta={null}
        statsError={false}
        onSelectItem={vi.fn()}
        onSelectProject={vi.fn()}
      />,
    )
    const panel = screen.getByTestId('overview-pipeline-funnel')
    expect(panel.textContent).toContain('共 8 项')
    expect(panel.querySelector('.keel-funnel-cell.failed')?.textContent).toBe('明确失败1')
    expect(panel.textContent).toContain('暂停 / 取消2')
    rerender(
      <OverviewView
        stats={{
          days: [],
          generated_at: NOW_ISO,
          totals: { tasks: 8, tasks_done: 0, runs: 0, cost_usd: '0' },
          funnel: {
            queued: 1,
            running: 1,
            waiting_human: 1,
            pr_checking: 1,
            completed: 1,
            failed: 3,
          },
        }}
        items={[]}
        projects={[]}
        meta={null}
        statsError={false}
        onSelectItem={vi.fn()}
        onSelectProject={vi.fn()}
      />,
    )
    expect(panel.querySelector('.keel-funnel-cell.failed')).toBeNull()
    expect(panel.textContent).toContain('暂停 / 取消 / 失败3')
  })

  it('任务完成趋势只按交付数画柱；多次执行但零交付时仍显示零', () => {
    const day = (date: string, runs: number, completed: number) => ({
      date,
      runs,
      runs_ok: runs,
      runs_failed: 0,
      work_completed: completed,
      time_zone: 'Asia/Shanghai',
      tasks_done: 8,
      tasks_failed: 0,
      issues_solved: 0,
      cost_usd: '0',
    })
    render(
      <OverviewView
        items={[]}
        projects={[]}
        meta={null}
        onSelectItem={vi.fn()}
        onSelectProject={vi.fn()}
        statsError={false}
        stats={{
          days: [day('2026-12-17', 0, 2), day('2026-12-18', 17, 0)],
          totals: { tasks: 9, tasks_done: 8, runs: 17, cost_usd: '0' },
          generated_at: NOW_ISO,
        }}
      />,
    )
    expect(screen.getByText('近 14 天任务完成趋势')).toBeTruthy()
    expect(screen.getByText('共完成 2 单')).toBeTruthy()
    const height = (label: string) =>
      screen.getByRole('img', { name: label }).querySelector<HTMLElement>('.keel-trend-bar')?.style
        .height
    expect(height('2026-12-17：完成 2 单')).toBe('100%')
    expect(height('2026-12-18：完成 0 单')).toBe('0%')
    fireEvent.click(screen.getByText('今天'))
    expect(screen.getByText('今日完成任务')).toBeTruthy()
    expect(screen.queryByText('近 14 天任务完成趋势')).toBeNull()
  })

  it('OverviewView / HarnessStatusPanel / WorkflowView / TopBar / CommandPalette 与全局 ⌘K 交互一致', async () => {
    setTokenMeta('tok-views')
    const wf = makeWorkflowRecord({
      id: 'wf-0',
      current_graph_version: 0,
      status: 'ROUTING',
      tickets: [],
    })
    const wf2 = makeWorkflowRecord({
      id: 'wf-other',
      external_issue: 'jionpz/keel#2900',
      request: '另一个任务',
      tickets: [
        {
          id: 'n4',
          node_key: 'other',
          ticket_task_id: 't-other',
          ticket_id: 'keel-2900',
          ticket_title: '无关进行中任务',
          ticket_status: 'RUNNING',
          updated_at: NOW_ISO,
        },
      ],
    })
    const items = projectWorkItems([
      wf as unknown as ServerWorkflowRecord,
      wf2 as unknown as ServerWorkflowRecord,
    ]) as unknown as WorkItem[]
    const projects = groupByRepo(
      items,
      [{ id: 'r1', repo: REPO_URL, provider: 'github', default_branch: 'main' }],
      [wf, wf2],
      null,
    )
    const doctor = makeDoctorReport(true)

    const firstItem = must(items[0])
    expect(isTerminalWorkItem({ ...firstItem, status: 'MERGED' })).toBe(true)
    expect(
      recordNeedsHuman({
        ...firstItem,
        item_type: 'ticket',
        status: 'WAITING_HUMAN',
        decision_status: 'WAITING_HUMAN',
      }),
    ).toBe(true)
    expect(statusDisplayLabel({ ...firstItem, status: 'PAUSED' }, null)).toBe('已暂停')

    const onRefreshDoc = vi.fn()
    render(<HarnessStatusPanel doctor={doctor} onRefresh={onRefreshDoc} />)
    expect(screen.getByText('Claude Code')).toBeTruthy()
    fireEvent.click(screen.getByTestId('refresh-doctor-btn'))
    expect(onRefreshDoc).toHaveBeenCalledTimes(1)

    render(
      <OverviewView
        stats={{
          days: [],
          totals: { tasks: 1, tasks_done: 0, runs: 1, cost_usd: '0.1' },
          generated_at: NOW_ISO,
        }}
        statsError={false}
        items={items}
        projects={projects}
        meta={null}
        doctor={doctor}
        onRefreshDoctor={onRefreshDoc}
        onSelectItem={vi.fn()}
        onSelectProject={vi.fn()}
      />,
    )
    expect(screen.getByRole('heading', { name: '总览' })).toBeTruthy()

    render(
      <WorkflowView
        workflows={[wf]}
        selectedWorkflowId="wf-0"
        detail={makeWorkflowRes({ id: 'wf-0', current_graph_version: 0, status: 'ROUTING' })}
        meta={null}
        error=""
        onSelectWorkflow={vi.fn()}
        onOpenTicket={vi.fn()}
      />,
    )
    expect(screen.getByText(/子任务列表/)).toBeTruthy()
    expect(screen.queryByText(/阶段执行记录/)).toBeNull()

    const onJump = vi.fn()
    render(
      <TopBar
        viewMode="workspace"
        onChangeViewMode={vi.fn()}
        projects={projects}
        activeProject={must(projects[0])}
        onSelectProject={vi.fn()}
        activeItem={firstItem}
        projectItems={items}
        onSelectItem={vi.fn()}
        onOpenSearch={vi.fn()}
        syncStatus="ok"
        syncText="已同步"
        autoRefresh={true}
        onToggleAutoRefresh={vi.fn()}
        onManualRefresh={vi.fn()}
        isDark={false}
        onToggleTheme={vi.fn()}
        onLogout={vi.fn()}
        onJumpNextNeedsHuman={onJump}
        doctor={doctor}
      />,
    )

    const onSelectItem = vi.fn()
    render(
      <CommandPalette
        open={true}
        onClose={vi.fn()}
        items={items}
        projects={projects}
        workflows={[wf]}
        meta={null}
        isDark={false}
        onSelectItem={onSelectItem}
        onSelectProject={vi.fn()}
        onSelectWorkflow={vi.fn()}
        onChangeViewMode={vi.fn()}
        onToggleTheme={vi.fn()}
        onManualRefresh={vi.fn()}
      />,
    )
    const searchInput = screen.getByPlaceholderText(/搜索 Issue 编号/)
    fireEvent.keyDown(searchInput, { key: 'Enter' })
    await act(async () => {})
    expect(onSelectItem).toHaveBeenCalled()
  })

  it('千级任务虚拟滚动窗口、红线拍板分诊台、PR必检矩阵、完整Diff展开与纯SVG工作流DAG验证', async () => {
    setTokenMeta('tok-scale')
    const mockPrUrl = ['https:', '', 'example.org', 'pull', '400'].join('/')
    const thousandItems: WorkItem[] = Array.from({ length: 1200 }, (_, i) => ({
      id: `t-scale-${i}`,
      item_type: 'ticket',
      title: `自动化规模任务 ${i}`,
      shortRef: `#${1000 + i}`,
      status: i === 0 ? 'WAITING_HUMAN' : 'RUNNING',
      repo: REPO_URL,
      repo_id: 'r1',
      repo_provider: 'github',
      workflow_id: `wf-scale-${i}`,
      ticket_task_id: `t-scale-${i}`,
      decision_status: i === 0 ? 'WAITING_HUMAN' : null,
      decision_category: i === 0 ? 'merge_pr.redline' : null,
      is_redline: i === 0,
      pr_number: i < 3 ? 400 + i : null,
      check_status: i === 0 ? 'READY' : 'CHECKING',
      outbox_status: i === 1 ? 'UNCERTAIN' : null,
      liveness_tone: i === 2 ? 'stuck' : 'active',
      updated_at: NOW_ISO,
      raw: {},
    }))
    const scaleProjects = groupByRepo(
      thousandItems,
      [{ id: 'r1', repo: REPO_URL, provider: 'github', default_branch: 'main' }],
      [],
      null,
    )

    render(
      <ProjectSidebar
        project={must(scaleProjects[0])}
        items={thousandItems}
        activeItemId="t-scale-0"
        meta={null}
        relations={[
          { id: 'rel-1', label: '1000 依赖 999', targetTaskId: 't-scale-1', kind: 'depends' },
        ]}
        prs={[
          {
            id: 'pr-400',
            title: 'PR #400',
            statusText: '检查已通过',
            url: mockPrUrl,
            tone: 'ready',
          },
        ]}
        onSelectItem={vi.fn()}
        onJumpToTaskId={vi.fn()}
      />,
    )
    const virtualList = must(document.querySelector('.keel-issue-list'))
    expect(virtualList.getAttribute('data-total-groups')).toBe('1200')
    expect(Number(virtualList.getAttribute('data-rendered-groups'))).toBeLessThan(60)
    expect(screen.getByText('PR #400')).toBeTruthy()
    expect(screen.getByText('1000 依赖 999')).toBeTruthy()
    cleanup()

    const brokenDoctor: DoctorReportResponse = {
      ...makeDoctorReport(false),
      ok: false,
      blockers: ['默认 Harness claude 未安装'],
    }
    const onSelectTriage = vi.fn()
    render(
      <TriageInboxView
        items={thousandItems.slice(0, 5)}
        meta={null}
        doctor={brokenDoctor}
        serviceHealth={[
          {
            name: 'pr-monitor',
            status: 'DEGRADED',
            stale: true,
            last_error: 'GitHub API rate limit',
          },
        ]}
        onSelectItem={onSelectTriage}
        onOpenOverview={vi.fn()}
        onActionSuccess={vi.fn()}
      />,
    )
    expect(screen.getByTestId('triage-inbox-view')).toBeTruthy()
    expect(screen.getByText(/默认 Harness claude 未安装/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /审阅红线并拍板/ }))
    expect(onSelectTriage).toHaveBeenCalledWith(expect.objectContaining({ id: 't-scale-0' }))
    cleanup()

    const targetPath = ['src', 'fact', 'db.ts'].join('/')
    const aFile = ['a', targetPath].join('/')
    const bFile = ['b', targetPath].join('/')
    const longPatchLines = [
      `diff --git ${aFile} ${bFile}`,
      `--- ${aFile}`,
      `+++ ${bFile}`,
      '@@ -1,3 +1,180 @@',
      ...Array.from({ length: 180 }, (_, idx) => `+const line_${idx} = ${idx}`),
    ].join('\n')
    const redlineDetail = makeTicketRes({
      ticket: {
        id: 't-redline',
        status: 'WAITING_HUMAN',
        current_stage: 'land',
        completion_target: 'merged',
        pending_decision_id: DECISION_ID,
        pending_decision_revision: 1,
        handoff: {
          redline_downgrade: {
            reasons: ['命中核心事实层保护路径'],
            matched_files: [targetPath],
            file_count: 1,
          },
        },
      },
      stages: [
        {
          id: 'st-exec',
          task_id: 't-redline',
          stage: 'execute',
          attempt: 1,
          status: 'SUCCEEDED',
          baseline_commit: 'a1',
          input_commit: 'a1',
          output_commit: 'b2',
          result: { claim: '完成改造' },
          evidence: null,
          usage: { cost_usd: 0.42 },
          error: null,
          started_at: NOW_ISO,
          ended_at: NOW_ISO,
        },
      ],
      decisions: [
        {
          id: DECISION_ID,
          revision: 1,
          decision_key: 'dk-red',
          kind: 'execution_gate',
          action_category: 'merge_pr.redline',
          status: 'WAITING_HUMAN',
          question: '请拍板是否允许合并红线改动',
          options: [
            { id: 'approve', label: '批准合并' },
            { id: 'rework', label: '退回返工' },
          ],
          created_at: NOW_ISO,
          updated_at: NOW_ISO,
        },
      ],
      checkTargets: [
        {
          id: 'ct-red',
          pr_number: 512,
          pr_url: mockPrUrl,
          base_branch: 'main',
          head_branch: 'feat-512',
          head_sha: 'c'.repeat(40),
          required_checks: ['ci-check'],
          status: 'READY',
          attempts: 1,
          last_observed_at: NOW_ISO,
          last_error: null,
          created_at: NOW_ISO,
          updated_at: NOW_ISO,
        },
      ],
    })
    const modelWithDiff: WorkspaceDetailModel = {
      ...must(redlineDetail.view_model),
      diffPatches: [{ label: '阶段变更', patch: longPatchLines }],
    }
    render(
      <RightInspector
        itemId="t-redline"
        model={modelWithDiff}
        remainingNeedsCount={2}
        onActionSuccess={vi.fn()}
      />,
    )
    expect(screen.getByTestId('redline-evidence-card').textContent).toContain(targetPath)
    expect(screen.getByTestId('pr-governance-card').textContent).toContain('ci-check')
    expect(screen.getByText(/拍板后自动跳至下一待处理项/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /审阅完整代码 Diff 变更/ }))
    expect(screen.getByText('红线文件')).toBeTruthy()
    const expandDiffBtn = screen.getByRole('button', { name: /展开完整变更/ })
    fireEvent.click(expandDiffBtn)
    expect(screen.getByText(/line_179/)).toBeTruthy()
    cleanup()

    const onOpenDagTicket = vi.fn()
    const dagNodes = [
      {
        id: 'dn-1',
        node_key: 'schema',
        ticket_id: '360-1',
        ticket_title: '数据契约定义',
        ticket_task_id: 'task-dag-1',
        ticket_status: 'MERGED',
        pr_number: 361,
      },
      {
        id: 'dn-2',
        node_key: 'ui',
        ticket_id: '360-2',
        ticket_title: '驾驶舱视图实现',
        ticket_task_id: 'task-dag-2',
        ticket_status: 'RUNNING',
        depends_on: ['schema'],
      },
    ]
    render(
      <WorkflowView
        workflows={[makeWorkflowRecord({ id: 'wf-dag' })]}
        selectedWorkflowId="wf-dag"
        detail={makeWorkflowRes({ id: 'wf-dag', status: 'RUNNING' }, dagNodes)}
        meta={null}
        error=""
        onSelectWorkflow={vi.fn()}
        onOpenTicket={onOpenDagTicket}
      />,
    )
    const dagBox = screen.getByTestId('workflow-dag-graph')
    expect(dagBox.querySelectorAll('g.keel-dag-node')).toHaveLength(2)
    expect(dagBox.querySelectorAll('svg > path')).toHaveLength(1)
    fireEvent.click(must(dagBox.querySelectorAll('g.keel-dag-node')[1]))
    expect(onOpenDagTicket).toHaveBeenCalledWith('task-dag-2')
  })

  it('TopBar 区分守护异常提示、拍板中心空态与基础设施告警一致、命令面板按工作流过滤历史标题', () => {
    const wfCancelled = makeWorkflowRecord({
      id: 'wf-old',
      status: 'CANCELLED',
      request: '历史父级批次标题',
      external_issue: null,
      tickets: [
        {
          id: 'n-old',
          node_key: 'k1',
          ticket_task_id: 't-old',
          ticket_id: 'keel-135',
          ticket_title: 'PR 标题按仓库规范生成',
          external_issue: 'jionpz/keel#135',
          ticket_status: 'CANCELLED',
          updated_at: '2026-11-17T01:00:00Z',
        },
      ],
    })
    const wfDone = makeWorkflowRecord({
      id: 'wf-new',
      status: 'DONE',
      request: '用户确认批次标题，继续#134→#135',
      external_issue: null,
      tickets: [
        {
          id: 'n-new',
          node_key: 'k1',
          ticket_task_id: 't-new',
          ticket_id: 'keel-135',
          ticket_title: 'PR 标题按仓库规范生成',
          external_issue: 'jionpz/keel#135',
          ticket_status: 'DONE',
          updated_at: NOW_ISO,
        },
      ],
    })
    const allWorkflows = [wfDone, wfCancelled]
    const allItems = projectWorkItems(
      allWorkflows as unknown as readonly ServerWorkflowRecord[],
    ) as unknown as WorkItem[]
    const projs = groupByRepo(
      allItems,
      [{ id: 'r1', repo: REPO_URL, provider: 'github', default_branch: 'main' }],
      allWorkflows,
      null,
    )

    render(
      <TopBar
        viewMode="workspace"
        onChangeViewMode={vi.fn()}
        projects={projs}
        activeProject={must(projs[0])}
        onSelectProject={vi.fn()}
        activeItem={must(allItems[0])}
        projectItems={allItems}
        allItems={allItems}
        serviceHealth={[{ name: 'patrol', status: 'RUNNING', stale: true }]}
        onSelectItem={vi.fn()}
        onOpenSearch={vi.fn()}
        syncStatus="ok"
        syncText="已同步"
        autoRefresh={true}
        onToggleAutoRefresh={vi.fn()}
        onManualRefresh={vi.fn()}
        isDark={false}
        onToggleTheme={vi.fn()}
        onLogout={vi.fn()}
        doctor={makeDoctorReport(true)}
      />,
    )
    expect(screen.getByTestId('topbar-harness-pill').textContent).toContain('后台异常 · 1')
    cleanup()

    render(
      <TriageInboxView
        items={[]}
        meta={null}
        doctor={makeDoctorReport(true)}
        serviceHealth={[{ name: 'patrol', status: 'RUNNING', stale: true }]}
        onSelectItem={vi.fn()}
        onOpenOverview={vi.fn()}
        onActionSuccess={vi.fn()}
      />,
    )
    expect(screen.getByText('当前无待拍板或异常任务')).toBeTruthy()
    expect(screen.queryByText(/零异常阻断/)).toBeNull()
    cleanup()

    render(
      <CommandPalette
        open={true}
        onClose={vi.fn()}
        items={allItems}
        projects={projs}
        workflows={allWorkflows}
        meta={null}
        isDark={false}
        onSelectItem={vi.fn()}
        onSelectProject={vi.fn()}
        onSelectWorkflow={vi.fn()}
        onChangeViewMode={vi.fn()}
        onToggleTheme={vi.fn()}
        onManualRefresh={vi.fn()}
      />,
    )
    expect(screen.getByText('PR 标题按仓库规范生成')).toBeTruthy()
    expect(screen.queryByText(/用户确认批次标题/)).toBeNull()
  })

  it('龙骨全链路轨、itemId 稳定防折叠重置、非对称登录架构页与五联安灯分诊切换一致', () => {
    setTokenMeta('tok-bridge')
    const { unmount } = render(<LoginView isDark={false} onToggleTheme={vi.fn()} />)
    expect(screen.getByText(/只需在关键节点拍板/)).toBeTruthy()
    expect(screen.queryByText(/Fact Plane/)).toBeNull()
    expect(screen.getByRole('heading', { name: '进入 Keel 控制台' })).toBeTruthy()
    unmount()

    const longGoal = '第1行目标\n第2行目标\n第3行目标\n第4行补充细节\n第5行验收条件'
    const res = makeTicketRes({
      ticket: {
        id: 't-spine',
        status: 'CHECKING',
        current_stage: 'land',
        completion_target: 'merged',
      },
      checkTargets: [
        {
          id: 'ct-spine',
          pr_number: 601,
          pr_url: 'https://github.com/jionpz/keel/pull/601',
          base_branch: 'main',
          head_branch: 'feat/601',
          head_sha: 'a'.repeat(40),
          required_checks: ['ci'],
          status: 'CHECKING',
          attempts: 1,
          last_observed_at: NOW_ISO,
          last_error: null,
          created_at: NOW_ISO,
          updated_at: NOW_ISO,
        },
      ],
    })
    const baseModel: WorkspaceDetailModel = {
      ...must(res.view_model),
      objectiveMarkdown: longGoal,
    }
    const { rerender } = render(<CenterTimeline itemId="t-spine" model={baseModel} />)
    const spine = screen.getByTestId('keel-pipeline-spine')
    expect(spine.textContent).toContain('远端交付门禁')
    fireEvent.click(screen.getByText('展开看全部'))
    expect(document.querySelector('.keel-objective-body.clamped')).toBeNull()
    rerender(<CenterTimeline itemId="t-spine" model={{ ...baseModel, title: '标题微调后' }} />)
    expect(document.querySelector('.keel-objective-body.clamped')).toBeNull()
    cleanup()

    const triageItems: WorkItem[] = [
      {
        id: 't-red',
        item_type: 'ticket',
        title: '红线任务',
        shortRef: '#801',
        status: 'WAITING_HUMAN',
        repo: REPO_URL,
        repo_id: 'r1',
        repo_provider: 'github',
        workflow_id: 'wf-801',
        ticket_task_id: 't-red',
        decision_status: 'WAITING_HUMAN',
        decision_category: 'merge_pr.redline',
        is_redline: true,
        updated_at: NOW_ISO,
        raw: {},
      },
      {
        id: 't-ci-fail',
        item_type: 'ticket',
        title: 'CI 失败任务',
        shortRef: '#802',
        status: 'PR_CHECKS_FAILED',
        repo: REPO_URL,
        repo_id: 'r1',
        repo_provider: 'github',
        workflow_id: 'wf-802',
        ticket_task_id: 't-ci-fail',
        updated_at: NOW_ISO,
        raw: {},
      },
    ]
    render(
      <TriageInboxView
        items={triageItems}
        meta={null}
        doctor={makeDoctorReport(true)}
        onSelectItem={vi.fn()}
        onOpenOverview={vi.fn()}
        onActionSuccess={vi.fn()}
      />,
    )
    const redlineTab = screen.getByTestId('triage-lane-redline')
    fireEvent.click(redlineTab)
    expect(redlineTab.getAttribute('aria-selected')).toBe('true')
    expect(screen.getByTestId('triage-row-#801')).toBeTruthy()
    expect(screen.queryByTestId('triage-row-#802')).toBeNull()
  })

  it('OverviewView 渲染轻量化自治运行摘要且 TriageInboxView 支持 PAUSED 分诊与一键天问诊断救援', async () => {
    setTokenMeta('tok-autonomy-cockpit')
    render(
      <OverviewView
        stats={{
          days: [],
          totals: { tasks: 22, tasks_done: 19, runs: 24, cost_usd: '0.25' },
          autonomy: {
            protocol_version: 'keel-autonomy-metrics-v1',
            generated_at: NOW_ISO,
            repo_id: null,
            window: { since: NOW_ISO, until: NOW_ISO, duration_days: 30 },
            tasks: {
              total: 22,
              done: 19,
              failed: 0,
              cancelled: 0,
              waiting_human: 1,
              in_progress: 2,
              matured: 20,
              unattended_done: 18,
              unattended_rate: 0.9,
            },
            workflows: {
              total: 10,
              done: 8,
              failed: 0,
              cancelled: 0,
              waiting_human: 1,
              in_progress: 1,
            },
            interventions: {
              total_human_decisions: 2,
              tasks_with_human_intervention: 1,
              human_interventions_per_100: 10,
            },
            cost_and_latency: {
              total_cost_usd: 0.25,
              tasks_with_cost: 19,
              tasks_missing_cost: 1,
              median_duration_ms: 45_000,
            },
          },
          generated_at: NOW_ISO,
        }}
        statsError={false}
        items={[]}
        projects={[]}
        meta={null}
        doctor={makeDoctorReport(true)}
        onSelectItem={vi.fn()}
        onSelectProject={vi.fn()}
      />,
    )

    expect(screen.queryByTestId('autonomy-readiness-panel')).toBeNull()
    expect(screen.queryByTestId('overview-worker-health')).toBeNull()
    expect(screen.queryByTestId('overview-system-alert')).toBeNull()
    cleanup()

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true, worked: true, result: { status: 'RESCUED' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    const onActionSuccess = vi.fn()
    const basePausedItem: WorkItem = {
      id: 't-sys-pause',
      item_type: 'ticket',
      title: '系统异常暂停任务',
      shortRef: '#901',
      status: 'PAUSED',
      current_stage: 'execute',
      repo: REPO_URL,
      repo_id: 'r1',
      repo_provider: 'github',
      workflow_id: 'wf-901',
      ticket_task_id: '11111111-1111-4111-8111-111111111111',
      ticket_error: 'UNEXPECTED_STALL: worker lost progress',
      updated_at: NOW_ISO,
      raw: {},
    }
    render(
      <TriageInboxView
        items={[
          basePausedItem,
          {
            ...basePausedItem,
            id: 't-manual-pause',
            shortRef: '#902',
            title: '人工暂缓合并任务',
            ticket_task_id: '22222222-2222-4222-8222-222222222222',
            ticket_error: 'PAUSED: 操作者手工暂停',
          },
        ]}
        meta={null}
        doctor={makeDoctorReport(true)}
        onSelectItem={vi.fn()}
        onOpenOverview={vi.fn()}
        onActionSuccess={onActionSuccess}
      />,
    )

    expect(screen.getByText('异常暂停待处理')).toBeTruthy()
    expect(screen.getByText('人工已暂停')).toBeTruthy()
    const sysRow = screen.getByTestId('triage-row-#901')
    const sysSuperviseBtn = within(sysRow).getByRole('button', { name: /天问诊断救援/ })
    fireEvent.click(sysSuperviseBtn)
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/tickets/11111111-1111-4111-8111-111111111111/supervise',
        expect.objectContaining({ method: 'POST' }),
      )
      expect(onActionSuccess).toHaveBeenCalledTimes(1)
    })
  })

  it('HarnessStatusPanel 展示 Git 2.34.1 能力、多主机 GitHub 状态与每仓自治就绪预检明细', () => {
    const base = makeDoctorReport(true)
    const report: DoctorReportResponse = {
      ...base,
      github: {
        host: 'octocorp.ghe.com',
        credential: 'available',
        hosts: [{ host: 'octocorp.ghe.com', credential: 'available' }],
      },
      git_capability: {
        ready: true,
        version: { raw: '2.34.1' },
        versionText: 'git version 2.34.1',
        preferredMethod: 'isolated_ort_worktree',
        detail: 'Git 机械合并证明就绪（method=isolated_ort_worktree）',
        probedAt: NOW_ISO,
      },
      autonomy_readiness: {
        format: 'keel-readiness/v1',
        overall_status: 'degraded',
        repos: [
          {
            repo_id: 'repo-ghe-1',
            remote_url: 'https://octocorp.ghe.com/acme/widget.git',
            host: 'octocorp.ghe.com',
            autonomy_preset: 'conservative',
            status: 'degraded',
            findings: [
              {
                repo_id: 'repo-ghe-1',
                remote_url: 'https://octocorp.ghe.com/acme/widget.git',
                host: 'octocorp.ghe.com',
                code: 'autonomy_conservative_mode',
                severity: 'degraded',
                fact: '仓库当前仍处于 conservative 保守预设',
                impact: '高风险动作转人工闸门',
                remediation: '由所有者确认开启 high_autonomy',
                requires_owner_confirmation: true,
                probed_at: NOW_ISO,
              },
            ],
            probed_at: NOW_ISO,
          },
        ],
        human_attention: {
          total_decisions: 3,
          total_human_action_ms: 45_000,
          total_human_wait_ms: 120_000,
        },
      },
    }
    render(<HarnessStatusPanel doctor={report} />)
    expect(screen.queryByTestId('git-capability-tag')).toBeNull()
    expect(screen.queryByText('octocorp.ghe.com：凭据就绪')).toBeNull()
    const repoRow = screen.getByTestId('repo-readiness-repo-ghe-1')
    expect(repoRow.textContent).toContain('acme/widget')
    expect(repoRow.textContent).toContain('部分降级')
    expect(repoRow.textContent).toContain('保守模式')
    expect(repoRow.textContent).toContain('仓库当前仍处于 conservative 保守预设')
    expect(screen.getByTestId('repo-readiness-list').textContent).not.toContain('处置 45.0s')
    expect(screen.getByTestId('repo-readiness-list').textContent).not.toContain('等待 2m')
  })

  it('OverviewView 正常时隐藏内部运行指纹与清单状态，仅在清单篡改或环境异常时告警', () => {
    render(
      <OverviewView
        stats={{
          days: [],
          totals: { tasks: 2, tasks_done: 1, runs: 3, cost_usd: '0.10' },
          runtime: {
            version: '0.9.0-rc.2',
            tag: 'v0.9.0-rc.2',
            source_commit: 'c'.repeat(40),
            runtime_digest: `sha256:${'d'.repeat(64)}`,
            manifest_status: 'verified',
          },
          generated_at: NOW_ISO,
        }}
        statsError={false}
        items={[]}
        projects={[]}
        meta={null}
        doctor={makeDoctorReport(true)}
        onSelectItem={vi.fn()}
        onSelectProject={vi.fn()}
      />,
    )
    expect(screen.queryByTestId('overview-runtime-identity')).toBeNull()
    expect(screen.queryByTestId('overview-system-alert')).toBeNull()
    cleanup()

    render(
      <OverviewView
        stats={{
          days: [],
          totals: { tasks: 2, tasks_done: 1, runs: 3, cost_usd: '0.10' },
          runtime: {
            version: '0.9.0-rc.2',
            tag: 'v0.9.0-rc.2',
            source_commit: 'c'.repeat(40),
            runtime_digest: `sha256:${'d'.repeat(64)}`,
            manifest_status: 'tampered',
          },
          generated_at: NOW_ISO,
        }}
        statsError={false}
        items={[]}
        projects={[]}
        meta={null}
        doctor={makeDoctorReport(true)}
        onSelectItem={vi.fn()}
        onSelectProject={vi.fn()}
      />,
    )
    expect(screen.getByTestId('overview-system-alert').textContent).toContain(
      '运行包完整性校验异常',
    )
  })

  it('无 hash 默认首屏进入异常裁决收件箱，避免少数问题掩盖全局可见性', async () => {
    const wf = makeWorkflowRecord({
      id: 'wf-default-triage',
      tickets: [
        {
          id: 'n-triage',
          node_key: 's1',
          ticket_task_id: 't-triage',
          ticket_title: '待分诊任务',
          ticket_status: 'PAUSED',
          status: 'PAUSED',
          current_stage: 'execute',
        },
      ],
    })
    mockConsoleApi({
      workflows: [wf],
      ticketDetail: () => makeTicketRes({ ticket: { id: 't-triage', status: 'PAUSED' } }),
    })
    window.location.hash = ''
    render(<App />)
    await waitFor(() => expect(screen.getByTestId('triage-inbox-view')).toBeTruthy())
  })

  it('#487：成本不可观测且累计已知花费为 0 时概览标为「成本未知」而不是 $0.00', async () => {
    const today = new Date().toISOString().slice(0, 10)
    const { sliceStatsForPeriod } = await import('./utils/overviewStats.js')
    const stats = sliceStatsForPeriod(
      [
        {
          date: today,
          time_zone: 'UTC',
          work_completed: 1,
          runs: 2,
          runs_ok: 2,
          runs_failed: 0,
          cost_usd: '0',
          cost_unknown: true,
          tasks_done: 1,
          tasks_failed: 0,
          issues_solved: 1,
        },
      ],
      'today',
    )
    expect(stats.costUnknown).toBe(true)
  })

  it('#485：控制台群聊与概览显示「重复失败 → 天问动作 → 结果」且自动暂停不归属「我」', () => {
    const model = must(
      makeTicketRes({
        ticket: {
          id: 't-causal',
          ticket_id: 'T-485',
          ticket_title: '重复失败换策因果链',
          current_stage: 'land',
          status: 'DONE',
          completion_target: 'merged',
          attempts: 3,
          max_attempts: 6,
          pending_decision_id: null,
          pending_decision_revision: null,
          last_error: null,
        },
        events: [
          {
            seq: 1,
            task_id: 't-causal',
            type: 'ManagedTicketPaused',
            payload: {
              code: 'ATTEMPT_LIMIT_REACHED',
              reason: '阶段尝试次数已达当前切片上限，转交天问切换策略',
            },
            occurred_at: '2026-12-11T01:00:00.000Z',
          },
          {
            seq: 2,
            task_id: 't-causal',
            type: 'ManagedSupervisorDiagnosed',
            payload: {
              requestId: 'req-485',
              anomaly: 'ready_repeated_failure',
              faultClass: 'model_or_harness_fault',
              recommendedAction: 'switch_diagnostic_profile',
            },
            occurred_at: '2026-12-11T01:01:00.000Z',
          },
          {
            seq: 3,
            task_id: 't-causal',
            type: 'ManagedSupervisorActionExecuted',
            payload: {
              requestId: 'req-485',
              action: 'switch_diagnostic_profile',
              anomaly: 'ready_repeated_failure',
            },
            occurred_at: '2026-12-11T01:02:00.000Z',
          },
          {
            seq: 4,
            task_id: 't-causal',
            type: 'ManagedTicketCompleted',
            payload: { handoff: { branch: 'ai/t-485' } },
            occurred_at: '2026-12-11T01:05:00.000Z',
          },
        ],
      }).view_model,
    )
    const pauseMsg = model.chatMessages.find((m) => m.id === 'chat-ev-1')
    expect(pauseMsg?.senderKind).toBe('tianwen')
    expect(pauseMsg?.senderName).toBe('天问')
    expect(pauseMsg?.isMe).toBeUndefined()

    const rescueMsg = model.chatMessages.find((m) => m.id === 'chat-ev-3')
    expect(rescueMsg?.senderKind).toBe('tianwen')
    expect(rescueMsg?.text).toBe('重复失败 → 切换诊断模型配置 → 已恢复交付')
  })

  it('#554 无建议不回退首项、revision 递增清空旧选择且分诊台渲染建议分歧与无建议态', async () => {
    setTokenMeta('tok-554')
    const noRecGate = {
      kind: 'managed_decision' as const,
      requestId: DECISION_ID,
      revision: 1,
      actionCategory: 'ticket_stage',
      question: '导出格式？',
      suggestedOptionId: null,
      options: [
        { id: 'option-1', text: 'CSV' },
        { id: 'option-2', text: 'JSONL' },
      ],
      cliCommands: [],
    }
    expect(resolveDefaultGateOption(noRecGate)).toBe('')
    expect(resolveDefaultGateOption({ ...noRecGate, suggestedOptionId: 'option-invalid' })).toBe('')
    expect(resolveDefaultGateOption({ ...noRecGate, suggestedOptionId: 'option-2' })).toBe(
      'option-2',
    )

    // RightInspector：无建议时主按钮禁用，用户选 option-1 后进入 revision 2 且无建议，旧选择必须被清空
    const resV1 = makeTicketRes({
      ticket: {
        status: 'WAITING_HUMAN',
        pending_decision_id: DECISION_ID,
        pending_decision_revision: 1,
      },
      decisions: [
        {
          id: DECISION_ID,
          revision: 1,
          decision_key: 'export.format',
          kind: 'preference',
          action_category: 'ticket_stage',
          status: 'WAITING_HUMAN',
          question: '导出格式？',
          options: [
            { id: 'option-1', label: 'CSV' },
            { id: 'option-2', label: 'JSONL' },
          ],
          created_at: NOW_ISO,
          updated_at: NOW_ISO,
        },
      ],
    })
    const { rerender } = render(
      <RightInspector itemId="t-554" model={must(resV1.view_model)} onActionSuccess={vi.fn()} />,
    )
    const csvBtn = screen.getByRole('button', { name: 'CSV' })
    const submitBtn = () =>
      must(document.querySelector<HTMLButtonElement>('.keel-gate-dock .ant-btn-primary'))
    expect(csvBtn.getAttribute('aria-pressed')).toBe('false')
    expect(submitBtn().disabled).toBe(true)
    fireEvent.click(csvBtn)
    expect(csvBtn.getAttribute('aria-pressed')).toBe('true')
    expect(submitBtn().disabled).toBe(false)

    const resV2 = makeTicketRes({
      ticket: {
        status: 'WAITING_HUMAN',
        pending_decision_id: DECISION_ID,
        pending_decision_revision: 2,
      },
      decisions: [
        {
          id: DECISION_ID,
          revision: 2,
          decision_key: 'export.format',
          kind: 'preference',
          action_category: 'ticket_stage',
          status: 'WAITING_HUMAN',
          question: '导出格式（新版本）？',
          options: [
            { id: 'option-1', label: 'CSV' },
            { id: 'option-2', label: 'JSONL' },
          ],
          created_at: NOW_ISO,
          updated_at: NOW_ISO,
        },
      ],
    })
    rerender(
      <RightInspector itemId="t-554" model={must(resV2.view_model)} onActionSuccess={vi.fn()} />,
    )
    expect(screen.getByRole('button', { name: 'CSV' }).getAttribute('aria-pressed')).toBe('false')
    expect(submitBtn().disabled).toBe(true)
    cleanup()

    // TeamChatBox + projectTicketViewModel：reject/defer/input_digest 不匹配时不预选且不透出「建议选择」，rev 递增清空旧选
    const deferModel = must(
      makeTicketRes({
        ticket: {
          status: 'WAITING_HUMAN',
          pending_decision_id: DECISION_ID,
          pending_decision_revision: 1,
        },
        decisions: [
          {
            id: DECISION_ID,
            revision: 1,
            decision_key: 'export.defer',
            kind: 'preference',
            action_category: 'ticket_stage',
            input_digest: 'a'.repeat(64),
            suggested_option_id: 'option-1',
            status: 'WAITING_HUMAN',
            question: '高风险操作？',
            options: [
              { id: 'option-1', label: '继续' },
              { id: 'option-2', label: '暂停' },
            ],
            created_at: NOW_ISO,
            updated_at: NOW_ISO,
          },
        ],
        proposals: [
          {
            id: 'prop-defer',
            request_id: DECISION_ID,
            request_revision: 1,
            input_digest: 'a'.repeat(64),
            payload: {
              recommendation: 'defer',
              recommended_option_id: 'option-1',
            },
            created_at: NOW_ISO,
          },
        ],
      }).view_model,
    )
    expect(deferModel.inspector.gate?.suggestedOptionId).toBeNull()
    expect(deferModel.chatMessages.some((m) => m.text.includes('建议选择'))).toBe(false)
    expect(deferModel.inspector.dialogueMessages.some((m) => m.text.includes('建议选择'))).toBe(
      false,
    )
    const { rerender: rerenderChat } = render(
      <TeamChatBox
        itemId="t-defer"
        itemTitle="延期决策"
        messages={deferModel.chatMessages}
        gate={deferModel.inspector.gate}
        onActionSuccess={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /在群聊中回复/ }))
    const sendBtn = screen.getByRole('button', { name: /发送回复/ }) as HTMLButtonElement
    expect(sendBtn.disabled).toBe(true)
    const continueOptBtn = screen
      .getAllByRole('button', { name: /继\s*续/ })
      .find((b) => b.hasAttribute('aria-pressed'))
    expect(continueOptBtn?.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(must(continueOptBtn))
    expect(continueOptBtn?.getAttribute('aria-pressed')).toBe('true')
    expect(sendBtn.disabled).toBe(false)
    const v2ChatGate = { ...must(deferModel.inspector.gate), revision: 2 }
    rerenderChat(
      <TeamChatBox
        itemId="t-defer"
        itemTitle="延期决策"
        messages={deferModel.chatMessages}
        gate={v2ChatGate}
        onActionSuccess={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /在群聊中回复/ }))
    expect((screen.getByRole('button', { name: /发送回复/ }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    cleanup()

    // TriageInboxView：展示建议分歧、部分建议依据、一致建议与无默认建议，且展开后展示成员推荐来源与依据
    const divCard: OwnerDecisionCard = {
      dedup_key: 'r1:export-div',
      repo_id: 'r1',
      action_category: 'ticket_stage',
      root_cause: null,
      fact: '导出格式存在相反建议',
      why_ai_cannot_proceed: '不同模块提案建议冲突',
      recommendation: {
        status: 'divergent',
        option_id: null,
        option_text: null,
        summary: '存在建议分歧：[option-1] CSV（1 项） vs [option-2] JSONL（1 项）',
        opinions: [
          {
            option_id: 'option-1',
            option_text: 'CSV',
            task_ids: ['t-csv'],
            request_ids: ['r-csv@1'],
            rationales: ['CSV 兼容旧报表'],
            summary: '[option-1] CSV（1 项）（依据：CSV 兼容旧报表）',
          },
          {
            option_id: 'option-2',
            option_text: 'JSONL',
            task_ids: ['t-jsonl'],
            request_ids: ['r-jsonl@1'],
            rationales: ['JSONL 支持流式写入'],
            summary: '[option-2] JSONL（1 项）（依据：JSONL 支持流式写入）',
          },
        ],
        unrecommended_task_ids: [],
      },
      affected_tasks: [
        {
          task_id: 't-csv',
          ticket_id: 'T-1',
          ticket_title: 'Export CSV',
          task_status: 'WAITING_HUMAN',
          request_id: 'r-csv',
          request_revision: 1,
          decision_key: 'export.format',
          created_at: NOW_ISO,
          question: '导出格式？',
          pr_number: null,
          pr_url: null,
          head_sha: null,
          recommended_option_id: 'option-1',
          recommended_option_text: 'CSV',
          recommendation_source: 'tianwen_proposal',
          recommendation_rationale: 'CSV 兼容旧报表',
          why_ai_cannot_proceed: '需要所有者确认业务优先级',
        },
        {
          task_id: 't-jsonl',
          ticket_id: 'T-2',
          ticket_title: 'Export JSONL',
          task_status: 'WAITING_HUMAN',
          request_id: 'r-jsonl',
          request_revision: 1,
          decision_key: 'export.format',
          created_at: NOW_ISO,
          question: '导出格式？',
          pr_number: null,
          pr_url: null,
          head_sha: null,
          recommended_option_id: 'option-2',
          recommended_option_text: 'JSONL',
          recommendation_source: 'tianwen_proposal',
          recommendation_rationale: 'JSONL 支持流式写入',
          why_ai_cannot_proceed: '需要所有者确认业务优先级',
        },
      ],
      created_at: NOW_ISO,
    }
    const partialCard: OwnerDecisionCard = {
      dedup_key: 'r1:export-partial',
      repo_id: 'r1',
      action_category: 'ticket_stage',
      root_cause: null,
      fact: '部分成员有建议',
      why_ai_cannot_proceed: '仅一个任务有有效提案',
      recommendation: {
        status: 'partial',
        option_id: null,
        option_text: null,
        summary: '仅部分请求（1/2）建议选项 [option-1]：CSV；其余 1 项暂无建议',
        opinions: [
          {
            option_id: 'option-1',
            option_text: 'CSV',
            task_ids: ['t-p1'],
            request_ids: ['r-p1@1'],
            rationales: ['部分依据 A'],
            summary: '[option-1] CSV（1 项）（依据：部分依据 A）',
          },
        ],
        unrecommended_task_ids: ['t-p2'],
      },
      affected_tasks: [
        {
          task_id: 't-p1',
          ticket_id: 'T-4',
          ticket_title: 'Partial 1',
          task_status: 'WAITING_HUMAN',
          request_id: 'r-p1',
          request_revision: 1,
          decision_key: 'export.partial',
          created_at: NOW_ISO,
          question: '部分？',
          pr_number: null,
          pr_url: null,
          head_sha: null,
          recommended_option_id: 'option-1',
          recommended_option_text: 'CSV',
          recommendation_source: 'request_suggested',
          recommendation_rationale: '部分依据 A',
          why_ai_cannot_proceed: '需要确认',
        },
        {
          task_id: 't-p2',
          ticket_id: 'T-5',
          ticket_title: 'Partial 2',
          task_status: 'WAITING_HUMAN',
          request_id: 'r-p2',
          request_revision: 1,
          decision_key: 'export.partial',
          created_at: NOW_ISO,
          question: '部分？',
          pr_number: null,
          pr_url: null,
          head_sha: null,
          recommended_option_id: null,
          recommended_option_text: null,
          recommendation_source: null,
          recommendation_rationale: null,
          why_ai_cannot_proceed: '需要确认',
        },
      ],
      created_at: NOW_ISO,
    }
    const noneCard: OwnerDecisionCard = {
      dedup_key: 'r1:export-none',
      repo_id: 'r1',
      action_category: 'ticket_stage',
      root_cause: null,
      fact: '无默认建议取舍',
      why_ai_cannot_proceed: '无授权项目决定',
      recommendation: {
        status: 'none',
        option_id: null,
        option_text: null,
        summary: '暂无建议，请根据项目目标选择处置项',
        opinions: [],
        unrecommended_task_ids: ['t-none'],
      },
      affected_tasks: [
        {
          task_id: 't-none',
          ticket_id: 'T-3',
          ticket_title: 'No Rec Task',
          task_status: 'WAITING_HUMAN',
          request_id: 'r-none',
          request_revision: 1,
          decision_key: 'export.none',
          created_at: NOW_ISO,
          question: '无默认建议？',
          pr_number: null,
          pr_url: null,
          head_sha: null,
          recommended_option_id: null,
          recommended_option_text: null,
          recommendation_source: null,
          recommendation_rationale: null,
          why_ai_cannot_proceed: '无授权项目决定',
        },
      ],
      created_at: NOW_ISO,
    }
    const wf = makeWorkflowRecord({
      repo_id: 'r1',
      tickets: [
        {
          ticket_task_id: 't-csv',
          ticket_id: 'T-1',
          ticket_status: 'WAITING_HUMAN',
          decision_status: 'WAITING_HUMAN',
          pending_decision_id: 'r-csv',
          pending_decision_revision: 1,
        },
        {
          ticket_task_id: 't-jsonl',
          ticket_id: 'T-2',
          ticket_status: 'WAITING_HUMAN',
          decision_status: 'WAITING_HUMAN',
          pending_decision_id: 'r-jsonl',
          pending_decision_revision: 1,
        },
        {
          ticket_task_id: 't-none',
          ticket_id: 'T-3',
          ticket_status: 'WAITING_HUMAN',
          decision_status: 'WAITING_HUMAN',
          pending_decision_id: 'r-none',
          pending_decision_revision: 1,
        },
        {
          ticket_task_id: 't-p1',
          ticket_id: 'T-4',
          ticket_status: 'WAITING_HUMAN',
          decision_status: 'WAITING_HUMAN',
          pending_decision_id: 'r-p1',
          pending_decision_revision: 1,
        },
        {
          ticket_task_id: 't-p2',
          ticket_id: 'T-5',
          ticket_status: 'WAITING_HUMAN',
          decision_status: 'WAITING_HUMAN',
          pending_decision_id: 'r-p2',
          pending_decision_revision: 1,
        },
      ],
    })
    const items = withOwnerDecisionCards(
      projectWorkItems([wf as unknown as ServerWorkflowRecord]),
      [divCard, partialCard, noneCard],
      [],
    )
    render(
      <TriageInboxView
        items={items}
        meta={null}
        doctor={null}
        onSelectItem={vi.fn()}
        onOpenOverview={vi.fn()}
        onActionSuccess={vi.fn()}
      />,
    )
    const groups = screen.getAllByTestId('triage-decision-group')
    const divGroup = must(groups.find((g) => g.textContent?.includes('建议分歧')))
    expect(divGroup.textContent).toContain('CSV 兼容旧报表')
    expect(divGroup.textContent).toContain('JSONL 支持流式写入')
    expect(divGroup.textContent).toContain('不同模块提案建议冲突')
    fireEvent.click(within(divGroup).getByRole('button', { name: '展开待决请求' }))
    expect(screen.getByTestId('triage-row-T-1').textContent).toContain('天问推荐')
    expect(screen.getByTestId('triage-row-T-1').textContent).toContain('需要所有者确认业务优先级')

    const partialGroup = must(groups.find((g) => g.textContent?.includes('部分有建议')))
    expect(partialGroup.textContent).toContain('部分依据 A')

    expect(screen.getByTestId('triage-row-T-3').textContent).toContain('暂无默认建议')
    expect(screen.getByTestId('triage-row-T-3').textContent).toContain('无授权项目决定')
  })

  it('#558 & #560：RightInspector 作用域选择/排除预览/部分失败恢复/触达与原单回跳，TriageInboxView 已处理结论及 ProjectDecisionsDrawer 撤销', async () => {
    setTokenMeta('tok-4b2')
    const onSuccess = vi.fn()
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.includes('/api/tickets/t-partial/decision') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          mode?: string
          rule_polarity?: string
          excluded_option_id?: string
          retry_scope_promotion?: boolean
        }
        if (body.retry_scope_promotion) {
          return new Response(
            JSON.stringify({
              ok: true,
              mode: body.mode,
              applied_scope: 'promote_same_scope',
              promotion_status: 'promoted',
              promoted_decision: { id: 'pd-retry-1', decision_key: 'export.format', version: 1 },
            }),
            { status: 200 },
          )
        }
        return new Response(
          JSON.stringify({
            ok: true,
            applied_scope: 'this_time_only',
            promotion_status: 'partial_failed',
            resolution: { request_revision: 1 },
            promotion_error: '同范围规则版本冲突',
            recovery_command:
              'pnpm keel managed rule-promote --request-id req-partial --revision 1',
          }),
          { status: 200 },
        )
      }
      if (url.includes('/api/repos/r1/decisions/pd-1/revoke') && method === 'POST') {
        return new Response(JSON.stringify({ ok: true, revoked: 'pd-1' }), { status: 200 })
      }
      if (url.includes('/api/repos/r1/decisions')) {
        return new Response(
          JSON.stringify({
            ok: true,
            repo_id: 'r1',
            decisions: [
              {
                status: 'active',
                polarity: 'exclude',
                target_option_text: '旧格式 CSV',
                decision: {
                  id: 'pd-1',
                  project_id: 'r1',
                  decision_key: 'export.format',
                  version: 1,
                  statement: '本项目导出一律不用旧格式 CSV',
                  selected_option_id: 'csv',
                  options: [
                    { id: 'csv', text: '旧格式 CSV' },
                    { id: 'parquet', text: '新格式 Parquet' },
                    { id: 'arrow', text: '新格式 Arrow' },
                  ],
                  scope: {
                    decision_kinds: ['preference'],
                    actions: ['write_file'],
                    resource_selectors: ['exports/*'],
                    environments: ['local'],
                    reversibilities: ['reversible'],
                    polarity: 'exclude',
                  },
                  source_type: 'owner_confirmed',
                  source_ref: 'managed_decision_resolution:req-1@1',
                  created_by: 'owner',
                  valid_from: NOW_ISO,
                  created_at: NOW_ISO,
                },
                source_trace: {
                  request_id: 'req-src-1',
                  request_revision: 1,
                  ticket_task_id: 't-1',
                  ticket_id: 'JT-42',
                  question: '导出默认用哪种格式？',
                  action_category: 'write_file',
                  resolved_at: NOW_ISO,
                },
                citing_resolutions: [
                  {
                    resolution_id: 'res-cit-1',
                    request_id: 'req-2',
                    request_revision: 1,
                    ticket_task_id: 't-2',
                    ticket_id: 'JT-43',
                    disposition: 'delegated',
                    answer: '新格式 Parquet',
                    task_status: 'DONE',
                    resolved_at: NOW_ISO,
                  },
                ],
                change_history: [],
              },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          ok: true,
          applied_scope: 'promote_same_scope',
          promotion_status: 'promoted',
        }),
        { status: 200 },
      )
    })
    vi.spyOn(globalThis, 'fetch').mockImplementation(fetchMock)

    // 1. RightInspector：原单回跳 + 触达徽章 + 同范围以后沿用（exclude）+ 3 选 1 提示 + 幂等 client_request_id
    const prefRes = makeTicketRes({
      ticket: {
        id: 't-1',
        status: 'WAITING_HUMAN',
        issue_writeback: 'comment',
        pending_decision_id: DECISION_ID,
        pending_decision_revision: 1,
      },
      node: { node_key: 'n1', external_issue: 'jionpz/keel#180' },
      decisions: [
        {
          id: DECISION_ID,
          revision: 1,
          decision_key: 'export.format',
          kind: 'preference',
          action_category: 'write_file',
          status: 'WAITING_HUMAN',
          question: '导出默认格式选择？',
          options: [
            { id: 'csv', label: '旧格式 CSV', text: '旧格式 CSV' },
            { id: 'parquet', label: '新格式 Parquet', text: '新格式 Parquet' },
            { id: 'arrow', label: '新格式 Arrow', text: '新格式 Arrow' },
          ],
          impact: {
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: ['exports/a.parquet'],
          },
          created_at: NOW_ISO,
          updated_at: NOW_ISO,
        },
      ],
      issueDeliveries: [
        {
          id: '1',
          dedupe_key: `managed-issue:wf-1:waiting_human:${DECISION_ID}:m-abc:jionpz/keel#180`,
          comment_id: '9001',
          attempts: 1,
          delivered_at: NOW_ISO,
          created_at: NOW_ISO,
        },
      ],
    })
    render(
      <RightInspector itemId="t-1" model={must(prefRes.view_model)} onActionSuccess={onSuccess} />,
    )
    const backLink = screen.getByRole('link', { name: /返回原单 \(#180\)/ })
    expect(backLink.getAttribute('href')).toBe('https://github.com/jionpz/keel/issues/180')
    expect(screen.queryByTestId('gate-outreach-badge')).toBeNull()

    // 切换至“以后同类自动沿用” + “记录为排除规则”
    const scopeControls = screen.getByTestId('decision-scope-controls')
    fireEvent.click(within(scopeControls).getByText('以后同类自动沿用'))
    const preview = screen.getByTestId('decision-scope-preview')
    expect(preview.textContent).not.toContain('export.format')
    expect(preview.textContent).toContain('exports/a.parquet')
    fireEvent.click(within(scopeControls).getByLabelText('记录为排除规则'))
    expect(screen.getByTestId('decision-scope-preview').textContent).toContain(
      '存在多个剩余选项时不会擅自推定唯一答案',
    )
    // 选择本次执行的选项（新格式 Parquet），再点提交决定
    fireEvent.click(screen.getByRole('button', { name: /新格式 Parquet/ }))
    fireEvent.click(screen.getByRole('button', { name: /提交决定/ }))
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([u]) => String(u).includes('/api/tickets/t-1/decision')),
      ).toBe(true),
    )
    const submitCall = fetchMock.mock.calls.find(([u]) =>
      String(u).includes('/api/tickets/t-1/decision'),
    )
    const sentPayload = JSON.parse(String((submitCall?.[1] as RequestInit)?.body ?? '{}')) as {
      answer_scope?: string
      rule_polarity?: string
      excluded_option_id?: string
      client_request_id?: string
    }
    expect(sentPayload.answer_scope).toBe('promote_same_scope')
    expect(sentPayload.rule_polarity).toBe('exclude')
    expect(sentPayload.excluded_option_id).toBeTruthy()
    expect(typeof sentPayload.client_request_id).toBe('string')
    cleanup()

    // 2. 部分失败恢复：即使父组件刷新为 READY（gate 变为 managed_override / null），partial-promotion-alert 仍保留，
    //    并按排除规则与原 resolved revision 通过 mode='answer' + retry_scope_promotion=true 补写规则。
    const partialRes = makeTicketRes({
      ticket: {
        id: 't-partial',
        status: 'WAITING_HUMAN',
        pending_decision_id: DECISION_ID,
        pending_decision_revision: 1,
      },
      decisions: [
        {
          id: DECISION_ID,
          revision: 1,
          decision_key: 'export.format',
          kind: 'preference',
          action_category: 'write_file',
          status: 'WAITING_HUMAN',
          question: '部分失败测试？',
          options: [
            { id: 'csv', label: 'CSV' },
            { id: 'parquet', label: 'Parquet' },
          ],
          impact: {
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: ['exports/a.parquet'],
          },
          created_at: NOW_ISO,
          updated_at: NOW_ISO,
        },
      ],
    })
    const partialAfterAnswerRes = makeTicketRes({
      ticket: {
        id: 't-partial',
        status: 'READY',
        pending_decision_id: null,
      },
      decisions: [
        {
          id: DECISION_ID,
          revision: 1,
          decision_key: 'export.format',
          kind: 'preference',
          action_category: 'write_file',
          status: 'RESOLVED',
          question: '部分失败测试？',
          options: [
            { id: 'csv', label: 'CSV' },
            { id: 'parquet', label: 'Parquet' },
          ],
          impact: {
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: ['exports/a.parquet'],
          },
          created_at: NOW_ISO,
          updated_at: NOW_ISO,
        },
      ],
      resolutions: [
        {
          id: 'res-partial-1',
          request_id: DECISION_ID,
          request_revision: 1,
          disposition: 'human_confirmed',
          answer_option_id: 'parquet',
          answer: 'Parquet',
          rationale: '本次采用 Parquet',
          evidence_grade: 'E0',
          actor: { type: 'human', authenticated_id: 'owner' },
          resolved_at: NOW_ISO,
        },
      ],
    })
    let currentPartialState: Parameters<typeof RightInspector>[0]['partialPromote'] = null
    let renderView!: ReturnType<typeof render>
    const handlePartialActionSuccess = () => {
      onSuccess()
      renderView.rerender(
        <RightInspector
          itemId="t-partial"
          model={must(partialAfterAnswerRes.view_model)}
          partialPromote={currentPartialState}
          onPartialPromoteChange={(next) => {
            currentPartialState = next
          }}
          onActionSuccess={handlePartialActionSuccess}
        />,
      )
    }
    renderView = render(
      <RightInspector
        itemId="t-partial"
        model={must(partialRes.view_model)}
        partialPromote={currentPartialState}
        onPartialPromoteChange={(next) => {
          currentPartialState = next
        }}
        onActionSuccess={handlePartialActionSuccess}
      />,
    )
    const partialScope = screen.getByTestId('decision-scope-controls')
    fireEvent.click(within(partialScope).getByText('以后同类自动沿用'))
    fireEvent.click(within(partialScope).getByLabelText('记录为排除规则'))
    fireEvent.click(screen.getByRole('button', { name: /Parquet/ }))
    fireEvent.click(screen.getByRole('button', { name: /提交决定/ }))
    const alert = await screen.findByTestId('partial-promotion-alert')
    expect(alert.textContent).toContain('同范围规则版本冲突')
    expect(alert.textContent).not.toContain('keel managed rule-promote')
    expect(screen.getByTestId('latest-resolution-conclusion')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /重试写入规则/ }))
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([u, init]) =>
            String(u).includes('/api/tickets/t-partial/decision') &&
            String(init?.body ?? '').includes('"retry_scope_promotion":true') &&
            String(init?.body ?? '').includes('"mode":"answer"') &&
            String(init?.body ?? '').includes('"excluded_option_id":"csv"'),
        ),
      ).toBe(true),
    )
    cleanup()

    // 3. approval 类门禁严格禁用“同范围以后沿用”，且不借用同工作流兄弟请求的已通知评论徽章；已答复单原处展示 conclusion
    const approvalRes = makeTicketRes({
      ticket: {
        id: 't-app',
        status: 'WAITING_HUMAN',
        issue_writeback: 'comment',
        pending_decision_id: DECISION_ID,
        pending_decision_revision: 1,
      },
      node: { node_key: 'n-c', external_issue: 'jionpz/keel#180' },
      decisions: [
        {
          id: DECISION_ID,
          revision: 1,
          decision_key: 'release.approval',
          kind: 'approval',
          action_category: 'deploy_release',
          status: 'WAITING_HUMAN',
          question: '确认发布？',
          options: [
            { id: 'approve', label: '批准发布', control_effect: 'approve_once' },
            { id: 'stop', label: '停止并等待人工处理', control_effect: 'stop_and_wait' },
          ],
          impact: {
            environment: 'production',
            reversibility: 'irreversible',
            affected_resources: ['deploy/prod.yml'],
          },
          created_at: NOW_ISO,
          updated_at: NOW_ISO,
        },
      ],
      issueDeliveries: [
        {
          id: '99',
          dedupe_key:
            'managed-issue:wf-1:waiting_human:00000000-0000-4000-8000-000000000099:m-other:jionpz/keel#180',
          comment_id: '991',
          attempts: 1,
          delivered_at: NOW_ISO,
          created_at: NOW_ISO,
        },
      ],
    })
    render(
      <RightInspector
        itemId="t-app"
        model={must(approvalRes.view_model)}
        onActionSuccess={onSuccess}
      />,
    )
    expect(screen.queryByTestId('decision-scope-controls')).toBeNull()
    expect(screen.queryByTestId('gate-outreach-badge')).toBeNull()
    cleanup()

    const resolvedRes = makeTicketRes({
      ticket: { id: 't-done', status: 'READY', pending_decision_id: null },
      node: { node_key: 'n1', external_issue: 'jionpz/keel#180' },
      decisions: [
        {
          id: DECISION_ID,
          revision: 1,
          decision_key: 'export.format',
          kind: 'preference',
          action_category: 'write_file',
          status: 'RESOLVED',
          question: '导出格式？',
          options: [
            { id: 'csv', label: 'CSV' },
            { id: 'parquet', label: 'Parquet' },
          ],
          created_at: NOW_ISO,
          updated_at: NOW_ISO,
        },
      ],
      resolutions: [
        {
          id: 'res-done-1',
          request_id: DECISION_ID,
          request_revision: 1,
          disposition: 'human_confirmed',
          answer_option_id: 'parquet',
          answer: 'Parquet',
          rationale: '确认使用 Parquet',
          evidence_grade: 'E0',
          actor: { type: 'human', authenticated_id: 'owner' },
          resolved_at: NOW_ISO,
        },
      ],
    })
    render(
      <RightInspector
        itemId="t-done"
        model={must(resolvedRes.view_model)}
        onActionSuccess={onSuccess}
      />,
    )
    const conclusionCard = screen.getByTestId('latest-resolution-conclusion')
    expect(conclusionCard.textContent).toContain('Parquet')
    expect(conclusionCard.textContent).toContain('已采纳本人决定并自动续跑')
    expect(within(conclusionCard).getByRole('link', { name: /返回原单 \(#180\)/ })).toBeTruthy()
    cleanup()

    // 4. TriageInboxView：原处展示本次已处理结论，同时独立审批卡继续保持待办
    const pendingApprovalItem: WorkItem = {
      id: 't-app-2',
      shortRef: 'T-APP',
      title: '独立发布审批',
      repo: REPO_URL,
      repo_id: 'r1',
      repo_provider: 'github',
      item_type: 'ticket',
      status: 'WAITING_HUMAN',
      current_stage: 'land',
      decision_status: 'WAITING_HUMAN',
      decision_question: '是否授权独立发布？',
      updated_at: NOW_ISO,
      raw: { pending_decision_id: 'req-app-2', pending_decision_revision: 1 },
    }
    const resolvedItem: WorkItem = {
      id: 't-1',
      shortRef: 'T-PREF',
      title: '导出格式偏好',
      repo: REPO_URL,
      repo_id: 'r1',
      repo_provider: 'github',
      external_issue: 'jionpz/keel#180',
      item_type: 'ticket',
      status: 'READY',
      current_stage: 'execute',
      updated_at: NOW_ISO,
      raw: {},
    }
    render(
      <TriageInboxView
        items={[pendingApprovalItem]}
        resolvedInSession={[resolvedItem]}
        meta={null}
        doctor={null}
        onSelectItem={vi.fn()}
        onOpenOverview={vi.fn()}
        onActionSuccess={vi.fn()}
      />,
    )
    const sessionCard = screen.getByTestId('triage-resolved-in-session')
    expect(sessionCard.textContent).toContain('已采纳·自动续跑中')
    expect(sessionCard.textContent).toContain('T-PREF')
    expect(
      within(sessionCard)
        .getByRole('link', { name: /返回原单/ })
        .getAttribute('href'),
    ).toBe('https://github.com/jionpz/keel/issues/180')
    expect(screen.getByText('独立发布审批')).toBeTruthy()
    cleanup()

    // 5. ProjectDecisionsDrawer：查看原话/排除项/引用记录并确认撤销
    const onMutated = vi.fn()
    render(
      <ProjectDecisionsDrawer
        open={true}
        repos={[{ id: 'r1', repo: REPO_URL, provider: 'github', default_branch: 'main' }]}
        repoId="r1"
        onChangeRepo={vi.fn()}
        onClose={vi.fn()}
        onDecisionMutated={onMutated}
      />,
    )
    const drawerCard = await screen.findByTestId('project-decision-card-pd-1')
    expect(drawerCard.textContent).toContain('排除项')
    expect(drawerCard.textContent).toContain('本项目导出一律不用旧格式 CSV')
    expect(drawerCard.textContent).toContain('后续引用记录（1）')
    expect(drawerCard.textContent).toContain('JT-43')
    fireEvent.change(within(drawerCard).getByPlaceholderText(/输入撤销理由/), {
      target: { value: '不再限制 CSV 格式' },
    })
    fireEvent.click(within(drawerCard).getByRole('button', { name: /撤销决定/ }))
    // 二次确认前绝不直接发撤销请求，防止误碰丢失长期规则
    expect(
      fetchMock.mock.calls.some(([u]) => String(u).includes('/api/repos/r1/decisions/pd-1/revoke')),
    ).toBe(false)
    const confirmRevokeBtn = await screen.findByRole('button', { name: '确认撤销' })
    fireEvent.click(confirmRevokeBtn)
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([u]) =>
          String(u).includes('/api/repos/r1/decisions/pd-1/revoke'),
        ),
      ).toBe(true),
    )
    expect(onMutated).toHaveBeenCalled()
  })

  it('不打断用户草稿且防换版误提交：换版保留说明但清空新推荐选择，Ctrl+Enter 不误发', async () => {
    setTokenMeta('tok-p0-reconfirm')
    const postSpy = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }))
    vi.spyOn(globalThis, 'fetch').mockImplementation(postSpy)

    const gateV1 = makeTicketRes({
      ticket: {
        id: 't-draft',
        status: 'WAITING_HUMAN',
        pending_decision_id: DECISION_ID,
        pending_decision_revision: 1,
      },
      decisions: [
        {
          id: DECISION_ID,
          revision: 1,
          decision_key: 'draft.key',
          kind: 'preference',
          action_category: 'write_file',
          status: 'WAITING_HUMAN',
          question: '方案选择 v1？',
          options: [
            { id: 'opt-a', label: '方案 A' },
            { id: 'opt-b', label: '方案 B' },
          ],
          created_at: NOW_ISO,
          updated_at: NOW_ISO,
        },
      ],
    })
    const gateV2 = makeTicketRes({
      ticket: {
        id: 't-draft',
        status: 'WAITING_HUMAN',
        pending_decision_id: DECISION_ID,
        pending_decision_revision: 2,
      },
      decisions: [
        {
          id: DECISION_ID,
          revision: 2,
          decision_key: 'draft.key',
          kind: 'preference',
          action_category: 'write_file',
          status: 'WAITING_HUMAN',
          question: '方案选择 v2？',
          options: [
            { id: 'opt-a', label: '方案 A' },
            { id: 'opt-b', label: '方案 B' },
          ],
          created_at: NOW_ISO,
          updated_at: NOW_ISO,
        },
      ],
    })
    const v2Model = must(gateV2.view_model)
    // 模拟 v2 带有服务端新推荐 opt-b：换版后绝不可静默切到 opt-b 并允许 Ctrl+Enter 直接提交
    const v2WithNewSuggestion: WorkspaceDetailModel = {
      ...v2Model,
      inspector: {
        ...v2Model.inspector,
        gate: v2Model.inspector.gate
          ? { ...v2Model.inspector.gate, suggestedOptionId: 'opt-b' }
          : null,
      },
    }
    const { rerender } = render(
      <RightInspector itemId="t-draft" model={must(gateV1.view_model)} onActionSuccess={vi.fn()} />,
    )
    fireEvent.click(screen.getByRole('button', { name: /方案 A/ }))
    const noteBox = screen.getByPlaceholderText(/填写补充说明/) as HTMLTextAreaElement
    fireEvent.change(noteBox, { target: { value: '请优先保证向下兼容' } })
    rerender(
      <RightInspector itemId="t-draft" model={v2WithNewSuggestion} onActionSuccess={vi.fn()} />,
    )
    const updatedNoteBox = screen.getByPlaceholderText(/填写补充说明/) as HTMLTextAreaElement
    expect(updatedNoteBox.value).toBe('请优先保证向下兼容')
    expect(screen.getByText(/已为你保留输入的说明并清空旧选择/)).toBeTruthy()
    // 未重新点击确认选项时，Ctrl+Enter 绝不能发出误提交
    fireEvent.keyDown(updatedNoteBox, { key: 'Enter', ctrlKey: true })
    expect(postSpy).not.toHaveBeenCalled()
    expect((screen.getByRole('button', { name: /提交决定/ }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    cleanup()

    // P0-1 & P1-4：resolveSafeNextPath 拒绝反斜杠/控制字符 Open Redirect，isConflictApiError 不吞 WORKSPACE_ERROR
    expect(resolveSafeNextPath('?next=%2F%23mode%3Dworkspace%26item%3Dt-1')).toBe(
      '/#mode=workspace&item=t-1',
    )
    expect(resolveSafeNextPath('?next=%2F%5Cother.invalid')).toBe('/')
    expect(resolveSafeNextPath('?next=%2F%09%2Fother.invalid')).toBe('/')
    expect(resolveSafeNextPath('?next=%2F%2Fother.invalid')).toBe('/')
    expect(resolveSafeNextPath('?next=%2Flogin')).toBe('/')
    expect(
      isConflictApiError(
        new ConsoleApiError('本地工作区存在未提交改动', { status: 409, kind: 'WORKSPACE_ERROR' }),
      ),
    ).toBe(false)
    expect(
      isConflictApiError(
        new ConsoleApiError('返工次数已达上限', { status: 409, kind: 'BUDGET_EXHAUSTED' }),
      ),
    ).toBe(false)
    expect(
      isConflictApiError(new ConsoleApiError('决策已被替代', { status: 409, kind: 'CONFLICT' })),
    ).toBe(true)

    // CenterTimeline：切换「群聊」↔「排查日志」不卸载 TeamChatBox，保留未发送回复草稿
    render(
      <CenterTimeline itemId="t-draft" model={must(gateV1.view_model)} onActionSuccess={vi.fn()} />,
    )
    fireEvent.click(screen.getByRole('button', { name: '在群聊中回复' }))
    const chatInput = screen.getByPlaceholderText(/补充回复说明/) as HTMLTextAreaElement
    fireEvent.change(chatInput, { target: { value: '群聊草稿不应丢失' } })
    fireEvent.click(screen.getByText('排查日志'))
    fireEvent.click(screen.getByText('群聊'))
    expect((screen.getByPlaceholderText(/补充回复说明/) as HTMLTextAreaElement).value).toBe(
      '群聊草稿不应丢失',
    )
  })

  it('拍板中心在 <=720px 手机竖屏下切换为竖屏拍板卡片流：不渲染表格、忠实呈现分歧与展开成员拍板', async () => {
    const originalMatchMedia = window.matchMedia
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: (query: string) => ({
        matches: query.includes('720px'),
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    })
    try {
      const redlineItem: WorkItem = {
        id: 't-mobile-redline',
        ticket_task_id: 't-mobile-redline',
        shortRef: 'T-MOB-1',
        title: '修改生产迁移脚本',
        repo: REPO_URL,
        repo_id: 'r1',
        repo_provider: 'github',
        item_type: 'ticket',
        status: 'WAITING_HUMAN',
        current_stage: 'land',
        decision_category: 'merge_pr.redline',
        pr_number: 701,
        pr_url: 'https://github.com/jionpz/keel/pull/701',
        updated_at: NOW_ISO,
        owner_decision_card: {
          dedup_key: 'redline-mob-1',
          repo_id: 'r1',
          root_cause: {
            reasons: ['命中受保护路径'],
            matched_files: ['migrations/099.sql'],
            matched_rules: ['migrations/**'],
          },
          primary_request_id: 'req-mob-1',
          primary_revision: 1,
          decision_key: 'merge_pr.redline',
          action_category: 'merge_pr.redline',
          fact: '命中 migrations/** 受保护路径',
          impact: { environment: 'prod', reversibility: 'hard', affected_resources: ['db'] },
          options: [
            { id: 'approve', text: '批准合并' },
            { id: 'reject', text: '拒绝并关闭 PR' },
          ],
          recommendation: {
            status: 'consensus',
            option_id: 'approve',
            option_text: '批准合并',
            summary: '1/1 项一致推荐批准合并',
            opinions: [
              {
                option_id: 'approve',
                option_text: '批准合并',
                task_ids: ['t-mobile-redline'],
                request_ids: ['req-mob-1'],
                rationales: ['已完成加审且 required checks 全绿'],
                summary: '批准合并（1 项）',
              },
            ],
            unrecommended_task_ids: [],
          },
          why_ai_cannot_proceed: '命中红线路径，需人工确认',
          affected_tasks: [
            {
              task_id: 't-mobile-redline',
              ticket_id: 'T-MOB-1',
              ticket_title: '修改生产迁移脚本',
              task_status: 'WAITING_HUMAN',
              request_id: 'req-mob-1',
              request_revision: 1,
              decision_key: 'merge_pr.redline',
              created_at: NOW_ISO,
              question: '是否合并红线 PR',
              pr_number: 701,
              pr_url: 'https://github.com/jionpz/keel/pull/701',
              head_sha: 'a'.repeat(40),
              recommended_option_id: 'approve',
              recommended_option_text: '批准合并',
              recommendation_source: 'tianwen_proposal',
              recommendation_rationale: '已完成加审且 required checks 全绿',
              why_ai_cannot_proceed: '命中红线路径，需人工确认',
            },
          ],
          suppressed_duplicate_count: 0,
          created_at: NOW_ISO,
        },
        raw: {},
      }

      const divergentCard: OwnerDecisionCard = {
        dedup_key: 'div-mob-group',
        repo_id: 'r1',
        root_cause: null,
        primary_request_id: 'req-div-1',
        primary_revision: 1,
        decision_key: 'design.choice',
        action_category: 'design',
        fact: '两项任务对缓存策略存在分歧',
        impact: { environment: 'dev', reversibility: 'reversible', affected_resources: ['cache'] },
        options: [
          { id: 'opt_a', text: '方案 A' },
          { id: 'opt_b', text: '方案 B' },
        ],
        recommendation: {
          status: 'divergent',
          option_id: null,
          option_text: null,
          summary: '成员建议存在分歧，请展开逐项确认',
          opinions: [
            {
              option_id: 'opt_a',
              option_text: '方案 A',
              task_ids: ['t-div-1'],
              request_ids: ['req-div-1'],
              rationales: ['更简单'],
              summary: '方案 A（1 项）',
            },
            {
              option_id: 'opt_b',
              option_text: '方案 B',
              task_ids: ['t-div-2'],
              request_ids: ['req-div-2'],
              rationales: ['低延迟'],
              summary: '方案 B（1 项）',
            },
          ],
          unrecommended_task_ids: [],
        },
        why_ai_cannot_proceed: '业务权衡需人工拍板',
        affected_tasks: [
          {
            task_id: 't-div-1',
            ticket_id: 'T-DIV-1',
            ticket_title: '缓存方案任务 1',
            task_status: 'WAITING_HUMAN',
            request_id: 'req-div-1',
            request_revision: 1,
            decision_key: 'design.choice',
            created_at: NOW_ISO,
            question: '选 A 还是 B',
            pr_number: null,
            pr_url: null,
            head_sha: null,
            recommended_option_id: 'opt_a',
            recommended_option_text: '方案 A',
            recommendation_source: 'tianwen_proposal',
            recommendation_rationale: '更简单',
            why_ai_cannot_proceed: '业务权衡需人工拍板',
          },
          {
            task_id: 't-div-2',
            ticket_id: 'T-DIV-2',
            ticket_title: '缓存方案任务 2',
            task_status: 'WAITING_HUMAN',
            request_id: 'req-div-2',
            request_revision: 1,
            decision_key: 'design.choice',
            created_at: NOW_ISO,
            question: '选 A 还是 B',
            pr_number: null,
            pr_url: null,
            head_sha: null,
            recommended_option_id: 'opt_b',
            recommended_option_text: '方案 B',
            recommendation_source: 'tianwen_proposal',
            recommendation_rationale: '低延迟',
            why_ai_cannot_proceed: '业务权衡需人工拍板',
          },
        ],
        suppressed_duplicate_count: 1,
        created_at: NOW_ISO,
      }
      const divItem1: WorkItem = {
        id: 't-div-1',
        ticket_task_id: 't-div-1',
        shortRef: 'T-DIV-1',
        title: '缓存方案任务 1',
        repo: REPO_URL,
        repo_id: 'r1',
        item_type: 'ticket',
        status: 'WAITING_HUMAN',
        updated_at: NOW_ISO,
        owner_decision_card: divergentCard,
        raw: {},
      }
      const divItem2: WorkItem = {
        id: 't-div-2',
        ticket_task_id: 't-div-2',
        shortRef: 'T-DIV-2',
        title: '缓存方案任务 2',
        repo: REPO_URL,
        repo_id: 'r1',
        item_type: 'ticket',
        status: 'WAITING_HUMAN',
        updated_at: NOW_ISO,
        owner_decision_card: divergentCard,
        raw: {},
      }

      const onSelectItem = vi.fn()
      render(
        <TriageInboxView
          items={[redlineItem, divItem1, divItem2]}
          meta={null}
          doctor={null}
          onSelectItem={onSelectItem}
          onOpenOverview={vi.fn()}
          onActionSuccess={vi.fn()}
        />,
      )

      const mobileList = screen.getByTestId('triage-mobile-list')
      expect(document.querySelector('table')).toBeNull()

      const redlineCard = within(mobileList).getByTestId('triage-row-T-MOB-1')
      expect(redlineCard.textContent).toContain('修改生产迁移脚本')
      expect(redlineCard.textContent).not.toContain('migrations/**')
      fireEvent.click(within(redlineCard).getByRole('button', { name: /审阅红线并拍板/ }))
      expect(onSelectItem).toHaveBeenCalledWith(redlineItem)

      const groupCard = within(mobileList).getByTestId('triage-decision-group')
      expect(groupCard.textContent).toContain('建议存在分歧')
      expect(groupCard.textContent).not.toContain('一致建议')
      fireEvent.click(within(groupCard).getByRole('button', { name: /展开 2 项/ }))
      const member2 = within(groupCard).getByTestId('triage-row-T-DIV-2')
      expect(member2.textContent).toContain('天问推荐')
      expect(member2.textContent).toContain('方案 B')
      fireEvent.click(within(member2).getByRole('button', { name: /立即处理/ }))
      expect(onSelectItem).toHaveBeenCalledWith(divItem2)
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        value: originalMatchMedia,
      })
    }
  })
})
