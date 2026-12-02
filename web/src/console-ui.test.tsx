// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { App } from './App.js'
import type {
  LegacyTaskDetailResponse,
  TicketDetailResponse,
  TicketStageRecord,
  WorkflowDetailResponse,
  WorkflowNodeSummary,
  WorkflowRecord,
} from './types.js'
import {
  buildLegacyTaskViewModel,
  buildTicketViewModel,
  buildWorkflowFallbackViewModel,
  collapseTimelineProgress,
  groupTimelineByDay,
} from './utils/detailViewModel.js'
import {
  overviewPeriodLabel,
  periodCardTitle,
  periodTrendTitle,
  type StatsDay,
  sliceStatsForPeriod,
} from './utils/overviewStats.js'
import { antdTagColor, humanStatusLabel, statusToneOf } from './utils/statusText.js'
import { describeTimelineEvent, mergeAttemptStarts } from './utils/timelineFacts.js'
import {
  completionTargetLabel,
  dependencyLabels,
  nodeStageReceipt,
  summarizeEvidence,
  summarizeEvidenceByNode,
  workflowOptionLabel,
  workflowShortTitle,
  workflowStageLabel,
} from './utils/workflowView.js'
import {
  groupByRepo,
  groupWorkItems,
  projectGroupOf,
  recordKind,
  recordNeedsHuman,
  workItems,
} from './utils/workItems.js'

beforeAll(() => {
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
  vi.restoreAllMocks()
  window.location.hash = ''
})

function makeDoneTicket(withPr: boolean): TicketDetailResponse {
  return {
    projection: 'jstack-managed-v1',
    ticket: {
      id: 't-terminal',
      repo_id: 'r1',
      package_digest: 'a'.repeat(64),
      ticket_id: 'keel-180',
      ticket_title: '控制台收口',
      baseline_commit: '75c5fd2',
      worktree_path: '/tmp/wt',
      current_stage: 'land',
      status: 'DONE',
      completion_target: 'pr_ready',
      attempts: 3,
      max_attempts: 10,
      rework_count: 1,
      pending_decision_id: null,
      pending_decision_revision: null,
      last_error: null,
      handoff: null,
      created_at: '2026-11-28T09:00:00Z',
      updated_at: '2026-11-28T10:00:00Z',
      repo: 'https://github.com/jionpz/keel.git',
      repo_provider: 'github',
    },
    node: {
      node_key: 'terminal',
      external_issue: 'jionpz/keel#180',
      acceptance: ['控制台收口'],
    },
    siblings: [],
    stages: [],
    events: [],
    decisions: [],
    proposals: [],
    resolutions: [],
    actions: [],
    checkTargets: withPr
      ? [
          {
            id: 'chk-terminal',
            pr_number: 188,
            pr_url: 'https://github.com/jionpz/keel/pull/188',
            base_branch: 'main',
            head_branch: 'feat/console-react-antd-spa',
            head_sha: 'df5d875',
            required_checks: ['ci/test'],
            status: 'READY',
            attempts: 1,
            last_observed_at: '2026-11-28T10:00:00Z',
            last_error: null,
            updated_at: '2026-11-28T10:00:00Z',
          },
        ]
      : [],
    evidence: [],
  }
}

function stageRecord(
  overrides: Partial<TicketStageRecord> & Pick<TicketStageRecord, 'stage'>,
): TicketStageRecord {
  return {
    id: `s-${overrides.stage}`,
    task_id: 't-terminal',
    attempt: 1,
    status: 'SUCCEEDED',
    baseline_commit: '75c5fd2',
    input_commit: '75c5fd2',
    output_commit: '384bddb',
    result: null,
    evidence: null,
    usage: null,
    error: null,
    started_at: '2026-11-28T09:30:00Z',
    ended_at: '2026-11-28T09:40:00Z',
    ...overrides,
  }
}

function stubConsoleForTicket(detail: TicketDetailResponse) {
  const metaTag = document.createElement('meta')
  metaTag.name = 'keel-console-token'
  metaTag.content = 'ui-test-token'
  document.head.appendChild(metaTag)

  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = String(input)
    const okJson = (data: unknown) =>
      new Response(JSON.stringify(data), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    if (url === '/api/meta') {
      return okJson({
        statuses: { stage: [], gate: [], terminal: [] },
        statusLabels: {},
        eventLabels: {},
        managedStatusLabels: { DONE: '已完成' },
        managedStageLabels: { land: '交付' },
        managedEventLabels: {},
        mainPath: [],
        transitions: [],
      })
    }
    if (url === '/api/tasks') {
      return okJson({
        tasks: [],
        repos: [
          {
            id: 'r1',
            provider: 'github',
            repo: 'https://github.com/jionpz/keel.git',
            default_branch: 'main',
          },
        ],
      })
    }
    if (url === '/api/workflows') {
      return okJson({
        workflows: [
          {
            id: 'wf-terminal',
            repo: 'https://github.com/jionpz/keel.git',
            repo_provider: 'github',
            status: 'DONE',
            waiting_human: 0,
            node_count: 1,
            run_count: 2,
            tickets: [
              {
                node_key: 'terminal',
                ticket_task_id: detail.ticket.id,
                ticket_id: detail.ticket.ticket_id,
                external_issue: 'jionpz/keel#180',
                ticket_title: detail.ticket.ticket_title,
                ticket_status: 'DONE',
                current_stage: 'land',
                activity_at: '2026-11-28T10:00:00Z',
              },
            ],
          },
        ],
      })
    }
    if (url === `/api/tickets/${detail.ticket.id}`) return okJson(detail)
    return okJson({})
  })

  return () => metaTag.remove()
}

describe('WorkItem 投影与项目分组（ADR-0013）', () => {
  it('零 ticket workflow 保留规划项，有 ticket 后展开真实 ticket', () => {
    const repo = 'https://github.com/jionpz/keel.git'
    const items = workItems(
      [],
      [
        {
          id: 'wf-plan',
          repo,
          status: 'ROUTING',
          request: '规划中的流程',
          updated_at: '2026-11-28T09:00:00Z',
        },
        {
          id: 'wf-active',
          repo,
          status: 'READY',
          updated_at: '2026-11-28T10:00:00Z',
          tickets: [
            {
              ticket_task_id: 't-173',
              ticket_id: 'keel-173',
              external_issue: 'jionpz/keel#173',
              ticket_title: '验证恢复',
              ticket_status: 'RUNNING',
              current_stage: 'verify',
              activity_at: '2026-11-28T10:10:00Z',
            },
          ],
        },
      ],
    )
    expect(items.map((i) => i.item_type)).toEqual(['ticket', 'workflow'])
    expect(items[0]?.shortRef).toBe('#173')
  })

  it('区分天问 PROCESSING 与 WAITING_HUMAN 人工待办计数', () => {
    const repo = 'https://github.com/jionpz/keel.git'
    const items = workItems(
      [{ id: 'legacy-1', title: '人工复核', status: 'S-HUMAN_REVIEW', repo }],
      [
        {
          id: 'wf-1',
          repo,
          status: 'WAITING_HUMAN',
          node_count: 2,
          run_count: 3,
          tickets: [
            {
              ticket_task_id: 't-1',
              ticket_id: 'T-1',
              ticket_status: 'WAITING_HUMAN',
              decision_status: 'PROCESSING',
            },
            {
              ticket_task_id: 't-2',
              ticket_id: 'T-2',
              ticket_status: 'WAITING_HUMAN',
              decision_status: 'WAITING_HUMAN',
            },
          ],
        },
      ],
    )
    const first = items[0]
    const tianwen = items.find((i) => i.id === 't-1')
    const human = items.find((i) => i.id === 't-2')
    if (!first || !tianwen || !human) throw new Error('缺少测试工作项')
    expect(recordNeedsHuman(first)).toBe(true)
    expect(recordNeedsHuman(tianwen)).toBe(false)
    expect(recordKind(tianwen)).toBe('stage')
    expect(projectGroupOf(tianwen)).toBe('stage')
    expect(recordNeedsHuman(human)).toBe(true)
    expect(projectGroupOf(human)).toBe('needs')

    const projects = groupByRepo(items, [
      { id: 'r1', provider: 'github', repo },
      { id: 'r2', provider: 'github', repo: 'https://github.com/jionpz/empty.git' },
    ])
    expect(projects).toHaveLength(2)
    expect(projects[0]?.needsYou).toBe(2)
    expect(projects[1]?.items).toEqual([])
  })
})

describe('Issue 组投影（展示层归组）', () => {
  it('同一 issue 的 ticket 与历史 workflow 归为一组，主对象优先 ticket', () => {
    const repo = 'https://github.com/jionpz/keel.git'
    const items = workItems(
      [],
      [
        {
          id: 'wf-current',
          repo,
          status: 'DONE',
          external_issue: 'jionpz/keel#135',
          updated_at: '2026-11-18T04:34:55Z',
          tickets: [
            {
              ticket_task_id: 't-135',
              ticket_id: 'keel-135',
              external_issue: 'jionpz/keel#135',
              ticket_title: 'PR 标题按仓库规范生成',
              ticket_status: 'DONE',
              activity_at: '2026-11-18T04:34:55Z',
            },
          ],
        },
        {
          id: 'wf-old-1',
          repo,
          status: 'CANCELLED',
          external_issue: 'jionpz/keel#135',
          request: '旧运行一',
          updated_at: '2026-11-17T22:02:25Z',
        },
        {
          id: 'wf-old-2',
          repo,
          status: 'CANCELLED',
          external_issue: 'jionpz/keel#135',
          request: '旧运行二',
          updated_at: '2026-11-16T12:00:00Z',
        },
      ],
    )

    const groups = groupWorkItems(items)
    expect(groups).toHaveLength(1)
    expect(groups[0]?.shortRef).toBe('#135')
    expect(groups[0]?.children.map((i) => i.item_type)).toEqual(['ticket', 'workflow', 'workflow'])
    expect(groups[0]?.primary.id).toBe('t-135')
  })
})

describe('Ticket 视图模型映射', () => {
  it('把 stage、事件、依赖关系与关联 PR 映射到三栏工作台模型', () => {
    const detail: TicketDetailResponse = {
      projection: 'jstack-managed-v1',
      ticket: {
        id: 't-173',
        repo_id: 'r1',
        package_digest: 'a'.repeat(64),
        ticket_id: 'keel-173',
        ticket_title: '验证恢复',
        baseline_commit: '1234567890',
        worktree_path: '/tmp/wt',
        current_stage: 'verify',
        status: 'RUNNING',
        completion_target: 'pr_ready',
        attempts: 1,
        max_attempts: 10,
        rework_count: 0,
        pending_decision_id: null,
        pending_decision_revision: null,
        last_error: null,
        handoff: null,
        created_at: '2026-11-28T10:00:00Z',
        updated_at: '2026-11-28T10:10:00Z',
        repo: 'https://github.com/jionpz/keel.git',
        repo_provider: 'github',
      },
      node: {
        node_key: 'verify-recovery',
        external_issue: 'jionpz/keel#173',
        depends_on: ['recovery-policy'],
        acceptance: ['确认环境故障不会占用代码返工次数'],
      },
      siblings: [
        {
          node_key: 'recovery-policy',
          ticket_id: 'keel-169',
          external_issue: 'jionpz/keel#169',
          ticket_task_id: 't-169',
        },
        {
          node_key: 'verify-recovery',
          ticket_id: 'keel-173',
          external_issue: 'jionpz/keel#173',
          ticket_task_id: 't-173',
        },
      ],
      stages: [
        {
          id: 's1',
          task_id: 't-173',
          stage: 'execute',
          attempt: 1,
          status: 'SUCCEEDED',
          baseline_commit: '1234567890',
          input_commit: '1234567890',
          output_commit: '8fa04df123456',
          result: { summary: '已提交回归用例' },
          evidence: null,
          usage: null,
          error: null,
          started_at: '2026-11-28T10:05:00Z',
          ended_at: '2026-11-28T10:06:00Z',
        },
        {
          id: 's2',
          task_id: 't-173',
          stage: 'verify',
          attempt: 1,
          status: 'RUNNING',
          baseline_commit: '1234567890',
          input_commit: '8fa04df123456',
          output_commit: null,
          result: null,
          evidence: null,
          usage: null,
          error: null,
          started_at: '2026-11-28T10:07:00Z',
          ended_at: null,
        },
      ],
      events: [
        {
          seq: 1,
          task_id: 't-173',
          type: 'ManagedTicketStageCompleted',
          payload: { stage: 'execute', nextStage: 'verify' },
          occurred_at: '2026-11-28T10:06:18Z',
        },
        {
          seq: 2,
          task_id: 't-173',
          type: 'ManagedTicketProgress',
          payload: { stage: 'verify', message: '第 3 项运行中。' },
          occurred_at: '2026-11-28T10:09:58Z',
        },
      ],
      decisions: [],
      proposals: [],
      resolutions: [],
      actions: [],
      checkTargets: [
        {
          id: 'chk-1',
          pr_number: 173,
          pr_url: 'https://github.com/jionpz/keel/pull/173',
          base_branch: 'main',
          head_branch: 'ai/t-173',
          head_sha: '8fa04df123456',
          required_checks: ['ci/test'],
          status: 'CHECKING',
          attempts: 1,
          last_observed_at: '2026-11-28T10:10:00Z',
          last_error: null,
          updated_at: '2026-11-28T10:10:00Z',
        },
      ],
      evidence: [],
    }

    const vm = buildTicketViewModel(detail, null, Date.parse('2026-11-28T10:10:10Z'))
    expect(vm.title).toBe('#173 验证恢复')
    expect(vm.steps.find((s) => s.key === 'execute')?.status).toBe('done')
    expect(vm.steps.find((s) => s.key === 'verify')?.status).toBe('active')
    expect(vm.relations[0]?.label).toContain('#173 依赖 #169')
    expect(vm.prs[0]?.title).toBe('PR #173')
    expect(vm.inspector.headerTitle).toBe('进展与下一步')
    expect(vm.inspector.candidateCommit).toBe('8fa04df')
    expect(vm.inspector.latestToolEvent).toBe('第 3 项运行中。')
    expect(vm.timeline).toHaveLength(2)
  })

  it('阶段收据进入阶段卡与时间线；claim 缺失时只给事实，不伪造结论', () => {
    const base = makeDoneTicket(false)
    const now = Date.parse('2026-11-28T10:10:10Z')

    const withClaim: TicketDetailResponse = {
      ...base,
      stages: [
        stageRecord({
          stage: 'land',
          result: {
            summary: '在分支 ai/t-terminal 上完成 land 阶段的本地部分，HEAD=384bddb。',
            claim: '交付控制台阶段收据，保留分支回滚点',
          },
        }),
      ],
    }
    const vm = buildTicketViewModel(withClaim, null, now)
    const landEntry = vm.timeline.find((entry) => entry.stageReceipt?.stage === 'land')
    expect(landEntry?.stageReceipt?.claim).toBe('交付控制台阶段收据，保留分支回滚点')
    expect(vm.steps.find((step) => step.key === 'land')?.status).toBe('done')
    expect(vm.inspector).not.toHaveProperty('stageHeadline')

    const withoutClaim: TicketDetailResponse = {
      ...base,
      stages: [
        stageRecord({
          stage: 'land',
          result: { summary: '在分支 ai/t-terminal 上完成 land 阶段的本地部分，HEAD=384bddb。' },
        }),
      ],
    }
    const fallback = buildTicketViewModel(withoutClaim, null, now)
    const fallbackEntry = fallback.timeline.find((entry) => entry.stageReceipt?.stage === 'land')
    expect(fallbackEntry?.stageReceipt?.claim).toBeNull()
    expect(fallbackEntry?.stageReceipt?.title).toBe('交付 · 已完成（第 1 次尝试）')
  })

  it('四阶段取最新尝试收据，返工与失败由 status/facts 优先', () => {
    const base = makeDoneTicket(false)
    const now = Date.parse('2026-11-28T10:10:10Z')
    const longClaim = '长'.repeat(200)

    const detail: TicketDetailResponse = {
      ...base,
      stages: [
        stageRecord({
          id: 'exec-1',
          stage: 'execute',
          attempt: 1,
          result: { claim: '第一版实现' },
        }),
        stageRecord({
          id: 'exec-2',
          stage: 'execute',
          attempt: 2,
          result: { claim: '第二版实现' },
        }),
        stageRecord({
          id: 'review-3',
          stage: 'review',
          attempt: 3,
          status: 'REWORK',
          result: {
            claim: '评审要求补充边界说明',
            review: {
              reviewed_commit: '384bddb',
              diff_digest: 'a'.repeat(64),
              findings: [
                { id: 'f1', severity: 'high', summary: '一', disposition: 'open', reason: 'x' },
                { id: 'f2', severity: 'low', summary: '二', disposition: 'open', reason: 'y' },
              ],
            },
          },
        }),
        stageRecord({
          id: 'land-4',
          stage: 'land',
          attempt: 4,
          status: 'FAILED',
          error: 'LAND_BRANCH_MISSING',
          result: { claim: longClaim },
        }),
      ],
    }
    const vm = buildTicketViewModel(detail, null, now)
    const receipts = vm.timeline
      .map((entry) => entry.stageReceipt)
      .filter((receipt): receipt is NonNullable<typeof receipt> => receipt !== null)
    expect(receipts.filter((receipt) => receipt.stage === 'execute').at(-1)?.claim).toBe(
      '第二版实现',
    )
    expect(receipts.filter((receipt) => receipt.stage === 'review').at(-1)?.claim).toBe(
      '评审要求补充边界说明',
    )
    expect(receipts.filter((receipt) => receipt.stage === 'review').at(-1)?.facts).toContainEqual({
      label: '评审',
      value: '2 条 open finding',
    })
    const failedLand = receipts.find((receipt) => receipt.stage === 'land')
    expect(failedLand?.claim).toBe(`${'长'.repeat(157)}…`)
    expect(failedLand?.status).toBe('FAILED')
    expect(failedLand?.facts).toContainEqual({
      label: '错误',
      value: 'LAND_BRANCH_MISSING',
    })

    const failed: TicketDetailResponse = {
      ...base,
      stages: [
        stageRecord({
          stage: 'land',
          status: 'FAILED',
          error: 'LAND_BRANCH_MISSING',
          result: null,
        }),
      ],
    }
    const failedVm = buildTicketViewModel(failed, null, now)
    const failedEntry = failedVm.timeline.find((entry) => entry.stageReceipt?.stage === 'land')
    expect(failedEntry?.stageReceipt?.facts).toContainEqual({
      label: '错误',
      value: 'LAND_BRANCH_MISSING',
    })
    expect(failedVm.inspector).not.toHaveProperty('stageHeadline')
  })
})

describe('状态三段式与终态语义', () => {
  const ticketBase: TicketDetailResponse = {
    projection: 'jstack-managed-v1',
    ticket: {
      id: 't-135',
      repo_id: 'r1',
      package_digest: 'a'.repeat(64),
      ticket_id: 'keel-135',
      ticket_title: 'PR 标题按仓库规范生成',
      baseline_commit: '75c5fd2',
      worktree_path: '/tmp/wt',
      current_stage: 'land',
      status: 'DONE',
      completion_target: 'pr_ready',
      attempts: 11,
      max_attempts: 30,
      rework_count: 2,
      pending_decision_id: null,
      pending_decision_revision: null,
      last_error: null,
      handoff: null,
      created_at: '2026-11-18T03:00:00Z',
      updated_at: '2026-11-18T04:34:55Z',
      repo: 'https://github.com/jionpz/keel.git',
      repo_provider: 'github',
    },
    node: null,
    siblings: [],
    stages: [],
    events: [],
    decisions: [],
    proposals: [],
    resolutions: [],
    actions: [],
    checkTargets: [],
    evidence: [],
  }

  it('ticket 三段式：总状态 / 当前阶段 / 第 11 次尝试（上限 30）/ 返工次数', () => {
    const vm = buildTicketViewModel(ticketBase, null, Date.parse('2026-11-18T05:00:00Z'))
    expect(vm.statusLabel).toBe('已完成')
    expect(vm.phaseLabel).toBe('结束于 交付')
    expect(vm.attemptLabel).toBe('第 11 次尝试（上限 30）')
    expect(vm.reworkLabel).toBe('返工 2 次')
    expect(vm.subtitle).toBe('工作项编号 keel-135')
    expect(vm.subtitle).not.toContain('尝试 11/30')
    expect(vm.steps.some((step) => step.status === 'active')).toBe(false)
  })

  it('S-ABANDONED 停在终止阶段，不把交付标成进行中，也不暴露内部状态码', () => {
    const detail: LegacyTaskDetailResponse = {
      task: {
        id: 'task-abandoned',
        title: '澄清超时',
        status: 'S-ABANDONED',
        control_mode: 'auto',
        repo: 'https://github.com/jionpz/keel.git',
      },
      runs: [],
      events: [],
      artifacts: [],
      feedbacks: [],
      timers: [],
    }
    const vm = buildLegacyTaskViewModel(detail, null, Date.parse('2026-11-18T05:00:00Z'))
    expect(vm.statusLabel).toBe('已放弃')
    expect(vm.phaseLabel).toBe('结束于 需求')
    expect(vm.modeLabel).toBe('执行模式：自动')
    expect(vm.subtitle).toBe('旧版任务')
    expect(vm.steps.some((step) => step.status === 'active')).toBe(false)
    expect(vm.steps.find((step) => step.key === 'ms-0')?.status).toBe('failed')
    expect(vm.inspector.headerTitle).toBe('进展与下一步')
    expect(vm.inspector.nextStep.kind).toBe('cancelled')
  })

  it('CANCELLED workflow 不显示 projection 内部字段，也不留 active 阶段', () => {
    const detail: WorkflowDetailResponse = {
      projection: 'jstack-managed-v1',
      workflow: {
        id: 'wf-cancelled',
        repo: 'https://github.com/jionpz/keel.git',
        status: 'CANCELLED',
        request: '旧运行',
        current_graph_version: 1,
        baseline_commit: '6047e992',
        run_count: 2,
        last_error: 'CANCELLED: 旧图保留',
      },
      graph: { version: 1, status: 'COMMITTED' },
      nodes: [],
      evidence: [],
    }
    const vm = buildWorkflowFallbackViewModel(detail, null)
    expect(vm.statusLabel).toBe('已取消')
    expect(vm.subtitle).toBe('基线 6047e99')
    expect(vm.subtitle).not.toContain('projection=')
    expect(vm.inspector.currentActionText).toBe('已取消：旧图保留')
    expect(vm.inspector.currentActionText).not.toContain('CANCELLED:')
    expect(vm.steps.some((step) => step.status === 'active')).toBe(false)
    expect(vm.steps.find((step) => step.key === 'tickets')?.status).toBe('failed')
  })
})

function makeStatsDays(): StatsDay[] {
  return Array.from({ length: 14 }, (_, i) => ({
    date: `2026-11-${String(15 + i).padStart(2, '0')}`,
    runs: i + 1,
    runs_ok: i + 1,
    runs_failed: 0,
    cost_usd: '0.10',
    tasks_done: i % 2 === 0 ? 1 : 0,
    tasks_failed: 0,
    issues_solved: 0,
  }))
}

describe('总览周期口径', () => {
  const days = makeStatsDays()

  it('四个周期切片与标题保持一致', () => {
    expect(sliceStatsForPeriod(days, '14d').runs).toBe(105)
    expect(sliceStatsForPeriod(days, '7d').runs).toBe(77)
    expect(sliceStatsForPeriod(days, 'today').runs).toBe(14)
    expect(sliceStatsForPeriod(days, 'yesterday').runs).toBe(13)
    expect(periodCardTitle('runs', '14d')).toBe('近 14 天旧版任务执行轮次')
    expect(periodCardTitle('done', 'yesterday')).toBe('昨日完成任务')
    expect(periodTrendTitle('today')).toBe('今日执行趋势')
    expect(overviewPeriodLabel('7d')).toBe('近 7 天')
  })

  it('App 切换周期时卡片标题、数值与图表标题同步', async () => {
    window.location.hash = '#mode=overview'
    const metaTag = document.createElement('meta')
    metaTag.name = 'keel-console-token'
    metaTag.content = 'ui-test-token'
    document.head.appendChild(metaTag)

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input)
      const okJson = (data: unknown) =>
        new Response(JSON.stringify(data), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      if (url === '/api/meta') {
        return okJson({
          statuses: { stage: [], gate: [], terminal: [] },
          statusLabels: {},
          eventLabels: {},
          managedStatusLabels: {},
          managedStageLabels: {},
          managedEventLabels: {},
          mainPath: [],
          transitions: [],
        })
      }
      if (url === '/api/tasks') {
        return okJson({
          tasks: [],
          repos: [
            {
              id: 'r1',
              provider: 'github',
              repo: 'https://github.com/jionpz/keel.git',
              default_branch: 'main',
            },
          ],
        })
      }
      if (url === '/api/workflows') {
        return okJson({
          workflows: [
            {
              id: 'wf-overview',
              repo: 'https://github.com/jionpz/keel.git',
              repo_provider: 'github',
              status: 'DONE',
              node_count: 1,
              run_count: 1,
              tickets: [
                {
                  node_key: 'overview',
                  ticket_task_id: 't-overview',
                  ticket_id: 'keel-185',
                  external_issue: 'jionpz/keel#185',
                  ticket_title: '总览周期口径',
                  ticket_status: 'DONE',
                  current_stage: 'land',
                },
              ],
            },
          ],
        })
      }
      if (url === '/api/stats') {
        return okJson({
          days,
          totals: { tasks: 14, tasks_done: 7, runs: 105, cost_usd: '1.40' },
          generated_at: '2026-11-28T10:00:00Z',
        })
      }
      return okJson({})
    })

    render(<App />)
    await waitFor(() => {
      expect(screen.getByText('运行总览')).toBeTruthy()
    })
    expect(screen.getByText(/近 14 天旧版任务执行轮次/)).toBeTruthy()
    expect(screen.getByText('105')).toBeTruthy()
    expect(screen.getByText('近 14 天执行趋势')).toBeTruthy()

    fireEvent.click(screen.getByText('昨天'))
    await waitFor(() => {
      expect(screen.getByText(/昨日旧版任务执行轮次/)).toBeTruthy()
    })
    expect(screen.getByText('13')).toBeTruthy()
    expect(screen.getByText('昨日执行趋势')).toBeTruthy()

    fireEvent.click(screen.getByText('近 7 天'))
    await waitFor(() => {
      expect(screen.getByText(/近 7 天旧版任务执行轮次/)).toBeTruthy()
    })
    expect(screen.getByText('77')).toBeTruthy()
    expect(screen.getByText('近 7 天执行趋势')).toBeTruthy()
    expect(screen.getByText(/累计 1 项/)).toBeTruthy()
    metaTag.remove()
  })
})

describe('右栏状态与下一步', () => {
  it('DONE 无 PR 时给出下一步卡片，不再渲染输入框', () => {
    const vm = buildTicketViewModel(makeDoneTicket(false), null, Date.parse('2026-11-28T10:00:00Z'))
    expect(vm.inspector.headerTitle).toBe('进展与下一步')
    expect(vm.inspector.nextStep.kind).toBe('done_no_pr')
    expect(vm.inspector.nextStep.title).toBe('已完成，PR 尚未创建')
    expect(vm.inspector.nextStep.href).toBeNull()
    expect(vm.inspector.latestEventId).toBeNull()
  })

  it('DONE 有 PR 时给出可跳转的 PR 链接', () => {
    const vm = buildTicketViewModel(makeDoneTicket(true), null, Date.parse('2026-11-28T10:00:00Z'))
    expect(vm.inspector.nextStep.kind).toBe('done_with_pr')
    expect(vm.inspector.nextStep.title).toBe('已完成，PR 已创建')
    expect(vm.inspector.nextStep.href).toBe('https://github.com/jionpz/keel/pull/188')
    expect(vm.inspector.nextStep.linkLabel).toBe('打开 PR')
    expect(vm.inspector.nextStep.detail).toContain('CI 检查已通过')
  })

  it('App 终态无 PR：显示下一步且没有 textarea / 发送按钮', async () => {
    const cleanup = stubConsoleForTicket(makeDoneTicket(false))
    render(<App />)
    await waitFor(() => {
      expect(screen.getByText('团队动态')).toBeTruthy()
    })
    expect(screen.getByText('已完成，PR 尚未创建')).toBeTruthy()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('button', { name: '发送' })).toBeNull()
    cleanup()
  })

  it('App 终态有 PR：显示 PR 链接且没有 textarea', async () => {
    const cleanup = stubConsoleForTicket(makeDoneTicket(true))
    render(<App />)
    await waitFor(() => {
      expect(screen.getByText('团队动态')).toBeTruthy()
    })
    expect(screen.getByText('已完成，PR 已创建')).toBeTruthy()
    const link = screen.getByRole('link', { name: '打开 PR' })
    expect(link.getAttribute('href')).toBe('https://github.com/jionpz/keel/pull/188')
    expect(screen.queryByRole('textbox')).toBeNull()
    cleanup()
  })

  it('App 只在阶段卡展示 claim，不在步进条与右栏重复全文', async () => {
    const claim = '交付控制台阶段收据，保留分支回滚点'
    const cleanup = stubConsoleForTicket({
      ...makeDoneTicket(false),
      stages: [
        stageRecord({
          stage: 'land',
          result: {
            summary: '在分支 ai/t-terminal 上完成 land 阶段的本地部分，HEAD=384bddb。',
            claim,
          },
        }),
      ],
    })
    render(<App />)
    await waitFor(() => {
      expect(screen.getByText('团队动态')).toBeTruthy()
    })
    expect(screen.getAllByText(claim)).toHaveLength(1)
    expect(screen.getByText('执行者说明')).toBeTruthy()
    expect(screen.getByText('下一步 · 等待工作流归档')).toBeTruthy()
    expect(screen.queryByText('当前阶段摘要')).toBeNull()
    cleanup()
  })
})

describe('时间线聚合与日期分组', () => {
  function progressEntry(index: number, stageId?: string) {
    return {
      id: `p-${index}`,
      timeIso: new Date(Date.UTC(2026, 10, 18, 3, 24, 0) + index * 1000).toISOString(),
      actorName: '工具事件',
      actorKind: 'tool' as const,
      tagLabel: '工具',
      summary: `进展 ${index}`,
      isToolEvent: true,
      rawType: 'ManagedTicketProgress',
      payload: {
        stage: 'execute',
        ...(stageId ? { stageId } : {}),
        attempt: 1,
        message: `心跳 ${index}`,
      },
    }
  }

  it('309 条同 stageId 心跳合并为一个运行块，有文字时保留可读消息', () => {
    const raw = Array.from({ length: 309 }, (_, i) => progressEntry(i, 'stage-execute-1'))
    const collapsed = collapseTimelineProgress(raw)
    expect(collapsed).toHaveLength(1)
    expect(collapsed[0]?.run?.count).toBe(309)
    expect(collapsed[0]?.run?.messages).toHaveLength(309)
    expect(collapsed[0]?.run?.readableMessages).toHaveLength(309)
    expect(collapsed[0]?.summary).toBe('开发执行 · 5m 8s · 309 条进展')
    expect(collapsed[0]?.run?.firstIso).toBe(raw[0]?.timeIso)
    expect(collapsed[0]?.run?.lastIso).toBe(raw[308]?.timeIso)
  })

  it('纯心跳没有可读消息时不产生可展开消息', () => {
    const raw = Array.from({ length: 3 }, (_, i) => {
      const entry = progressEntry(i, 'stage-execute-1')
      return {
        ...entry,
        payload: { ...entry.payload, message: undefined },
      }
    })
    const collapsed = collapseTimelineProgress(raw)
    expect(collapsed[0]?.run?.readableMessages).toHaveLength(0)
    expect(collapsed[0]?.run?.messages).toHaveLength(3)
    expect(collapsed[0]?.facts?.some((fact) => fact.value === '无，全部为运行信号')).toBe(true)
  })

  it('没有 stageId 的进展信号降级为单条，不被误合并', () => {
    const raw = [progressEntry(0), progressEntry(1), progressEntry(2)]
    expect(collapseTimelineProgress(raw)).toHaveLength(3)
  })

  it('跨日期事件按本地日期分组', () => {
    const entries = [
      { ...progressEntry(0), timeIso: '2026-11-18T10:00:00' },
      { ...progressEntry(1), timeIso: '2026-11-17T10:00:00' },
      { ...progressEntry(2), timeIso: '2026-11-18T11:00:00' },
    ]
    const groups = groupTimelineByDay(entries)
    expect(groups).toHaveLength(2)
    const day17 = groups.find((group) => group.label.includes('11月17日'))
    const day18 = groups.find((group) => group.label.includes('11月18日'))
    expect(day17?.entries).toHaveLength(1)
    expect(day18?.entries).toHaveLength(2)
  })
})

describe('团队动态事实', () => {
  const stage: TicketStageRecord = {
    id: 'stage-execute-1',
    task_id: 't-1',
    stage: 'execute',
    attempt: 1,
    status: 'SUCCEEDED',
    baseline_commit: '278d92eba31b7b6b6bf75e61bdc68d22557f317f',
    input_commit: '278d92eba31b7b6b6bf75e61bdc68d22557f317f',
    output_commit: '04d44738ab704a0e27d8e4469f8006e3f5b1f3a6',
    result: {
      stage: 'execute',
      checks: [
        { passed: true, command: 'pnpm test', output_excerpt: '58 passed' },
        { passed: true, command: 'pnpm typecheck', output_excerpt: '无输出，exit 0' },
      ],
    },
    evidence: null,
    usage: { cost_usd: 0.0295, tokens_in: 78056, tokens_out: 16966 },
    error: null,
    started_at: '2026-11-18T03:39:43+08:00',
    ended_at: '2026-11-18T03:48:25+08:00',
  }

  it('绑定节点给出交付目标，技术详情把长 ID 和摘要缩写', () => {
    const repoId = 'c7928b16-befc-41b1-a6b1-dc80de22430b'
    const packageDigest = '633d769eacc6d21d9b7f83b3585f77a1357590db9a24c7bf48bcf3bc15c00749'
    const worktreePath = '/tmp/keel/keel-134-135-private-20261117/50465ec6-pr-description'
    const detail = describeTimelineEvent(
      'ManagedTicketBound',
      {
        ticketId: 't-1',
        repoId,
        packageDigest,
        baselineCommit: '278d92eba31b7b6b6bf75e61bdc68d22557f317f',
        completionTarget: 'branch_ready',
        worktreePath,
      },
      [],
    )
    expect(detail?.summary).toBe('执行环境已就绪')
    expect(detail?.facts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: '基线', value: '278d92e' }),
        expect.objectContaining({ label: '交付目标', value: '只交付分支' }),
        expect.objectContaining({ label: '工作区', value: '50465ec6-pr-description' }),
      ]),
    )
    expect(detail?.techFields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: '仓库 ID', value: 'c7928b16', title: repoId }),
        expect.objectContaining({ label: '包摘要', value: '633d769eacc6', title: packageDigest }),
        expect.objectContaining({
          label: '工作区',
          value: '50465ec6-pr-description',
          title: worktreePath,
        }),
      ]),
    )
  })

  it('阶段开始只给起点，不提前显示整个阶段耗时', () => {
    const detail = describeTimelineEvent(
      'ManagedTicketStageStarted',
      { stage: 'execute', stageId: stage.id, attempt: 1 },
      [stage],
    )
    expect(detail?.summary).toBe('开始开发 · 第 1 次尝试')
    expect(detail?.facts?.some((fact) => fact.label === '耗时')).toBe(false)
    expect(detail?.facts?.some((fact) => fact.label === '产出提交')).toBe(false)
    expect(detail?.facts).toEqual(
      expect.arrayContaining([expect.objectContaining({ label: '输入提交', value: '278d92e' })]),
    )
  })

  it('阶段完成给出耗时、产出提交与检查结果', () => {
    const detail = describeTimelineEvent(
      'ManagedTicketStageCompleted',
      {
        stage: 'execute',
        stageId: stage.id,
        outputCommit: stage.output_commit,
        nextStage: 'verify',
      },
      [stage],
    )
    expect(detail?.summary).toBe('开发完成 · 2/2 项检查通过')
    expect(detail?.checks).toHaveLength(2)
    expect(detail?.facts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: '耗时', value: '8m 42s' }),
        expect.objectContaining({ label: '产出提交', value: '04d4473' }),
        expect.objectContaining({ label: '下一步', value: '进入验证' }),
      ]),
    )
    expect(detail?.techFields?.find((field) => field.label === '产出提交')?.value).toBe('04d4473')
  })

  it('返工节点直接给出评审意见，技术详情不泄漏原始事件名到主行', () => {
    const detail = describeTimelineEvent(
      'ManagedTicketReworkRequested',
      {
        stage: 'review',
        reworkCount: 1,
        findings: ['第一项：文档与实现不一致。', '第二项：legacy 路径没有正文上限。'],
      },
      [],
    )
    expect(detail?.summary).toBe('评审打回 · 2 项问题')
    expect(detail?.findings).toEqual([
      '第一项：文档与实现不一致。',
      '第二项：legacy 路径没有正文上限。',
    ])
    expect(detail?.facts).toEqual(
      expect.arrayContaining([expect.objectContaining({ label: '返工', value: '第 1 次' })]),
    )
    expect(detail?.summary).not.toContain('ManagedTicket')
  })

  it('AttemptStarted 与同阶段同尝试的 StageStarted 合并，只保留阶段开始', () => {
    const entries = [
      {
        id: 'attempt',
        timeIso: '2026-11-18T03:39:43+08:00',
        actorName: '开发代理',
        actorKind: 'dev' as const,
        tagLabel: '发言',
        summary: '开始执行 开发（第 2 次尝试）。',
        isToolEvent: false,
        rawType: 'ManagedTicketAttemptStarted',
        payload: { stage: 'execute', attempt: 2 },
      },
      {
        id: 'stage',
        timeIso: '2026-11-18T03:39:43+08:00',
        actorName: '开发代理',
        actorKind: 'dev' as const,
        tagLabel: '发言',
        summary: '开发阶段开始',
        isToolEvent: false,
        rawType: 'ManagedTicketStageStarted',
        payload: { stage: 'execute', attempt: 2, stageId: 'stage-execute-2' },
      },
    ]
    expect(mergeAttemptStarts(entries).map((entry) => entry.id)).toEqual(['stage'])
  })
})

describe('工作流图谱可读性', () => {
  const workflows: WorkflowRecord[] = [
    {
      id: 'wf-1',
      external_issue: 'jionpz/keel#135',
      status: 'DONE',
      request: 'PR 标题按仓库规范生成，正文写清问题、根因、改动与验证，保持已有契约不变',
      updated_at: '2026-11-28T10:00:00Z',
      completion_target: 'pr_ready',
    },
    {
      id: 'wf-2',
      external_issue: 'jionpz/keel#134',
      status: 'CANCELLED',
      request: '按仓库配置提交身份与提交信息规范',
      updated_at: '2026-11-27T09:00:00Z',
    },
    {
      id: 'wf-3',
      external_issue: 'jionpz/keel#187',
      status: 'RUNNING',
      request: '右栏去重与下一步动作',
      updated_at: '2026-11-28T09:00:00Z',
    },
  ]

  const nodes: WorkflowNodeSummary[] = [
    {
      id: 'n-134',
      node_key: 'commit-identity',
      external_issue: 'jionpz/keel#134',
      ticket_id: 'keel-134',
      ticket_title: '提交身份',
      ticket_status: 'DONE',
      current_stage: 'execute',
      ticket_task_id: 't-134',
    },
    {
      id: 'n-135',
      node_key: 'pr-description',
      external_issue: 'jionpz/keel#135',
      ticket_id: 'keel-135',
      ticket_title: 'PR 标题',
      ticket_status: 'DONE',
      current_stage: 'land',
      depends_on: ['commit-identity'],
      ticket_task_id: null,
    },
  ]

  const evidence = [
    {
      id: 'e-1',
      stage: 'execute',
      status: 'VALID',
      input_commit: 'aaaaaaaaaaaa',
      target_digest: 'digest-1',
      created_at: '2026-11-28T10:00:00Z',
    },
    {
      id: 'e-2',
      stage: 'execute',
      status: 'INVALIDATED',
      input_commit: 'bbbbbbbbbbbb',
      target_digest: 'digest-2',
      created_at: '2026-11-28T10:05:00Z',
    },
    {
      id: 'e-3',
      stage: 'verify',
      status: 'VALID',
      input_commit: 'cccccccccccc',
      target_digest: 'digest-3',
      created_at: '2026-11-28T10:06:00Z',
    },
  ]

  it('选择器短标签、阶段中文名与可读依赖', () => {
    expect(workflowOptionLabel(workflows[0] as WorkflowRecord)).toContain('#135')
    expect(workflowOptionLabel(workflows[0] as WorkflowRecord)).toContain('已完成')
    expect(workflowOptionLabel(workflows[0] as WorkflowRecord)).toContain('11/28')
    expect(workflowOptionLabel(workflows[1] as WorkflowRecord)).toContain('#134')
    expect(workflowOptionLabel(workflows[2] as WorkflowRecord)).toContain('#187')
    expect(workflowShortTitle(workflows[0]?.request ?? '')).toHaveLength(18)
    expect(workflowStageLabel('execute')).toBe('开发')
    expect(workflowStageLabel('land')).toBe('交付')
    expect(workflowStageLabel('archive')).toBe('归档')
    expect(dependencyLabels(['commit-identity'], nodes)).toEqual(['#134'])
    expect(completionTargetLabel('branch_ready')).toBe('分支就绪')
    expect(completionTargetLabel('pr_ready')).toBe('PR 就绪')
  })

  it('证据按阶段汇总，只看人话状态与最近提交', () => {
    const summary = summarizeEvidence(evidence)
    expect(summary).toHaveLength(2)
    expect(summary[0]?.label).toBe('开发')
    expect(summary[0]?.valid).toBe(1)
    expect(summary[0]?.invalidated).toBe(1)
    expect(summary[0]?.latestCommit).toBe('bbbbbbbbbbbb')
    expect(summary[1]?.label).toBe('验证')
    expect(summary[0]?.items[0]?.statusLabel).toBe('有效')
  })

  it('证据按节点 + 阶段汇总，节点收据只取最新 VALID', () => {
    const evidenceWithNodes = [
      {
        id: 'e-1',
        node_id: 'n-134',
        stage: 'execute',
        status: 'INVALIDATED',
        created_at: '2026-11-28T10:05:00Z',
        input_commit: 'bbbbbbbbbbbb',
        result: { claim: '过期收据' },
      },
      {
        id: 'e-2',
        node_id: 'n-134',
        stage: 'execute',
        status: 'VALID',
        created_at: '2026-11-28T10:00:00Z',
        input_commit: 'aaaaaaaaaaaa',
        result: { claim: '实现提交身份规范，模型只写意图' },
      },
      {
        id: 'e-3',
        node_id: 'n-135',
        stage: 'verify',
        status: 'VALID',
        created_at: '2026-11-28T10:06:00Z',
        input_commit: 'cccccccccccc',
        result: {
          claim: '验证收据投影与窄屏布局',
          checks: [
            {
              command: 'pnpm test',
              exit_code: 0,
              passed: true,
              output_digest: 'd'.repeat(64),
              output_excerpt: 'ok',
            },
          ],
        },
      },
    ]

    const summary = summarizeEvidenceByNode(evidenceWithNodes, nodes)
    expect(summary).toHaveLength(2)
    expect(summary[0]?.nodeLabel).toBe('#134')
    expect(summary[0]?.receipt?.claim).toBe('实现提交身份规范，模型只写意图')
    expect(summary[1]?.nodeLabel).toBe('#135')
    expect(summary[1]?.receipt?.claim).toBe('验证收据投影与窄屏布局')
    expect(summary[1]?.receipt?.facts).toContainEqual({ label: '检查', value: '1/1 通过' })
    expect(nodeStageReceipt(nodes[0] as WorkflowNodeSummary, evidenceWithNodes)?.claim).toBe(
      '实现提交身份规范，模型只写意图',
    )
    expect(nodeStageReceipt(nodes[1] as WorkflowNodeSummary, evidenceWithNodes)?.claim).toBe(
      '验证收据投影与窄屏布局',
    )
  })

  it('App 工作流页：中文表头、短选择器与阶段证据', async () => {
    window.location.hash = '#mode=workflow&workflow=wf-1'
    const metaTag = document.createElement('meta')
    metaTag.name = 'keel-console-token'
    metaTag.content = 'ui-test-token'
    document.head.appendChild(metaTag)

    const detail: WorkflowDetailResponse = {
      projection: 'jstack-managed-v1',
      workflow: workflows[0] as WorkflowRecord,
      graph: { version: 1, status: 'COMMITTED', plan_digest: 'graph-digest' },
      nodes,
      evidence,
    }

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input)
      const okJson = (data: unknown) =>
        new Response(JSON.stringify(data), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      if (url === '/api/meta') {
        return okJson({
          statuses: { stage: [], gate: [], terminal: [] },
          statusLabels: {},
          eventLabels: {},
          managedStatusLabels: {},
          managedStageLabels: {},
          managedEventLabels: {},
          mainPath: [],
          transitions: [],
        })
      }
      if (url === '/api/tasks') return okJson({ tasks: [], repos: [] })
      if (url === '/api/workflows') return okJson({ workflows })
      if (url === '/api/workflows/wf-1') return okJson(detail)
      return okJson({})
    })

    render(<App />)
    await waitFor(() => {
      expect(screen.getByText('托管工作流图谱')).toBeTruthy()
    })
    expect(screen.getByText(/只读运维视图/)).toBeTruthy()
    expect(screen.queryByText(/只读 DAG 与阶段证据/)).toBeNull()
    expect(screen.getAllByText(/#135 · /).length).toBeGreaterThan(0)
    expect(screen.getAllByRole('columnheader', { name: '节点' }).length).toBeGreaterThan(0)
    expect(screen.getByRole('columnheader', { name: '当前阶段' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: '依赖' })).toBeTruthy()
    expect(screen.getByText('阶段证据 (2 个节点阶段 / 3 条)')).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: '最近阶段收据' })).toBeTruthy()
    expect(screen.queryByRole('columnheader', { name: '阶段摘要' })).toBeNull()
    expect(screen.getByText('尚未物化 · 等待调度器创建 Ticket')).toBeTruthy()

    fireEvent.click(screen.getByText('技术详情'))
    expect(screen.getByText(/projection=jstack-managed-v1/)).toBeTruthy()
    expect(screen.getByText(/graph_plan_digest=graph-digest/)).toBeTruthy()
    metaTag.remove()
  })
})

describe('Keel AntD 三栏工作台 UI 集成', () => {
  it('渲染三栏布局、筛选团队动态并在等待人工时提交决策', async () => {
    const ticketUuid = '11111111-1111-4111-8111-111111111111'
    const decisionUuid = '22222222-2222-4222-8222-222222222222'
    const calls: { url: string; method: string; body?: string }[] = []

    const metaTag = document.createElement('meta')
    metaTag.name = 'keel-console-token'
    metaTag.content = 'ui-test-token'
    document.head.appendChild(metaTag)

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({
        url,
        method: init?.method ?? 'GET',
        ...(typeof init?.body === 'string' ? { body: init.body } : {}),
      })
      const okJson = (data: unknown) =>
        new Response(JSON.stringify(data), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })

      if (url === '/api/meta') {
        return okJson({
          statuses: { stage: [], gate: [], terminal: [] },
          statusLabels: {},
          eventLabels: {},
          managedStatusLabels: { WAITING_HUMAN: '等待人工', RUNNING: '执行中' },
          managedStageLabels: { verify: '质量验证' },
          managedEventLabels: {},
          mainPath: [],
          transitions: [],
        })
      }
      if (url === '/api/tasks') {
        return okJson({
          tasks: [],
          repos: [
            {
              id: 'r1',
              provider: 'github',
              repo: 'https://github.com/jionpz/keel.git',
              default_branch: 'main',
            },
          ],
        })
      }
      if (url === '/api/workflows') {
        return okJson({
          workflows: [
            {
              id: 'wf-1',
              repo: 'https://github.com/jionpz/keel.git',
              repo_provider: 'github',
              status: 'WAITING_HUMAN',
              waiting_human: 1,
              node_count: 1,
              run_count: 2,
              tickets: [
                {
                  node_key: 'verify-recovery',
                  ticket_task_id: ticketUuid,
                  ticket_id: 'keel-173',
                  external_issue: 'jionpz/keel#173',
                  ticket_title: '验证恢复',
                  ticket_status: 'WAITING_HUMAN',
                  current_stage: 'verify',
                  decision_status: 'WAITING_HUMAN',
                  decision_question: '是否批准环境故障不计入代码返工次数？',
                  activity_at: '2026-11-28T10:10:00Z',
                },
              ],
            },
            {
              id: 'wf-old',
              repo: 'https://github.com/jionpz/keel.git',
              repo_provider: 'github',
              status: 'CANCELLED',
              external_issue: 'jionpz/keel#173',
              request: '免复核环境故障的历史运行',
              updated_at: '2026-11-27T09:00:00Z',
            },
          ],
        })
      }
      if (url === `/api/tickets/${ticketUuid}`) {
        return okJson({
          projection: 'jstack-managed-v1',
          ticket: {
            id: ticketUuid,
            repo_id: 'r1',
            package_digest: 'a'.repeat(64),
            ticket_id: 'keel-173',
            ticket_title: '验证恢复',
            baseline_commit: '8fa04df1234',
            worktree_path: '/tmp/wt',
            current_stage: 'verify',
            status: 'WAITING_HUMAN',
            completion_target: 'pr_ready',
            attempts: 1,
            max_attempts: 10,
            rework_count: 0,
            pending_decision_id: decisionUuid,
            pending_decision_revision: 1,
            last_error: null,
            handoff: null,
            created_at: '2026-11-28T10:00:00Z',
            updated_at: '2026-11-28T10:10:00Z',
            repo: 'https://github.com/jionpz/keel.git',
            repo_provider: 'github',
          },
          node: {
            node_key: 'verify-recovery',
            external_issue: 'jionpz/keel#173',
            depends_on: ['recovery-policy'],
            acceptance: ['确认环境故障不会占用代码返工次数'],
          },
          siblings: [
            {
              node_key: 'recovery-policy',
              external_issue: 'jionpz/keel#169',
              ticket_id: 'keel-169',
            },
            {
              node_key: 'verify-recovery',
              external_issue: 'jionpz/keel#173',
              ticket_id: 'keel-173',
              ticket_task_id: ticketUuid,
            },
          ],
          stages: [
            {
              id: 's1',
              task_id: ticketUuid,
              stage: 'execute',
              attempt: 1,
              status: 'SUCCEEDED',
              baseline_commit: '8fa04df1234',
              input_commit: '8fa04df1234',
              output_commit: '8fa04df1234',
              result: { summary: '已提交回归用例' },
              evidence: null,
              usage: null,
              error: null,
              started_at: '2026-11-28T10:05:00Z',
              ended_at: '2026-11-28T10:06:00Z',
            },
          ],
          events: [
            {
              seq: 1,
              task_id: ticketUuid,
              type: 'ManagedTicketAttemptStarted',
              payload: { stage: 'verify', attempt: 1 },
              occurred_at: '2026-11-28T10:07:41Z',
            },
            {
              seq: 2,
              task_id: ticketUuid,
              type: 'ManagedTicketProgress',
              payload: {
                stage: 'verify',
                stageId: 'verify-stage-1',
                attempt: 1,
                message: '第 2 项通过。',
              },
              occurred_at: '2026-11-28T10:08:17Z',
            },
            {
              seq: 3,
              task_id: ticketUuid,
              type: 'ManagedTicketProgress',
              payload: {
                stage: 'verify',
                stageId: 'verify-stage-1',
                attempt: 1,
                message: '第 3 项运行中。',
              },
              occurred_at: '2026-11-28T10:08:47Z',
            },
            {
              seq: 4,
              task_id: ticketUuid,
              type: 'ManagedTicketProgress',
              payload: {
                stage: 'verify',
                stageId: 'verify-stage-1',
                attempt: 1,
                message: '第 4 项完成。',
              },
              occurred_at: '2026-11-28T10:09:17Z',
            },
          ],
          decisions: [
            {
              id: decisionUuid,
              revision: 1,
              decision_key: 'verify-env',
              kind: 'recovery',
              question: '是否批准环境故障不计入代码返工次数？',
              options: [
                { id: 'approve_continue', label: '批准继续' },
                { id: 'abort', label: '中止取消' },
              ],
              suggested_option_id: 'approve_continue',
              action_category: 'local',
              status: 'WAITING_HUMAN',
              created_at: '2026-11-28T10:10:00Z',
              updated_at: '2026-11-28T10:10:00Z',
            },
          ],
          proposals: [],
          resolutions: [],
          actions: [],
          checkTargets: [],
          evidence: [],
        })
      }
      if (url === `/api/tickets/${ticketUuid}/decision`) {
        return okJson({
          ok: true,
          requestId: decisionUuid,
          optionId: 'approve_continue',
          taskStatus: 'READY',
        })
      }
      return okJson({})
    })

    render(<App />)

    await waitFor(() => {
      expect(screen.getByText('团队动态')).toBeTruthy()
    })

    expect(screen.getByText('项目 · keel')).toBeTruthy()
    expect(screen.getByText('GitHub 仓库')).toBeTruthy()
    expect(screen.getByText('1 个 Issue · 2 个工作项')).toBeTruthy()
    expect(screen.getByRole('button', { name: /展开 #173 的 1 个历史工作项/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /展开 #173 的 1 个历史工作项/ }))
    expect(screen.getAllByText('工作流').length).toBeGreaterThan(0)
    expect(screen.getByText('等待你的决定')).toBeTruthy()
    expect(screen.getByText('等待你确认后继续')).toBeTruthy()
    expect(screen.getByRole('textbox')).toBeTruthy()
    expect(screen.getByText('工作项编号 keel-173')).toBeTruthy()
    expect(screen.getByText('当前阶段：验证')).toBeTruthy()
    expect(screen.getByText('第 1 次尝试（上限 10）')).toBeTruthy()
    expect(screen.getByText('返工 0 次')).toBeTruthy()
    expect(screen.getAllByText('待你处理').length).toBeGreaterThan(0)
    expect(screen.getByText('8fa04df')).toBeTruthy()
    expect(screen.getByText('确认环境故障不会占用代码返工次数')).toBeTruthy()
    expect(screen.getByText(/11月28日/)).toBeTruthy()
    expect(screen.getAllByText('开始验证 · 第 1 次尝试').length).toBeGreaterThan(0)
    // 阶段概览不显示纯运行块；切到全部事件并显式打开进展明细才出现。
    expect(screen.queryByText(/3 条进展/)).toBeNull()
    expect(screen.queryByText('第 2 项通过。')).toBeNull()

    fireEvent.click(screen.getByText('全部事件'))
    expect(screen.getByText('关键事件')).toBeTruthy()
    fireEvent.click(screen.getByText('显示进展明细'))
    expect(screen.getAllByText(/3 条进展/).length).toBeGreaterThan(0)
    expect(screen.getAllByText('第 2 项通过。').length).toBeGreaterThan(0)
    expect(screen.getAllByText('第 3 项运行中。').length).toBeGreaterThan(0)

    // 筛选仅工具事件
    fireEvent.click(screen.getByText('仅工具事件'))
    expect(screen.queryByText(/开始执行 验证/)).toBeNull()
    expect(screen.getAllByText('第 2 项通过。').length).toBeGreaterThan(0)

    // 点击发送提交决策
    fireEvent.click(screen.getByText('发送'))
    await waitFor(() => {
      const post = calls.find(
        (c) => c.url === `/api/tickets/${ticketUuid}/decision` && c.method === 'POST',
      )
      expect(post).toBeTruthy()
      expect(post?.body).toContain('approve_continue')
    })

    metaTag.remove()
  })
})

describe('UX 简化与状态一致性补充用例', () => {
  it('统一状态色映射覆盖 CHECKING / PROCESSING / paused / failed / done', () => {
    expect(statusToneOf('RUNNING')).toBe('running')
    expect(statusToneOf('CHECKING')).toBe('running')
    expect(statusToneOf('PR_OPENED')).toBe('running')
    expect(antdTagColor(statusToneOf('RUNNING'))).toBe('green')
    expect(statusToneOf('WAITING_HUMAN')).toBe('waiting')
    expect(statusToneOf('WAITING_HUMAN', { decisionStatus: 'PROCESSING' })).toBe('running')
    expect(antdTagColor(statusToneOf('WAITING_HUMAN'))).toBe('warning')
    expect(statusToneOf('PAUSED')).toBe('paused')
    expect(antdTagColor(statusToneOf('PAUSED'))).toBe('default')
    expect(statusToneOf('FAILED')).toBe('failed')
    expect(antdTagColor(statusToneOf('FAILED'))).toBe('error')
    expect(statusToneOf('CANCELLED')).toBe('failed')
    expect(statusToneOf('DONE')).toBe('done')
    expect(antdTagColor(statusToneOf('DONE'))).toBe('success')
    expect(statusToneOf('RUNNING', { needsHuman: true })).toBe('waiting')
    expect(statusToneOf('S-DEVELOPING', { controlMode: 'paused' })).toBe('paused')
    expect(humanStatusLabel('CANCELLED')).toBe('已取消')
  })

  it('无 PR 不渲染「暂无关联 PR」，无对话与决策不显示空「完整对话」Tab', async () => {
    const cleanup = stubConsoleForTicket(makeDoneTicket(false))
    render(<App />)
    await waitFor(() => {
      expect(screen.getByText('团队动态')).toBeTruthy()
    })
    expect(screen.queryByText('暂无关联 PR')).toBeNull()
    expect(screen.queryByText('完整对话')).toBeNull()
    cleanup()
  })

  it('取消 Ticket 需要 Popconfirm 二次确认，控制失败在无对话场景也以 alert 可见', async () => {
    const base = makeDoneTicket(false)
    const calls: { url: string; method: string }[] = []
    let failControl = false
    const runningDetail: TicketDetailResponse = {
      ...base,
      ticket: {
        ...base.ticket,
        id: 't-running',
        current_stage: 'execute',
        status: 'RUNNING',
      },
      stages: [stageRecord({ stage: 'execute', status: 'RUNNING', ended_at: null })],
      events: [
        {
          seq: 1,
          task_id: 't-running',
          type: 'ManagedTicketStageStarted',
          payload: { stage: 'execute', attempt: 1 },
          occurred_at: '2026-11-28T09:30:00Z',
        },
        {
          seq: 2,
          task_id: 't-running',
          type: 'ManagedTicketProgress',
          payload: { stage: 'execute', stageId: 's-execute', attempt: 1, message: '执行中信号' },
          occurred_at: '2026-11-28T09:31:00Z',
        },
      ],
    }

    const metaTag = document.createElement('meta')
    metaTag.name = 'keel-console-token'
    metaTag.content = 'ui-test-token'
    document.head.appendChild(metaTag)

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, method: init?.method ?? 'GET' })
      const okJson = (data: unknown) =>
        new Response(JSON.stringify(data), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      if (url === '/api/meta') {
        return okJson({
          statuses: { stage: [], gate: [], terminal: [] },
          statusLabels: {},
          eventLabels: {},
          managedStatusLabels: { RUNNING: '进行中' },
          managedStageLabels: { execute: '开发' },
          managedEventLabels: {},
          mainPath: [],
          transitions: [],
        })
      }
      if (url === '/api/tasks') {
        return okJson({
          tasks: [],
          repos: [{ id: 'r1', provider: 'github', repo: 'https://github.com/jionpz/keel.git' }],
        })
      }
      if (url === '/api/workflows') {
        return okJson({
          workflows: [
            {
              id: 'wf-run',
              repo: 'https://github.com/jionpz/keel.git',
              status: 'RUNNING',
              tickets: [
                {
                  node_key: 'run',
                  ticket_task_id: 't-running',
                  ticket_id: 'keel-run',
                  external_issue: 'jionpz/keel#199',
                  ticket_title: '运行中任务',
                  ticket_status: 'RUNNING',
                  current_stage: 'execute',
                },
              ],
            },
          ],
        })
      }
      if (url === '/api/tickets/t-running') return okJson(runningDetail)
      if (url === '/api/tickets/t-running/control') {
        if (failControl) {
          return new Response(JSON.stringify({ ok: false, error: '拒绝取消：状态冲突' }), {
            status: 409,
            headers: { 'content-type': 'application/json' },
          })
        }
        return okJson({ ok: true })
      }
      return okJson({})
    })

    render(<App />)
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '取消该 Ticket' })).toBeTruthy()
    })

    // 点击取消按钮：弹出携带标题的确认框，不直接发 POST
    fireEvent.click(screen.getByRole('button', { name: '取消该 Ticket' }))
    await waitFor(() => {
      expect(screen.getByText(/确认取消「#180 控制台收口」？/)).toBeTruthy()
    })
    expect(calls.some((c) => c.url.endsWith('/control') && c.method === 'POST')).toBe(false)

    // 先测失败反馈：无对话场景下点击暂停失败也应出现 role="alert"
    failControl = true
    fireEvent.click(screen.getByRole('button', { name: /暂\s*停/ }))
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('拒绝取消：状态冲突')
    })

    // 恢复正常后再确认取消
    failControl = false
    fireEvent.click(screen.getByRole('button', { name: '确认取消' }))
    await waitFor(() => {
      expect(calls.some((c) => c.url.endsWith('/control') && c.method === 'POST')).toBe(true)
    })

    metaTag.remove()
  })

  it('「在中栏查看最近事件」只消费一次，不阻断用户手动切回阶段概览', async () => {
    const base = makeDoneTicket(false)
    const detail: TicketDetailResponse = {
      ...base,
      ticket: {
        ...base.ticket,
        id: 't-jump',
        current_stage: 'execute',
        status: 'RUNNING',
      },
      stages: [stageRecord({ stage: 'execute', status: 'RUNNING', ended_at: null })],
      events: [
        {
          seq: 1,
          task_id: 't-jump',
          type: 'ManagedTicketStageStarted',
          payload: { stage: 'execute', attempt: 1 },
          occurred_at: '2026-11-28T09:30:00Z',
        },
        {
          seq: 2,
          task_id: 't-jump',
          type: 'ManagedTicketProgress',
          payload: { stage: 'execute', stageId: 's-execute', attempt: 1, message: '执行中信号' },
          occurred_at: '2026-11-28T09:31:00Z',
        },
      ],
    }

    const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView')
    const metaTag = document.createElement('meta')
    metaTag.name = 'keel-console-token'
    metaTag.content = 'ui-test-token'
    document.head.appendChild(metaTag)

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input)
      const okJson = (data: unknown) =>
        new Response(JSON.stringify(data), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      if (url === '/api/meta') {
        return okJson({
          statuses: { stage: [], gate: [], terminal: [] },
          statusLabels: {},
          eventLabels: {},
          managedStatusLabels: { RUNNING: '进行中' },
          managedStageLabels: { execute: '开发' },
          managedEventLabels: {},
          mainPath: [],
          transitions: [],
        })
      }
      if (url === '/api/tasks') {
        return okJson({
          tasks: [],
          repos: [{ id: 'r1', provider: 'github', repo: 'https://github.com/jionpz/keel.git' }],
        })
      }
      if (url === '/api/workflows') {
        return okJson({
          workflows: [
            {
              id: 'wf-jump',
              repo: 'https://github.com/jionpz/keel.git',
              status: 'RUNNING',
              tickets: [
                {
                  node_key: 'jump',
                  ticket_task_id: 't-jump',
                  ticket_id: 'keel-jump',
                  external_issue: 'jionpz/keel#200',
                  ticket_title: '跳转测试',
                  ticket_status: 'RUNNING',
                  current_stage: 'execute',
                },
              ],
            },
          ],
        })
      }
      if (url === '/api/tickets/t-jump') return okJson(detail)
      return okJson({})
    })

    render(<App />)
    await waitFor(() => {
      expect(screen.getByText('在中栏查看最近事件')).toBeTruthy()
    })

    fireEvent.click(screen.getByText('在中栏查看最近事件'))
    await waitFor(() => {
      expect(screen.getAllByText('执行中信号').length).toBeGreaterThan(0)
    })
    await waitFor(() => {
      expect(scrollSpy).toHaveBeenCalledTimes(1)
    })

    // 用户手动切回「阶段概览」，应停留在阶段概览而不被跳回全部事件
    fireEvent.click(screen.getByText('阶段概览'))
    await waitFor(() => {
      expect(screen.queryByText('执行中信号')).toBeNull()
    })
    expect(scrollSpy).toHaveBeenCalledTimes(1)
    metaTag.remove()
  })

  it('A 切到延迟加载的 B 时不展示 A 的可写取消按钮，切到空仓库显示空状态', async () => {
    const base = makeDoneTicket(false)
    const detailA: TicketDetailResponse = {
      ...base,
      ticket: {
        ...base.ticket,
        id: 't-a',
        ticket_id: 'keel-a',
        ticket_title: 'Ticket A',
        status: 'RUNNING',
      },
      node: { node_key: 'a', external_issue: 'jionpz/keel#101', acceptance: ['A'] },
    }
    const detailB: TicketDetailResponse = {
      ...base,
      ticket: {
        ...base.ticket,
        id: 't-b',
        ticket_id: 'keel-b',
        ticket_title: 'Ticket B',
        status: 'RUNNING',
      },
      node: { node_key: 'b', external_issue: 'jionpz/keel#102', acceptance: ['B'] },
    }
    let resolveB!: (res: Response) => void
    const calls: { url: string; method: string }[] = []

    const metaTag = document.createElement('meta')
    metaTag.name = 'keel-console-token'
    metaTag.content = 'ui-test-token'
    document.head.appendChild(metaTag)

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, method: init?.method ?? 'GET' })
      const okJson = (data: unknown) =>
        new Response(JSON.stringify(data), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      if (url === '/api/meta') {
        return okJson({
          statuses: { stage: [], gate: [], terminal: [] },
          statusLabels: {},
          eventLabels: {},
          managedStatusLabels: { RUNNING: '进行中' },
          managedStageLabels: {},
          managedEventLabels: {},
          mainPath: [],
          transitions: [],
        })
      }
      if (url === '/api/tasks') {
        return okJson({
          tasks: [],
          repos: [
            { id: 'r1', provider: 'github', repo: 'https://github.com/jionpz/keel.git' },
            { id: 'r2', provider: 'github', repo: 'https://github.com/jionpz/empty.git' },
          ],
        })
      }
      if (url === '/api/workflows') {
        return okJson({
          workflows: [
            {
              id: 'wf-ab',
              repo: 'https://github.com/jionpz/keel.git',
              status: 'RUNNING',
              tickets: [
                {
                  node_key: 'a',
                  ticket_task_id: 't-a',
                  ticket_id: 'keel-a',
                  external_issue: 'jionpz/keel#101',
                  ticket_title: 'Ticket A',
                  ticket_status: 'RUNNING',
                },
                {
                  node_key: 'b',
                  ticket_task_id: 't-b',
                  ticket_id: 'keel-b',
                  external_issue: 'jionpz/keel#102',
                  ticket_title: 'Ticket B',
                  ticket_status: 'RUNNING',
                },
              ],
            },
          ],
        })
      }
      if (url === '/api/tickets/t-a') return okJson(detailA)
      if (url === '/api/tickets/t-b') {
        return new Promise<Response>((resolve) => {
          resolveB = resolve
        })
      }
      if (url.endsWith('/control')) return okJson({ ok: true })
      return okJson({})
    })

    render(<App />)
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '#101 Ticket A' })).toBeTruthy()
    })

    // 切换到 B（详情仍在加载中）
    fireEvent.click(screen.getByTitle(/#102 Ticket B/))
    // 必须隐藏 A 的详情与可写取消按钮，显示加载骨架屏
    expect(screen.queryByRole('heading', { name: '#101 Ticket A' })).toBeNull()
    expect(screen.queryByRole('button', { name: '取消该 Ticket' })).toBeNull()

    // B 响应到达后才出现 B 的详情与取消按钮
    resolveB(
      new Response(JSON.stringify(detailB), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '#102 Ticket B' })).toBeTruthy()
    })

    // 切换到空项目 empty，必须显示空态而非保留 keel 的 Ticket B
    fireEvent.click(screen.getByTestId('global-search-trigger'))
    const searchInput = await screen.findByRole('combobox')
    fireEvent.change(searchInput, { target: { value: 'empty' } })
    fireEvent.keyDown(searchInput, { key: 'Enter' })
    await waitFor(() => {
      expect(screen.getByText('当前项目暂无可查看的任务或 Ticket')).toBeTruthy()
    })
    expect(screen.queryByRole('button', { name: '取消该 Ticket' })).toBeNull()
    expect(calls.some((c) => c.method === 'POST')).toBe(false)

    metaTag.remove()
  })

  it('CommandPalette 支持键盘 ArrowDown 切换目标与 IME 组合保护', async () => {
    const cleanup = stubConsoleForTicket(makeDoneTicket(false))
    render(<App />)
    await waitFor(() => {
      expect(screen.getByTestId('global-search-trigger')).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId('global-search-trigger'))
    const input = await screen.findByRole('combobox')
    // 搜索 "工作" 会匹配多个快捷操作（切换到 Issue 工作台 / 打开托管工作流图谱）
    fireEvent.change(input, { target: { value: '工作' } })
    // 组合输入期间的 Enter 不应执行命令
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true, keyCode: 229 })
    expect(screen.getByRole('listbox')).toBeTruthy()

    // ArrowDown 移到「打开托管工作流图谱」，再 Enter 执行
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => {
      expect(screen.getByText('托管工作流图谱')).toBeTruthy()
    })
    cleanup()
  })
})
