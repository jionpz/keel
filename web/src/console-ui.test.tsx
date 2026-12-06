// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { App } from './App.js'
import { CenterTimeline } from './components/CenterTimeline.js'
import { CommandPalette } from './components/CommandPalette.js'
import { OverviewView } from './components/OverviewView.js'
import { ProjectSidebar } from './components/ProjectSidebar.js'
import { RightInspector } from './components/RightInspector.js'
import { TeamChatBox } from './components/TeamChatBox.js'
import { TopBar } from './components/TopBar.js'
import { WorkflowView } from './components/WorkflowView.js'
import type {
  DoctorReportResponse,
  RepoQueueStatusResponse,
  TicketDetailResponse,
  TicketStageRecord,
  WorkflowDetailResponse,
  WorkflowNodeSummary,
  WorkflowRecord,
  WorkItem,
} from './types.js'
import {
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
import {
  buildRecentStatusUpdates,
  createEmptyStatusTrackerState,
  fmtCompactRelative,
  reconcileRepoStatusTransitions,
} from './utils/statusTransitions.js'
import { buildTicketChatMessages, buildWorkflowChatMessages } from './utils/teamChat.js'
import { describeTimelineEvent, mergeAttemptStarts } from './utils/timelineFacts.js'
import { groupTimelineByStage } from './utils/timelineGroups.js'
import { parseWorkflowRequest, workflowDisplayTitle } from './utils/workflowRequest.js'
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
  isTerminalWorkItem,
  isWorkItemCompleted,
  parseSubTicketRef,
  projectGroupOf,
  recordKind,
  recordNeedsHuman,
  statusDisplayLabel,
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
            created_at: '2026-11-28T09:50:00Z',
            updated_at: '2026-11-28T10:00:00Z',
          },
        ]
      : [],
    evidence: [],
  }
}

const prDecisionId = '77777777-7777-4777-8777-777777777777'
const oldPr = { pr_number: 41, head_sha: 'a'.repeat(40) }
const currentPr = { pr_number: 42, head_sha: 'b'.repeat(40) }

function prCheckTarget(
  pr: typeof currentPr,
  createdAt: string,
  updatedAt: string,
  status: TicketDetailResponse['checkTargets'][number]['status'] = 'READY',
): TicketDetailResponse['checkTargets'][number] {
  return {
    ...pr,
    id: `check-${pr.pr_number}`,
    pr_url: `https://github.com/jionpz/keel/pull/${pr.pr_number}`,
    base_branch: 'main',
    head_branch: 'ai/pr-decision',
    required_checks: ['ci/test'],
    status,
    attempts: 1,
    last_observed_at: updatedAt,
    last_error: null,
    created_at: createdAt,
    updated_at: updatedAt,
  }
}

const newestReady = prCheckTarget(currentPr, '2026-12-01T00:05:00Z', '2026-12-01T00:10:00Z')
const previousReady = prCheckTarget(oldPr, '2026-12-01T00:01:00Z', '2026-12-01T00:08:00Z')
const newerFailed = prCheckTarget(
  { pr_number: 43, head_sha: 'c'.repeat(40) },
  '2026-12-01T00:11:00Z',
  '2026-12-01T00:12:00Z',
  'FAILED',
)
const nonReadyByUpdate = [
  { ...previousReady, status: 'CHECKING', updated_at: '2026-12-01T00:12:00Z' },
  { ...newestReady, status: 'FAILED' },
] as const

function makePrDecisionDetail(
  actionCategory: string,
  checkTargets: TicketDetailResponse['checkTargets'],
  handoff: TicketDetailResponse['ticket']['handoff'] = null,
): TicketDetailResponse {
  const base = makeDoneTicket(false)
  return {
    ...base,
    ticket: {
      ...base.ticket,
      ticket_title: '受控 PR 裁决',
      status: 'WAITING_HUMAN',
      completion_target: 'merged',
      pending_decision_id: prDecisionId,
      pending_decision_revision: 1,
      handoff,
    },
    decisions: [
      {
        id: prDecisionId,
        revision: 1,
        decision_key: 'merge-pr.1',
        kind: 'approval',
        question: '当前 PR 需要人工裁决。',
        options: [{ id: 'option-1', label: '批准' }],
        suggested_option_id: 'option-1',
        action_category: actionCategory,
        status: 'WAITING_HUMAN',
        created_at: '2026-12-01T00:10:00Z',
        updated_at: '2026-12-01T00:10:00Z',
      },
    ],
    checkTargets,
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
        statuses: {
          workflow: [],
          workflowTerminal: [],
          ticket: [],
          ticketTerminal: [],
          stages: [],
        },
        managedStatusLabels: { DONE: '已完成' },
        managedStageLabels: { land: '交付' },
        managedEventLabels: {},
      })
    }
    if (url === '/api/workflows') {
      return okJson({
        repos: [
          {
            id: 'r1',
            provider: 'github',
            repo: 'https://github.com/jionpz/keel.git',
            default_branch: 'main',
          },
        ],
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
    const items = workItems([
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
    ])
    expect(items.map((i) => i.item_type)).toEqual(['ticket', 'workflow'])
    expect(items[0]?.shortRef).toBe('#173')
  })

  it('区分天问 PROCESSING 与 WAITING_HUMAN 人工待办计数', () => {
    const repo = 'https://github.com/jionpz/keel.git'
    const items = workItems([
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
    ])
    const tianwen = items.find((i) => i.id === 't-1')
    const human = items.find((i) => i.id === 't-2')
    if (!tianwen || !human) throw new Error('缺少测试工作项')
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
    expect(projects[0]?.needsYou).toBe(1)
    expect(projects[1]?.items).toEqual([])
  })
})

describe('Issue 组投影（展示层归组）', () => {
  it('同一 issue 的 ticket 与历史 workflow 归为一组，主对象优先 ticket', () => {
    const repo = 'https://github.com/jionpz/keel.git'
    const items = workItems([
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
    ])

    const groups = groupWorkItems(items)
    expect(groups).toHaveLength(1)
    expect(groups[0]?.shortRef).toBe('#135')
    expect(groups[0]?.children.map((i) => i.item_type)).toEqual(['ticket', 'workflow', 'workflow'])
    expect(groups[0]?.primary.id).toBe('t-135')
  })
})

describe('Ticket 视图模型映射', () => {
  it.each(['merge_pr.commit_policy', 'merge_pr.spec_supplement_limit'])(
    '%s 从按更新时间降序的 READY 目标绑定最新 PR 与 SHA',
    (category) => {
      const detail = makePrDecisionDetail(category, [newestReady, previousReady], {
        redline_downgrade: { ...oldPr, decision_request_id: prDecisionId },
      })
      expect(buildTicketViewModel(detail).inspector.gate).toMatchObject({
        kind: 'managed_pr_decision',
        prNumber: currentPr.pr_number,
        headSha: currentPr.head_sha,
        suggestedOptionId: null,
      })
    },
  )

  it.each([
    ['READY 优先并按创建时间排序', [newerFailed, previousReady, newestReady]],
    ['无 READY 时按创建时间排序', nonReadyByUpdate],
  ] as const)('%s', (_name, targets) => {
    const detail = makePrDecisionDetail('merge_pr.review_rework_limit', targets)
    expect(buildTicketViewModel(detail).inspector.gate).toMatchObject({
      prNumber: currentPr.pr_number,
      headSha: currentPr.head_sha,
      suggestedOptionId: null,
    })
  })

  it.each([
    {
      name: '优先匹配当前请求 ID',
      category: 'merge_pr.elevated_review',
      handoff: {
        redline_downgrade: { ...oldPr, decision_request_id: 'old-request' },
        elevated_review_downgrade: { ...currentPr, decision_request_id: prDecisionId },
      },
    },
    {
      name: '请求 ID 匹配优先于同类别的历史记录',
      category: 'merge_pr.redline',
      handoff: {
        redline_downgrade: oldPr,
        elevated_review_downgrade: { ...currentPr, decision_request_id: prDecisionId },
      },
    },
    {
      name: '缺少请求 ID 时精确匹配 elevated_review',
      category: 'merge_pr.elevated_review',
      handoff: { redline_downgrade: oldPr, elevated_review_downgrade: currentPr },
    },
    {
      name: '缺少请求 ID 时精确匹配 commit_policy',
      category: 'merge_pr.commit_policy',
      handoff: { redline_downgrade: oldPr, commit_policy_downgrade: currentPr },
    },
  ])('$name', ({ category, handoff }) => {
    const detail = makePrDecisionDetail(category, [], handoff)
    expect(buildTicketViewModel(detail).inspector.gate).toMatchObject({
      kind: 'managed_pr_decision',
      prNumber: currentPr.pr_number,
      headSha: currentPr.head_sha,
      suggestedOptionId: null,
    })
  })

  it('排除其他请求的 handoff，并禁止在缺少本轮证据时提交', () => {
    const detail = makePrDecisionDetail('merge_pr.elevated_review', [], {
      redline_downgrade: oldPr,
      elevated_review_downgrade: { ...currentPr, decision_request_id: 'old-request' },
    })
    expect(buildTicketViewModel(detail).inspector.gate).toMatchObject({
      kind: 'managed_pr_decision',
      prNumber: null,
      headSha: null,
      suggestedOptionId: null,
      options: [],
      cliCommands: [],
    })
  })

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
          created_at: '2026-11-28T10:00:00Z',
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
      value: '2 条待处理意见',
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
    expect(vm.modeLabel).toBe('计划 v1')
    expect(vm.steps.map((s) => `${s.label}:${s.status}`)).toEqual([
      '计划:done',
      '开发:failed',
      '验证:pending',
      '评审:pending',
      '交付:pending',
    ])
  })

  it('workflow 在工作台内统一使用 5 步进度条且准确区分 ROUTING / READY / PAUSED / FAILED', () => {
    const routingVm = buildWorkflowFallbackViewModel({
      projection: 'jstack-managed-v1',
      workflow: {
        id: 'wf-routing',
        repo: 'https://github.com/jionpz/keel.git',
        status: 'ROUTING',
        request: '拆解需求',
        current_graph_version: 0,
      },
      graph: null,
      nodes: [],
      evidence: [],
    })
    expect(routingVm.steps.map((s) => `${s.label}:${s.status}`)).toEqual([
      '计划:active',
      '开发:pending',
      '验证:pending',
      '评审:pending',
      '交付:pending',
    ])
    expect(routingVm.modeLabel).toBeNull()
    expect(routingVm.phaseLabel).toBe('当前阶段：计划')
    expect(routingVm.inspector.headerTitle).toBe('进展与下一步')
    expect(routingVm.inspector.nextStep.kind).toBe('running')
    expect(routingVm.inspector.nextStep.title).toBe('正在分析需求并制定计划')
    expect(routingVm.inspector.summaryText).not.toContain('物化')

    const readyVm = buildWorkflowFallbackViewModel({
      projection: 'jstack-managed-v1',
      workflow: {
        id: 'wf-ready',
        repo: 'https://github.com/jionpz/keel.git',
        status: 'READY',
        request: '排队规划',
        current_graph_version: 0,
      },
      graph: null,
      nodes: [],
      evidence: [],
    })
    expect(readyVm.inspector.nextStep.kind).toBe('running')
    expect(readyVm.inspector.nextStep.title).toBe('排队等待制定计划')

    const pausedVm = buildWorkflowFallbackViewModel({
      projection: 'jstack-managed-v1',
      workflow: {
        id: 'wf-paused-no-graph',
        repo: 'https://github.com/jionpz/keel.git',
        status: 'PAUSED',
        request: '等待确认',
        current_graph_version: 0,
      },
      graph: null,
      nodes: [],
      evidence: [],
    })
    expect(pausedVm.steps.map((s) => `${s.label}:${s.status}`)).toEqual([
      '计划:waiting',
      '开发:pending',
      '验证:pending',
      '评审:pending',
      '交付:pending',
    ])

    const runningVm = buildWorkflowFallbackViewModel({
      projection: 'jstack-managed-v1',
      workflow: {
        id: 'wf-running-v1',
        repo: 'https://github.com/jionpz/keel.git',
        status: 'RUNNING',
        request: '执行子任务',
        current_graph_version: 1,
      },
      graph: { version: 1, status: 'COMMITTED' },
      nodes: [
        { id: 'n1', node_key: 'a', status: 'DONE' },
        { id: 'n2', node_key: 'b', status: 'RUNNING' },
      ],
      evidence: [],
    })
    expect(runningVm.modeLabel).toBe('计划 v1')
    expect(runningVm.steps.map((s) => `${s.label}:${s.status}`)).toEqual([
      '计划:done',
      '开发:active',
      '验证:pending',
      '评审:pending',
      '交付:pending',
    ])

    const failedNoGraphVm = buildWorkflowFallbackViewModel({
      projection: 'jstack-managed-v1',
      workflow: {
        id: 'wf-failed-no-graph',
        repo: 'https://github.com/jionpz/keel.git',
        status: 'FAILED',
        request: '计划失败',
        current_graph_version: 0,
        last_error: 'FAILED: 规划校验失败',
      },
      graph: null,
      nodes: [],
      evidence: [],
    })
    expect(failedNoGraphVm.steps.map((s) => `${s.label}:${s.status}`)).toEqual([
      '计划:failed',
      '开发:pending',
      '验证:pending',
      '评审:pending',
      '交付:pending',
    ])
    expect(failedNoGraphVm.inspector.nextStep.kind).toBe('failed')
    expect(failedNoGraphVm.inspector.nextStep.title).toBe('计划制定失败')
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
    expect(periodCardTitle('runs', '14d')).toBe('近 14 天阶段执行轮次')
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
          statuses: {
            workflow: [],
            workflowTerminal: [],
            ticket: [],
            ticketTerminal: [],
            stages: [],
          },
          managedStatusLabels: {},
          managedStageLabels: {},
          managedEventLabels: {},
        })
      }
      if (url === '/api/workflows') {
        return okJson({
          repos: [
            {
              id: 'r1',
              provider: 'github',
              repo: 'https://github.com/jionpz/keel.git',
              default_branch: 'main',
            },
          ],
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
    expect(screen.getByText(/近 14 天阶段执行轮次/)).toBeTruthy()
    expect(screen.getByText('105')).toBeTruthy()
    expect(screen.getByText('近 14 天执行趋势')).toBeTruthy()

    fireEvent.click(screen.getByText('昨天'))
    await waitFor(() => {
      expect(screen.getByText(/昨日阶段执行轮次/)).toBeTruthy()
    })
    expect(screen.getByText('13')).toBeTruthy()
    expect(screen.getByText('昨日执行趋势')).toBeTruthy()

    fireEvent.click(screen.getByText('近 7 天'))
    await waitFor(() => {
      expect(screen.getByText(/近 7 天阶段执行轮次/)).toBeTruthy()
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
    expect(screen.queryByRole('button', { name: /提交决定|发送/ })).toBeNull()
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
    // 默认「群聊」视图展示一次 claim 气泡
    expect(screen.getAllByText(claim)).toHaveLength(1)
    expect(screen.queryByText('当前阶段摘要')).toBeNull()

    // 切到「排查日志」查看阶段卡与执行者说明
    fireEvent.click(screen.getByText('排查日志'))
    expect(screen.getAllByText(claim)).toHaveLength(1)
    expect(screen.getByText('执行者说明')).toBeTruthy()
    expect(screen.getByText('下一步 · 等待最终归档')).toBeTruthy()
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
        expect.objectContaining({ label: '交付目标', value: '交付本地分支' }),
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
    expect(completionTargetLabel('branch_ready')).toBe('交付本地分支')
    expect(completionTargetLabel('pr_ready')).toBe('PR 检查通过')
    expect(completionTargetLabel('merged')).toBe('自动合并')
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
          statuses: {
            workflow: [],
            workflowTerminal: [],
            ticket: [],
            ticketTerminal: [],
            stages: [],
          },
          managedStatusLabels: {},
          managedStageLabels: {},
          managedEventLabels: {},
        })
      }
      if (url === '/api/workflows') return okJson({ workflows, repos: [] })
      if (url === '/api/workflows/wf-1') return okJson(detail)
      return okJson({})
    })

    render(<App />)
    await waitFor(() => {
      expect(screen.getByText('工作流编排')).toBeTruthy()
    })
    expect(screen.getByText(/子任务依赖、阶段进展与验收记录/)).toBeTruthy()
    expect(screen.queryByText(/只读 DAG 与阶段证据/)).toBeNull()
    expect(screen.getAllByText(/#135 · /).length).toBeGreaterThan(0)
    expect(screen.getAllByRole('columnheader', { name: '子任务' }).length).toBeGreaterThan(0)
    expect(screen.getByRole('columnheader', { name: '当前阶段' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: '前置依赖' })).toBeTruthy()
    expect(screen.getByText('阶段验收记录 (2 个阶段 / 3 条)')).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: '最新进展' })).toBeTruthy()
    expect(screen.queryByRole('columnheader', { name: '阶段摘要' })).toBeNull()
    expect(screen.getByText('待启动 · 等待自动创建子任务')).toBeTruthy()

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
          statuses: {
            workflow: [],
            workflowTerminal: [],
            ticket: [],
            ticketTerminal: [],
            stages: [],
          },
          managedStatusLabels: { WAITING_HUMAN: '等待人工', RUNNING: '执行中' },
          managedStageLabels: { verify: '质量验证' },
          managedEventLabels: {},
        })
      }
      if (url === '/api/workflows') {
        return okJson({
          repos: [
            {
              id: 'r1',
              provider: 'github',
              repo: 'https://github.com/jionpz/keel.git',
              default_branch: 'main',
            },
          ],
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
    expect(screen.queryByText('返工 0 次')).toBeNull()
    expect(screen.getAllByText('待你处理').length).toBeGreaterThan(0)
    expect(screen.getByText('8fa04df')).toBeTruthy()
    expect(screen.getByText('确认环境故障不会占用代码返工次数')).toBeTruthy()
    // 默认「群聊」视图过滤底层噪声，直接展示开发结论与裁决提问
    expect(screen.getByText('已提交回归用例')).toBeTruthy()
    expect(screen.queryByText('开始验证 · 第 1 次尝试')).toBeNull()
    expect(screen.queryByText(/3 条进展/)).toBeNull()

    // 切换到「排查日志」查看完整阶段与原始事件
    fireEvent.click(screen.getByText('排查日志'))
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

    // 点击提交决定
    fireEvent.click(screen.getByRole('button', { name: /提交决定/ }))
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
          statuses: {
            workflow: [],
            workflowTerminal: [],
            ticket: [],
            ticketTerminal: [],
            stages: [],
          },
          managedStatusLabels: { RUNNING: '进行中' },
          managedStageLabels: { execute: '开发' },
          managedEventLabels: {},
        })
      }
      if (url === '/api/workflows') {
        return okJson({
          repos: [{ id: 'r1', provider: 'github', repo: 'https://github.com/jionpz/keel.git' }],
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
          statuses: {
            workflow: [],
            workflowTerminal: [],
            ticket: [],
            ticketTerminal: [],
            stages: [],
          },
          managedStatusLabels: { RUNNING: '进行中' },
          managedStageLabels: { execute: '开发' },
          managedEventLabels: {},
        })
      }
      if (url === '/api/workflows') {
        return okJson({
          repos: [{ id: 'r1', provider: 'github', repo: 'https://github.com/jionpz/keel.git' }],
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
          statuses: {
            workflow: [],
            workflowTerminal: [],
            ticket: [],
            ticketTerminal: [],
            stages: [],
          },
          managedStatusLabels: { RUNNING: '进行中' },
          managedStageLabels: {},
          managedEventLabels: {},
        })
      }
      if (url === '/api/workflows') {
        return okJson({
          repos: [
            { id: 'r1', provider: 'github', repo: 'https://github.com/jionpz/keel.git' },
            { id: 'r2', provider: 'github', repo: 'https://github.com/jionpz/empty.git' },
          ],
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
    // 搜索 "工作" 会匹配多个快捷操作（切换到 Issue 工作台 / 打开工作流编排）
    fireEvent.change(input, { target: { value: '工作' } })
    // 组合输入期间的 Enter 不应执行命令
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true, keyCode: 229 })
    expect(screen.getByRole('listbox')).toBeTruthy()

    // ArrowDown 移到「打开工作流编排」，再 Enter 执行
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => {
      expect(screen.getByText('工作流编排')).toBeTruthy()
    })
    cleanup()
  })

  it('同 key 手动刷新乱序响应时，迟到的旧快照不会覆盖新快照', async () => {
    const base = makeDoneTicket(false)
    const oldDetail: TicketDetailResponse = {
      ...base,
      ticket: { ...base.ticket, id: 't-race', ticket_title: 'OLD snapshot', status: 'RUNNING' },
    }
    const newDetail: TicketDetailResponse = {
      ...base,
      ticket: { ...base.ticket, id: 't-race', ticket_title: 'NEW snapshot', status: 'RUNNING' },
    }
    const resolvers: Array<(res: Response) => void> = []
    let detailCalls = 0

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
          statuses: {
            workflow: [],
            workflowTerminal: [],
            ticket: [],
            ticketTerminal: [],
            stages: [],
          },
          managedStatusLabels: { RUNNING: '进行中' },
          managedStageLabels: {},
          managedEventLabels: {},
        })
      }
      if (url === '/api/workflows') {
        return okJson({
          repos: [{ id: 'r1', provider: 'github', repo: 'https://github.com/jionpz/keel.git' }],
          workflows: [
            {
              id: 'wf-race',
              repo: 'https://github.com/jionpz/keel.git',
              status: 'RUNNING',
              tickets: [
                {
                  node_key: 'race',
                  ticket_task_id: 't-race',
                  ticket_id: 'keel-race',
                  external_issue: 'jionpz/keel#301',
                  ticket_title: '竞态测试',
                  ticket_status: 'RUNNING',
                },
              ],
            },
          ],
        })
      }
      if (url === '/api/tickets/t-race') {
        detailCalls += 1
        return new Promise<Response>((resolve) => {
          resolvers.push(resolve)
        })
      }
      return okJson({})
    })

    render(<App />)
    await waitFor(() => {
      expect(detailCalls).toBe(1)
    })

    // 触发手动刷新（发起第 2 个同 key 请求），并让第 2 个请求先返回
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    await waitFor(() => {
      expect(detailCalls).toBe(2)
    })

    resolvers[1]?.(
      new Response(JSON.stringify(newDetail), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '#180 NEW snapshot' })).toBeTruthy()
    })

    // 迟到的第 1 个旧响应随后返回，绝不能覆盖新快照
    resolvers[0]?.(
      new Response(JSON.stringify(oldDetail), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '#180 NEW snapshot' })).toBeTruthy()
    })
    expect(screen.queryByRole('heading', { name: '#180 OLD snapshot' })).toBeNull()
    metaTag.remove()
  })

  it('WorkflowView 从 A 切到延迟加载的 B 时隐藏 A 并展示骨架屏', async () => {
    window.location.hash = '#mode=workflow&workflow=wf-a'
    let resolveWfB!: (res: Response) => void
    const wfADetail: WorkflowDetailResponse = {
      projection: 'jstack-managed-v1',
      graph: { version: 1, status: 'ACTIVE' },
      workflow: {
        id: 'wf-a',
        repo: 'https://github.com/jionpz/keel.git',
        status: 'RUNNING',
        request: 'jionpz/keel#11 工作流 A',
      },
      nodes: [
        {
          id: 'n-a',
          node_key: 'node-a',
          ticket_id: 'keel-wfa',
          ticket_title: '工作流 A 专属节点',
          ticket_status: 'RUNNING',
        },
      ],
      evidence: [],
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
          statuses: {
            workflow: [],
            workflowTerminal: [],
            ticket: [],
            ticketTerminal: [],
            stages: [],
          },
          managedStatusLabels: { RUNNING: '进行中' },
          managedStageLabels: {},
          managedEventLabels: {},
        })
      }
      if (url === '/api/workflows') {
        return okJson({
          repos: [{ id: 'r1', provider: 'github', repo: 'https://github.com/jionpz/keel.git' }],
          workflows: [
            {
              id: 'wf-a',
              repo: 'https://github.com/jionpz/keel.git',
              status: 'RUNNING',
              request: '工作流 A',
            },
            {
              id: 'wf-b',
              repo: 'https://github.com/jionpz/keel.git',
              status: 'RUNNING',
              request: '工作流 B',
            },
          ],
        })
      }
      if (url === '/api/workflows/wf-a') return okJson(wfADetail)
      if (url === '/api/workflows/wf-b') {
        return new Promise<Response>((resolve) => {
          resolveWfB = resolve
        })
      }
      return okJson({})
    })

    const { container } = render(<App />)
    await waitFor(() => {
      expect(screen.getByText('工作流 A 专属节点')).toBeTruthy()
    })

    // 通过 WorkflowView 下拉切换到 wf-b（仍处于加载中）
    fireEvent.mouseDown(screen.getByRole('combobox'))
    const wfBOption = await screen.findByTitle('工作流 B')
    fireEvent.click(wfBOption)

    await waitFor(() => {
      expect(screen.queryByText('工作流 A 专属节点')).toBeNull()
      expect(container.querySelector('.ant-skeleton')).toBeTruthy()
    })

    resolveWfB(
      new Response(
        JSON.stringify({
          workflow: {
            id: 'wf-b',
            repo: 'https://github.com/jionpz/keel.git',
            status: 'RUNNING',
            request: '工作流 B',
          },
          nodes: [
            {
              id: 'n-b',
              node_key: 'node-b',
              ticket_id: 'keel-wfb',
              ticket_title: '工作流 B 节点已就绪',
              ticket_status: 'RUNNING',
            },
          ],
          evidence: [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )
    await waitFor(() => {
      expect(screen.getByText('工作流 B 节点已就绪')).toBeTruthy()
    })
  })

  it('失效的 URL #item=gone 回退后立即锁定 A，后续 B 变为等待人工不会抢走焦点', async () => {
    window.location.hash = '#mode=workspace&item=gone'
    const base = makeDoneTicket(false)
    let itemBWaiting = false

    const makeDetail = (id: string, title: string, extIssue: string): TicketDetailResponse => ({
      ...base,
      ticket: { ...base.ticket, id, ticket_id: id, ticket_title: title, status: 'RUNNING' },
      node: { node_key: id, external_issue: extIssue, acceptance: [] },
    })

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input)
      const okJson = (data: unknown) =>
        new Response(JSON.stringify(data), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      if (url === '/api/meta') {
        return okJson({
          statuses: {
            workflow: [],
            workflowTerminal: [],
            ticket: [],
            ticketTerminal: [],
            stages: [],
          },
          managedStatusLabels: { RUNNING: '进行中', WAITING_HUMAN: '待确认' },
          managedStageLabels: {},
          managedEventLabels: {},
        })
      }
      if (url === '/api/workflows') {
        return okJson({
          repos: [{ id: 'r1', provider: 'github', repo: 'https://github.com/jionpz/keel.git' }],
          workflows: [
            {
              id: 'wf-lock',
              repo: 'https://github.com/jionpz/keel.git',
              status: 'RUNNING',
              tickets: [
                {
                  node_key: 'a',
                  ticket_task_id: 't-a',
                  ticket_id: 'keel-a',
                  external_issue: 'jionpz/keel#10',
                  ticket_title: '工作项 A',
                  ticket_status: 'RUNNING',
                },
                {
                  node_key: 'b',
                  ticket_task_id: 't-b',
                  ticket_id: 'keel-b',
                  external_issue: 'jionpz/keel#11',
                  ticket_title: '工作项 B',
                  ticket_status: itemBWaiting ? 'WAITING_HUMAN' : 'RUNNING',
                  waiting_human: itemBWaiting ? 1 : 0,
                },
              ],
            },
          ],
        })
      }
      if (url === '/api/tickets/t-a') return okJson(makeDetail('t-a', '工作项 A', 'jionpz/keel#10'))
      if (url === '/api/tickets/t-b') return okJson(makeDetail('t-b', '工作项 B', 'jionpz/keel#11'))
      return okJson({})
    })

    render(<App />)
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '#10 工作项 A' })).toBeTruthy()
      expect(window.location.hash).toContain('item=t-a')
    })

    // 下一轮同步中 B 变成 WAITING_HUMAN，必须先等到 B 的「待你处理」实际渲染，再断言 A 仍被锁定
    itemBWaiting = true
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    await waitFor(() => {
      expect(screen.getByTitle('#11 工作项 B（待你处理）')).toBeTruthy()
      expect(screen.getByRole('heading', { name: '#10 工作项 A' })).toBeTruthy()
      expect(screen.queryByRole('heading', { name: '#11 工作项 B' })).toBeNull()
      expect(window.location.hash).toContain('item=t-a')
    })
  })

  it('切到工作流再切回工作台不会重复消费已处理的 focusRequest', async () => {
    const base = makeDoneTicket(false)
    const detail: TicketDetailResponse = {
      ...base,
      ticket: { ...base.ticket, id: 't-jump', current_stage: 'execute', status: 'RUNNING' },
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

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input)
      const okJson = (data: unknown) =>
        new Response(JSON.stringify(data), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      if (url === '/api/meta') {
        return okJson({
          statuses: {
            workflow: [],
            workflowTerminal: [],
            ticket: [],
            ticketTerminal: [],
            stages: [],
          },
          managedStatusLabels: { RUNNING: '进行中' },
          managedStageLabels: { execute: '开发' },
          managedEventLabels: {},
        })
      }
      if (url === '/api/workflows') {
        return okJson({
          repos: [{ id: 'r1', provider: 'github', repo: 'https://github.com/jionpz/keel.git' }],
          workflows: [
            {
              id: 'wf-jump2',
              repo: 'https://github.com/jionpz/keel.git',
              status: 'RUNNING',
              tickets: [
                {
                  node_key: 'jump2',
                  ticket_task_id: 't-jump',
                  ticket_id: 'keel-jump',
                  external_issue: 'jionpz/keel#200',
                  ticket_title: '跳转不重放',
                  ticket_status: 'RUNNING',
                  current_stage: 'execute',
                },
              ],
            },
          ],
        })
      }
      if (url === '/api/tickets/t-jump') return okJson(detail)
      return okJson({
        workflow: { id: 'wf-jump2', repo: 'https://github.com/jionpz/keel.git', status: 'RUNNING' },
        nodes: [],
        evidence: [],
      })
    })

    render(<App />)
    await waitFor(() => {
      expect(screen.getByText('在中栏查看最近事件')).toBeTruthy()
    })

    fireEvent.click(screen.getByText('在中栏查看最近事件'))
    await waitFor(() => {
      expect(screen.getAllByText('执行中信号').length).toBeGreaterThan(0)
      expect(scrollSpy).toHaveBeenCalledTimes(1)
    })

    // 切回阶段概览后，再切换顶部「工作流」并切回「工作台」，应仍停留在「阶段概览」
    fireEvent.click(screen.getByText('阶段概览'))
    await waitFor(() => {
      expect(screen.queryByText('执行中信号')).toBeNull()
    })

    fireEvent.click(screen.getByText('工作流'))
    await waitFor(() => {
      expect(screen.getByText('工作流编排')).toBeTruthy()
    })

    fireEvent.click(screen.getByText('工作台'))
    await waitFor(() => {
      expect(screen.getByText('在中栏查看最近事件')).toBeTruthy()
    })
    expect(screen.queryByText('执行中信号')).toBeNull()
    expect(scrollSpy).toHaveBeenCalledTimes(1)
  })

  it('全局 Ctrl+K 在 IME 组合输入期间不触发命令面板', async () => {
    const cleanupStub = stubConsoleForTicket(makeDoneTicket(false))
    render(<App />)
    await waitFor(() => {
      expect(screen.getByTestId('global-search-trigger')).toBeTruthy()
    })

    fireEvent.keyDown(window, { key: 'k', ctrlKey: true, isComposing: true, keyCode: 229 })
    expect(screen.queryByRole('listbox')).toBeNull()

    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    await waitFor(() => {
      expect(screen.getByRole('listbox')).toBeTruthy()
    })
    cleanupStub()
  })

  it('CommandPalette 打开且未按键移动时，轮询重排列表仍锁定初始默认高亮项', async () => {
    const alpha: WorkItem = {
      id: 'item-alpha',
      title: 'Alpha 任务',
      shortRef: '#101',
      status: 'RUNNING',
      repo: 'jionpz/keel',
      item_type: 'ticket',
      ticket_task_id: 'item-alpha',
      updated_at: '2026-11-28T09:00:00Z',
      raw: { id: 'item-alpha', ticket_title: 'Alpha 任务', status: 'RUNNING' },
    }
    const beta: WorkItem = {
      id: 'item-beta',
      title: 'Beta 任务',
      shortRef: '#102',
      status: 'RUNNING',
      repo: 'jionpz/keel',
      item_type: 'ticket',
      ticket_task_id: 'item-beta',
      updated_at: '2026-11-28T09:00:00Z',
      raw: { id: 'item-beta', ticket_title: 'Beta 任务', status: 'RUNNING' },
    }

    const { rerender } = render(
      <CommandPalette
        open
        onClose={() => {}}
        items={[alpha, beta]}
        projects={[]}
        workflows={[]}
        meta={null}
        isDark={false}
        onSelectItem={() => {}}
        onSelectProject={() => {}}
        onSelectWorkflow={() => {}}
        onChangeViewMode={() => {}}
        onToggleTheme={() => {}}
        onManualRefresh={() => {}}
      />,
    )

    await waitFor(() => {
      const opts = screen.getAllByRole('option')
      expect(opts[0]?.getAttribute('aria-selected')).toBe('true')
      expect(opts[0]?.textContent).toContain('Alpha 任务')
    })

    // 后台轮询把 Beta 排到最前，原默认高亮的 Alpha 必须继续保持 aria-selected="true"
    rerender(
      <CommandPalette
        open
        onClose={() => {}}
        items={[beta, alpha]}
        projects={[]}
        workflows={[]}
        meta={null}
        isDark={false}
        onSelectItem={() => {}}
        onSelectProject={() => {}}
        onSelectWorkflow={() => {}}
        onChangeViewMode={() => {}}
        onToggleTheme={() => {}}
        onManualRefresh={() => {}}
      />,
    )

    await waitFor(() => {
      const selected = screen
        .getAllByRole('option')
        .find((el) => el.getAttribute('aria-selected') === 'true')
      expect(selected?.textContent).toContain('Alpha 任务')
    })
  })

  it('READY 状态保持 neutral 语义一致，WAITING_HUMAN 决策选项与 RightInspector 校验联动', async () => {
    expect(statusToneOf('READY')).toBe('neutral')
    const base = makeDoneTicket(false)
    const readyVm = buildTicketViewModel(
      {
        ...base,
        ticket: { ...base.ticket, status: 'READY', current_stage: 'execute' },
        stages: [],
      },
      null,
    )
    expect(readyVm.statusTone).toBe('neutral')
    expect(readyVm.inspector.bannerTone).toBe('neutral')
  })

  it('慢详情请求期间工作流列表重排，不会重复触发请求或一直卡在骨架屏', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const base = makeDoneTicket(false)
      const targetDetail: TicketDetailResponse = {
        ...base,
        ticket: { ...base.ticket, id: 't-slow', ticket_title: '慢加载工作项', status: 'RUNNING' },
        node: { node_key: 'slow', external_issue: 'jionpz/keel#310', acceptance: [] },
      }
      let detailCalls = 0
      let workflowCalls = 0
      let resolveDetail!: (res: Response) => void
      let reorderWorkflows = false

      vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
        const url = String(input)
        const okJson = (data: unknown) =>
          new Response(JSON.stringify(data), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        if (url === '/api/meta') {
          return okJson({
            statuses: {
              workflow: [],
              workflowTerminal: [],
              ticket: [],
              ticketTerminal: [],
              stages: [],
            },
            managedStatusLabels: { RUNNING: '进行中' },
            managedStageLabels: {},
            managedEventLabels: {},
          })
        }
        if (url === '/api/workflows') {
          workflowCalls += 1
          const wfFirst = {
            id: 'wf-1',
            repo: 'https://github.com/jionpz/keel.git',
            status: 'RUNNING',
            tickets: [
              {
                node_key: 'slow',
                ticket_task_id: 't-slow',
                ticket_id: 'keel-slow',
                external_issue: 'jionpz/keel#310',
                ticket_title: '慢加载工作项',
                ticket_status: 'RUNNING',
              },
            ],
          }
          const wfSecond = {
            id: 'wf-2',
            repo: 'https://github.com/jionpz/keel.git',
            status: 'RUNNING',
            tickets: [],
          }
          return okJson({ workflows: reorderWorkflows ? [wfSecond, wfFirst] : [wfFirst, wfSecond] })
        }
        if (url === '/api/tickets/t-slow') {
          detailCalls += 1
          return new Promise<Response>((resolve) => {
            resolveDetail = resolve
          })
        }
        return okJson({})
      })

      render(<App />)
      await waitFor(() => {
        expect(detailCalls).toBe(1)
        expect(workflowCalls).toBe(1)
      })

      // 5s 静默轮询触发 workflows 顺序重排（wf-2 排到 wf-1 前面），不应重发 t-slow 详情请求
      reorderWorkflows = true
      await vi.advanceTimersByTimeAsync(5100)
      await waitFor(() => {
        expect(workflowCalls).toBeGreaterThanOrEqual(2)
        expect(detailCalls).toBe(1)
      })

      resolveDetail(
        new Response(JSON.stringify(targetDetail), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      await waitFor(() => {
        expect(screen.getByRole('heading', { name: '#310 慢加载工作项' })).toBeTruthy()
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('/api/workflows 503 时保留有效深链 #item=t-deep 不改写，恢复后准确打开目标 Ticket', async () => {
    window.location.hash = '#mode=workspace&item=t-deep'
    const base = makeDoneTicket(false)
    const deepDetail: TicketDetailResponse = {
      ...base,
      ticket: { ...base.ticket, id: 't-deep', ticket_title: '目标深链 Ticket', status: 'RUNNING' },
      node: { node_key: 'deep', external_issue: 'jionpz/keel#401', acceptance: [] },
    }
    let wfAttempt = 0

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input)
      const okJson = (data: unknown) =>
        new Response(JSON.stringify(data), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      if (url === '/api/meta') {
        return okJson({
          statuses: {
            workflow: [],
            workflowTerminal: [],
            ticket: [],
            ticketTerminal: [],
            stages: [],
          },
          managedStatusLabels: { RUNNING: '进行中' },
          managedStageLabels: {},
          managedEventLabels: {},
        })
      }
      if (url === '/api/workflows') {
        wfAttempt += 1
        if (wfAttempt === 1) {
          return new Response(JSON.stringify({ error: 'temporary 503' }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          })
        }
        return okJson({
          repos: [{ id: 'r1', provider: 'github', repo: 'https://github.com/jionpz/keel.git' }],
          workflows: [
            {
              id: 'wf-deep',
              repo: 'https://github.com/jionpz/keel.git',
              status: 'RUNNING',
              tickets: [
                {
                  node_key: 'deep',
                  ticket_task_id: 't-deep',
                  ticket_id: 'keel-deep',
                  external_issue: 'jionpz/keel#401',
                  ticket_title: '目标深链 Ticket',
                  ticket_status: 'RUNNING',
                },
              ],
            },
          ],
        })
      }
      if (url === '/api/tickets/t-deep') return okJson(deepDetail)
      return okJson({})
    })

    render(<App />)
    await waitFor(() => {
      expect(screen.getByText('目标工作项暂不可用')).toBeTruthy()
      expect(screen.queryByRole('button', { name: /暂\s*停/ })).toBeNull()
      expect(window.location.hash).toContain('item=t-deep')
    })

    // 刷新恢复后立刻切到目标深链 t-deep
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '#401 目标深链 Ticket' })).toBeTruthy()
      expect(window.location.hash).toContain('item=t-deep')
    })
  })

  it('loadRecords 乱序响应时，迟到的第一轮列表不能覆盖第二轮新列表', async () => {
    let resolveFirstWorkflows!: (res: Response) => void
    let wfCall = 0
    const base = makeDoneTicket(false)

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input)
      const okJson = (data: unknown) =>
        new Response(JSON.stringify(data), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      if (url === '/api/meta') {
        return okJson({
          statuses: {
            workflow: [],
            workflowTerminal: [],
            ticket: [],
            ticketTerminal: [],
            stages: [],
          },
          managedStatusLabels: { RUNNING: '进行中' },
          managedStageLabels: {},
          managedEventLabels: {},
        })
      }
      if (url === '/api/workflows') {
        wfCall += 1
        if (wfCall === 1) {
          return new Promise<Response>((resolve) => {
            resolveFirstWorkflows = resolve
          })
        }
        return okJson({
          repos: [{ id: 'r1', provider: 'github', repo: 'https://github.com/jionpz/keel.git' }],
          workflows: [
            {
              id: 'wf-new',
              repo: 'https://github.com/jionpz/keel.git',
              status: 'RUNNING',
              tickets: [
                {
                  node_key: 'new',
                  ticket_task_id: 'ticket-new',
                  ticket_id: 'keel-new',
                  ticket_title: '最新列表 Ticket',
                  ticket_status: 'RUNNING',
                },
              ],
            },
          ],
        })
      }
      const tid = url.split('/').at(-1) ?? 'ticket-new'
      return okJson({
        ...base,
        ticket: {
          ...base.ticket,
          id: tid,
          ticket_title: tid === 'ticket-old' ? '迟到旧 Ticket' : '最新列表 Ticket',
          status: 'RUNNING',
        },
        node: { node_key: tid, external_issue: null, acceptance: [] },
      })
    })

    render(<App />)
    await waitFor(() => {
      expect(wfCall).toBe(1)
    })

    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /最新列表 Ticket/ })).toBeTruthy()
    })

    resolveFirstWorkflows(
      new Response(
        JSON.stringify({
          repos: [{ id: 'r1', provider: 'github', repo: 'https://github.com/jionpz/keel.git' }],
          workflows: [
            {
              id: 'wf-old',
              repo: 'https://github.com/jionpz/keel.git',
              status: 'RUNNING',
              tickets: [
                {
                  node_key: 'old',
                  ticket_task_id: 'ticket-old',
                  ticket_id: 'keel-old',
                  ticket_title: '迟到旧 Ticket',
                  ticket_status: 'RUNNING',
                },
              ],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByRole('heading', { name: /最新列表 Ticket/ })).toBeTruthy()
    expect(screen.queryByText('迟到旧 Ticket')).toBeNull()
  })

  it('切回阶段概览后第二次点击「在中栏查看最近事件」仍能正常滚动并高亮跳转', async () => {
    const base = makeDoneTicket(false)
    const detail: TicketDetailResponse = {
      ...base,
      ticket: { ...base.ticket, id: 't-jump-2x', current_stage: 'execute', status: 'RUNNING' },
      stages: [stageRecord({ stage: 'execute', status: 'RUNNING', ended_at: null })],
      events: [
        {
          seq: 1,
          task_id: 't-jump-2x',
          type: 'ManagedTicketStageStarted',
          payload: { stage: 'execute', attempt: 1 },
          occurred_at: '2026-11-28T09:30:00Z',
        },
        {
          seq: 2,
          task_id: 't-jump-2x',
          type: 'ManagedTicketProgress',
          payload: { stage: 'execute', stageId: 's-execute', attempt: 1, message: '连续跳转信号' },
          occurred_at: '2026-11-28T09:31:00Z',
        },
      ],
    }
    const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView')

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input)
      const okJson = (data: unknown) =>
        new Response(JSON.stringify(data), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      if (url === '/api/meta') {
        return okJson({
          statuses: {
            workflow: [],
            workflowTerminal: [],
            ticket: [],
            ticketTerminal: [],
            stages: [],
          },
          managedStatusLabels: { RUNNING: '进行中' },
          managedStageLabels: { execute: '开发' },
          managedEventLabels: {},
        })
      }
      if (url === '/api/workflows') {
        return okJson({
          repos: [{ id: 'r1', provider: 'github', repo: 'https://github.com/jionpz/keel.git' }],
          workflows: [
            {
              id: 'wf-jump-2x',
              repo: 'https://github.com/jionpz/keel.git',
              status: 'RUNNING',
              tickets: [
                {
                  node_key: 'jump2x',
                  ticket_task_id: 't-jump-2x',
                  ticket_id: 'keel-jump-2x',
                  external_issue: 'jionpz/keel#205',
                  ticket_title: '二次跳转测试',
                  ticket_status: 'RUNNING',
                  current_stage: 'execute',
                },
              ],
            },
          ],
        })
      }
      if (url === '/api/tickets/t-jump-2x') return okJson(detail)
      return okJson({})
    })

    render(<App />)
    await waitFor(() => {
      expect(screen.getByText('在中栏查看最近事件')).toBeTruthy()
    })

    fireEvent.click(screen.getByText('在中栏查看最近事件'))
    await waitFor(() => {
      expect(scrollSpy).toHaveBeenCalledTimes(1)
    })

    fireEvent.click(screen.getByText('阶段概览'))
    await waitFor(() => {
      expect(screen.queryByText('连续跳转信号')).toBeNull()
    })

    // 第二次点击「在中栏查看最近事件」，递增的 focusSeqRef 确保仍会再次触发跳转
    fireEvent.click(screen.getByText('在中栏查看最近事件'))
    await waitFor(() => {
      expect(screen.getAllByText('连续跳转信号').length).toBeGreaterThan(0)
      expect(scrollSpy).toHaveBeenCalledTimes(2)
    })
  })

  it('右栏宽度在窄屏重载、跨断点拉伸与拖拽期间均与 ARIA 及 CSS 变量保持一致', async () => {
    const origWidth = window.innerWidth
    try {
      localStorage.setItem('keel-pane-widths', JSON.stringify({ left: 250, right: 280 }))
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 })

      const cleanupStub = stubConsoleForTicket(makeDoneTicket(false))
      const { container } = render(<App />)

      await waitFor(() => {
        const rightSplitter = screen.getByRole('separator', {
          name: '调整右侧检查器宽度（双击恢复默认）',
        })
        expect(rightSplitter.getAttribute('aria-valuenow')).toBe('280')
        expect(rightSplitter.getAttribute('aria-valuemin')).toBe('280')
        expect(rightSplitter.getAttribute('aria-valuemax')).toBe('360')
        const ws = container.querySelector('.keel-workspace') as HTMLElement
        expect(ws.style.getPropertyValue('--keel-right-w')).toBe('280px')
      })

      // 窗口拉宽到 1440px，CSS 与 ARIA 同步夹紧至桌面最小值 300
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
      fireEvent(window, new Event('resize'))
      await waitFor(() => {
        const rightSplitter = screen.getByRole('separator', {
          name: '调整右侧检查器宽度（双击恢复默认）',
        })
        expect(rightSplitter.getAttribute('aria-valuenow')).toBe('300')
        expect(rightSplitter.getAttribute('aria-valuemin')).toBe('300')
        const ws = container.querySelector('.keel-workspace') as HTMLElement
        expect(ws.style.getPropertyValue('--keel-right-w')).toBe('300px')
      })

      // 拖拽期间（松手之前），CSS 变量与 aria-valuenow 应同步更新为 370
      const rightSplitter = screen.getByRole('separator', {
        name: '调整右侧检查器宽度（双击恢复默认）',
      })
      fireEvent.pointerDown(rightSplitter, { clientX: 500, pointerId: 1 })
      fireEvent.pointerMove(rightSplitter, { clientX: 430, pointerId: 1 })
      await waitFor(() => {
        expect(rightSplitter.getAttribute('aria-valuenow')).toBe('370')
        const ws = container.querySelector('.keel-workspace') as HTMLElement
        expect(ws.style.getPropertyValue('--keel-right-w')).toBe('370px')
      })

      // 按住拖拽期间将窗口拖到 500 后缩小到 1000px，必须即时夹紧 ARIA 与 CSS 变量为 360
      fireEvent.pointerMove(rightSplitter, { clientX: 300, pointerId: 1 })
      await waitFor(() => {
        expect(rightSplitter.getAttribute('aria-valuenow')).toBe('500')
      })
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 })
      fireEvent(window, new Event('resize'))
      await waitFor(() => {
        expect(rightSplitter.getAttribute('aria-valuemax')).toBe('360')
        expect(rightSplitter.getAttribute('aria-valuenow')).toBe('360')
        const ws = container.querySelector('.keel-workspace') as HTMLElement
        expect(ws.style.getPropertyValue('--keel-right-w')).toBe('360px')
      })

      // 跨断点夹紧后继续向内拖 20px，应以 360 为新起点直接收窄至 340
      fireEvent.pointerMove(rightSplitter, { clientX: 320, pointerId: 1 })
      await waitFor(() => {
        expect(rightSplitter.getAttribute('aria-valuenow')).toBe('340')
        const ws = container.querySelector('.keel-workspace') as HTMLElement
        expect(ws.style.getPropertyValue('--keel-right-w')).toBe('340px')
      })
      fireEvent.pointerUp(rightSplitter, { clientX: 320, pointerId: 1 })
      cleanupStub()
    } finally {
      localStorage.removeItem('keel-pane-widths')
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: origWidth })
    }
  })

  it('managed 终态与 PAUSED 语义色及标签互不遮盖', () => {
    expect(statusToneOf('FAILED')).toBe('failed')
    expect(statusToneOf('CANCELLED')).toBe('failed')
    expect(statusToneOf('DONE')).toBe('done')
    expect(statusToneOf('PAUSED')).toBe('paused')
    expect(statusToneOf('PR_OPENED')).toBe('running')
    expect(
      statusDisplayLabel({
        id: 't-cancelled',
        title: '已取消 Ticket',
        shortRef: '#12',
        status: 'CANCELLED',
        repo: 'jionpz/keel',
        item_type: 'ticket',
        updated_at: '2026-11-28T09:05:00Z',
        raw: { ticket_task_id: 't-cancelled', ticket_status: 'CANCELLED' },
      }),
    ).toBe('已取消')
  })

  it('列表请求超过 5 秒时，静默轮询复用在途请求而不丢弃慢响应', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      let wfCalls = 0
      let resolveFirstWorkflows!: (res: Response) => void
      const base = makeDoneTicket(false)

      vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
        const url = String(input)
        const okJson = (data: unknown) =>
          new Response(JSON.stringify(data), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        if (url === '/api/meta') {
          return okJson({
            statuses: {
              workflow: [],
              workflowTerminal: [],
              ticket: [],
              ticketTerminal: [],
              stages: [],
            },
            managedStatusLabels: { RUNNING: '进行中' },
            managedStageLabels: {},
            managedEventLabels: {},
          })
        }
        if (url === '/api/workflows') {
          wfCalls += 1
          if (wfCalls === 1) {
            return new Promise<Response>((resolve) => {
              resolveFirstWorkflows = resolve
            })
          }
          return okJson({ workflows: [], repos: [] })
        }
        return okJson({
          ...base,
          ticket: {
            ...base.ticket,
            id: 'slow-ticket-1',
            ticket_title: '慢列表最终返回的 Ticket',
            status: 'RUNNING',
          },
          node: { node_key: 'slow', external_issue: null, acceptance: [] },
        })
      })

      render(<App />)
      await waitFor(() => {
        expect(wfCalls).toBe(1)
      })

      await vi.advanceTimersByTimeAsync(5100)
      expect(wfCalls).toBe(1)

      resolveFirstWorkflows(
        new Response(
          JSON.stringify({
            repos: [{ id: 'r1', provider: 'github', repo: 'https://github.com/jionpz/keel.git' }],
            workflows: [
              {
                id: 'wf-slow',
                repo: 'https://github.com/jionpz/keel.git',
                status: 'RUNNING',
                tickets: [
                  {
                    node_key: 'slow',
                    ticket_task_id: 'slow-ticket-1',
                    ticket_id: 'keel-slow',
                    ticket_title: '慢列表最终返回的 Ticket',
                    ticket_status: 'RUNNING',
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )

      await waitFor(() => {
        expect(screen.getByRole('heading', { name: /慢列表最终返回的 Ticket/ })).toBeTruthy()
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('WorkflowView 选中 wf-a 时，首项工作流交替重排不重复打断慢图谱响应', async () => {
    window.location.hash = '#mode=workflow&workflow=wf-a'
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      let graphCalls = 0
      let resolveGraph!: (res: Response) => void
      let flipOrder = false

      vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
        const url = String(input)
        const okJson = (data: unknown) =>
          new Response(JSON.stringify(data), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        if (url === '/api/meta') {
          return okJson({
            statuses: {
              workflow: [],
              workflowTerminal: [],
              ticket: [],
              ticketTerminal: [],
              stages: [],
            },
            managedStatusLabels: { RUNNING: '进行中' },
            managedStageLabels: {},
            managedEventLabels: {},
          })
        }
        if (url === '/api/workflows') {
          const wfA = {
            id: 'wf-a',
            repo: 'https://github.com/jionpz/keel.git',
            status: 'RUNNING',
            request: '工作流 A',
          }
          const wfB = {
            id: 'wf-b',
            repo: 'https://github.com/jionpz/keel.git',
            status: 'RUNNING',
            request: '工作流 B',
          }
          return okJson({
            repos: [{ id: 'r1', provider: 'github', repo: 'https://github.com/jionpz/keel.git' }],
            workflows: flipOrder ? [wfB, wfA] : [wfA, wfB],
          })
        }
        if (url === '/api/workflows/wf-a') {
          graphCalls += 1
          return new Promise<Response>((resolve) => {
            resolveGraph = resolve
          })
        }
        return okJson({})
      })

      render(<App />)
      await waitFor(() => {
        expect(graphCalls).toBe(1)
      })

      flipOrder = true
      await vi.advanceTimersByTimeAsync(5100)
      expect(graphCalls).toBe(1)

      resolveGraph(
        new Response(
          JSON.stringify({
            projection: 'jstack-managed-v1',
            graph: { version: 1, status: 'ACTIVE' },
            workflow: {
              id: 'wf-a',
              repo: 'https://github.com/jionpz/keel.git',
              status: 'RUNNING',
              request: '工作流 A',
            },
            nodes: [
              {
                id: 'n1',
                node_key: 'n1',
                ticket_id: 'keel-g1',
                ticket_title: '图谱节点首屏成功',
                ticket_status: 'RUNNING',
              },
            ],
            evidence: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )

      await waitFor(() => {
        expect(screen.getByText('图谱节点首屏成功')).toBeTruthy()
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('无显式 #item 时锁定首项 alpha，后续 B 变为待人工也不抢走焦点', async () => {
    let round = 0
    const base = makeDoneTicket(false)
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input)
      const okJson = (data: unknown) =>
        new Response(JSON.stringify(data), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      if (url === '/api/meta') {
        return okJson({
          statuses: {
            workflow: [],
            workflowTerminal: [],
            ticket: [],
            ticketTerminal: [],
            stages: [],
          },
          managedStatusLabels: { RUNNING: '进行中', WAITING_HUMAN: '待你处理' },
          managedStageLabels: {},
          managedEventLabels: {},
        })
      }
      if (url === '/api/workflows') {
        round += 1
        return okJson({
          repos: [{ id: 'r1', provider: 'github', repo: 'https://github.com/jionpz/keel.git' }],
          workflows: [
            {
              id: 'wf-lock-alpha',
              repo: 'https://github.com/jionpz/keel.git',
              status: round > 1 ? 'WAITING_HUMAN' : 'RUNNING',
              waiting_human: round > 1 ? 1 : 0,
              tickets: [
                {
                  node_key: 'alpha',
                  ticket_task_id: 'alpha',
                  ticket_id: 'keel-alpha',
                  ticket_title: 'Alpha 任务',
                  ticket_status: 'RUNNING',
                },
                {
                  node_key: 'beta',
                  ticket_task_id: 'beta',
                  ticket_id: 'keel-beta',
                  ticket_title: 'Beta 待审核',
                  ticket_status: round > 1 ? 'WAITING_HUMAN' : 'RUNNING',
                  decision_status: round > 1 ? 'WAITING_HUMAN' : null,
                },
              ],
            },
          ],
        })
      }
      const tid = url.split('/').at(-1) ?? 'alpha'
      return okJson({
        ...base,
        ticket: {
          ...base.ticket,
          id: tid,
          ticket_title: tid === 'beta' ? 'Beta 待审核' : 'Alpha 任务',
          status: tid === 'beta' && round > 1 ? 'WAITING_HUMAN' : 'RUNNING',
        },
        node: { node_key: tid, external_issue: null, acceptance: [] },
      })
    })

    render(<App />)
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /Alpha 任务/ })).toBeTruthy()
      expect(window.location.hash).toContain('item=alpha')
    })

    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    await waitFor(() => {
      expect(screen.getByTitle(/Beta 待审核（待你处理）/)).toBeTruthy()
      expect(screen.getByRole('heading', { name: /Alpha 任务/ })).toBeTruthy()
      expect(window.location.hash).toContain('item=alpha')
    })
  })

  it('完整同步之后再次发生 503 导致原目标暂缺时，保留原深链并隐藏回退写入控件', async () => {
    window.location.hash = '#mode=workspace&item=target'
    let failRefresh = false
    const writes: string[] = []
    const base = makeDoneTicket(false)

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST') {
        writes.push(url)
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      const okJson = (data: unknown) =>
        new Response(JSON.stringify(data), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      if (url === '/api/meta') {
        return okJson({
          statuses: {
            workflow: [],
            workflowTerminal: [],
            ticket: [],
            ticketTerminal: [],
            stages: [],
          },
          managedStatusLabels: { RUNNING: '进行中' },
          managedStageLabels: {},
          managedEventLabels: {},
        })
      }
      if (url === '/api/workflows') {
        if (failRefresh) {
          return new Response(JSON.stringify({ error: 'temporary 503' }), { status: 503 })
        }
        return okJson({
          repos: [{ id: 'r1', provider: 'github', repo: 'https://github.com/jionpz/keel.git' }],
          workflows: [
            {
              id: 'wf-target',
              repo: 'https://github.com/jionpz/keel.git',
              status: 'RUNNING',
              tickets: [
                {
                  node_key: 'target',
                  ticket_task_id: 'target',
                  ticket_id: 'keel-target',
                  ticket_title: '原目标任务',
                  ticket_status: 'RUNNING',
                },
                {
                  node_key: 'fallback',
                  ticket_task_id: 'fallback',
                  ticket_id: 'keel-fallback',
                  ticket_title: '无关回退任务',
                  ticket_status: 'RUNNING',
                },
              ],
            },
          ],
        })
      }
      const tid = url.split('/').at(-1) ?? 'target'
      return okJson({
        ...base,
        ticket: {
          ...base.ticket,
          id: tid,
          ticket_title: tid === 'target' ? '原目标任务' : '无关回退任务',
          status: 'RUNNING',
        },
        node: { node_key: tid, external_issue: null, acceptance: [] },
      })
    })

    render(<App />)
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /原目标任务/ })).toBeTruthy()
      expect(window.location.hash).toContain('item=target')
    })

    // 后续刷新失败且设为仅返回部分状态时，验证切回未决/保持状态
    failRefresh = true
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    await waitFor(() => {
      expect(screen.getByText(/无法加载|HTTP 503|temporary 503/)).toBeTruthy()
      expect(window.location.hash).toContain('item=target')
      expect(window.location.hash).toContain('repo=https%3A%2F%2Fgithub.com%2Fjionpz%2Fkeel.git')
      expect(window.location.hash).not.toContain('item=fallback')
      expect(writes).toHaveLength(0)
    })

    // 切换主视图时，hash 中的 mode 必须跟随更新，同时保留 item=target 与已解析 repo
    fireEvent.click(screen.getByText('工作流'))
    await waitFor(() => {
      expect(window.location.hash).toContain('mode=workflow')
      expect(window.location.hash).toContain('repo=https%3A%2F%2Fgithub.com%2Fjionpz%2Fkeel.git')
      expect(window.location.hash).toContain('item=target')
    })
  })

  it.each([
    ['merge_pr.redline', [], { redline_downgrade: currentPr }, 'rework'],
    [
      'merge_pr.elevated_review',
      [],
      {
        redline_downgrade: oldPr,
        elevated_review_downgrade: { ...currentPr, decision_request_id: prDecisionId },
      },
      'approve',
    ],
    ['merge_pr.commit_policy', [newestReady, previousReady], null, 'approve'],
    ['merge_pr.review_rework_limit', [newerFailed, newestReady, previousReady], null, 'approve'],
    ['merge_pr.spec_supplement_limit', nonReadyByUpdate, null, 'approve'],
  ] as const)(
    '%s 要求显式选择，并提交所选动作与本轮 SHA',
    async (category, targets, handoff, decision) => {
      const ticketUuid = '55555555-5555-4555-8555-555555555555'
      const workflowUuid = '66666666-6666-4666-8666-666666666666'
      const metaTag = document.createElement('meta')
      metaTag.name = 'keel-console-token'
      metaTag.content = 't2-pr-decision-token'
      document.head.appendChild(metaTag)

      window.location.hash = ''
      const posts: { url: string; body: string }[] = []

      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        const method = (init?.method ?? 'GET').toUpperCase()
        const okJson = (data: unknown) =>
          new Response(JSON.stringify(data), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        if (method === 'POST') {
          posts.push({ url, body: String(init?.body ?? '') })
          return okJson({ ok: true, taskId: ticketUuid, status: 'READY' })
        }
        if (url === '/api/meta') {
          return okJson({
            statuses: {
              workflow: [],
              workflowTerminal: [],
              ticket: [],
              ticketTerminal: [],
              stages: [],
            },
            managedStatusLabels: { WAITING_HUMAN: '等人工' },
            managedStageLabels: { land: '交付合并' },
            managedEventLabels: {},
          })
        }
        if (url === '/api/workflows') {
          return okJson({
            repos: [
              {
                id: 'r1',
                provider: 'github',
                repo: 'https://github.com/jionpz/keel.git',
                default_branch: 'main',
              },
            ],
            workflows: [
              {
                id: workflowUuid,
                repo_id: 'r1',
                repo: 'https://github.com/jionpz/keel.git',
                repo_provider: 'github',
                status: 'RUNNING',
                current_graph_version: 1,
                request: 'PR 决策演示',
                scope_paths: ['src'],
                external_issue: 'jionpz/keel#245',
                completion_target: 'merged',
                created_at: '2026-12-01T00:00:00Z',
                updated_at: '2026-12-01T00:10:00Z',
                activity_at: '2026-12-01T00:10:00Z',
                node_count: 1,
                archived_count: 0,
                waiting_human: 1,
                failed_count: 0,
                run_count: 1,
                tickets: [
                  {
                    id: 'n1',
                    node_key: 't1',
                    ticket_id: 't1',
                    ticket_title: '受控 PR 裁决',
                    status: 'WAITING_HUMAN',
                    ticket_task_id: ticketUuid,
                    ticket_status: 'WAITING_HUMAN',
                    decision_status: 'WAITING_HUMAN',
                    current_stage: 'land',
                    attempts: 1,
                    run_count: 1,
                    updated_at: '2026-12-01T00:10:00Z',
                    activity_at: '2026-12-01T00:10:00Z',
                  },
                ],
              },
            ],
          })
        }
        if (url === `/api/tickets/${ticketUuid}`) {
          const detail = makePrDecisionDetail(category, targets, handoff)
          return okJson({ ...detail, ticket: { ...detail.ticket, id: ticketUuid } })
        }
        return okJson({})
      })

      render(<App />)

      const approve = await screen.findByRole('button', { name: /批准合并当前 PR/ })
      const rework = screen.getByRole('button', { name: /带修改意见退回返工/ })
      const reject = screen.getByRole('button', { name: /否决并关闭 PR/ })
      for (const option of [approve, rework, reject]) {
        expect(option.getAttribute('aria-pressed')).toBe('false')
      }
      const submit = screen.getByRole<HTMLButtonElement>('button', {
        name: /^(?:send\s+)?提交决定$/,
      })
      expect(submit.disabled).toBe(true)
      fireEvent.click(submit)
      fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', ctrlKey: true })
      expect(posts).toHaveLength(0)

      const feedback = '补充单元测试覆盖'
      if (decision === 'rework') {
        fireEvent.click(rework)
        const submitRework = screen.getByRole<HTMLButtonElement>('button', {
          name: /^(?:send\s+)?退回返工$/,
        })
        expect(submitRework.disabled).toBe(true)
        fireEvent.change(screen.getByPlaceholderText(/输入修改意见/), {
          target: { value: feedback },
        })
        fireEvent.click(submitRework)
      } else {
        fireEvent.click(approve)
        fireEvent.click(screen.getByRole('button', { name: /^(?:send\s+)?批准合并$/ }))
      }

      await waitFor(() => {
        expect(posts).toHaveLength(1)
        expect(posts[0]?.url).toBe(`/api/tickets/${ticketUuid}/pr-decision`)
        expect(JSON.parse(posts[0]?.body ?? '{}')).toEqual({
          decision,
          head_sha: currentPr.head_sha,
          ...(decision === 'rework' ? { feedback } : {}),
        })
      })

      metaTag.remove()
    },
  )
})

describe('workflowRequest 标题拆解与 GFM Markdown 渲染', () => {
  const sampleGithubRequest = [
    'GitHub issue jionpz/keel#264：修复控制台 Issue 标题与 Markdown 渲染',
    '',
    '## 背景',
    '',
    '当前列表与详情页存在 **两处问题**：',
    '',
    '- 标题过长且重复正文',
    '- [x] 已定位 `managed-ingress` 拼接格式',
    '',
    '> 引用说明：保持事实平面只读',
    '',
    '```ts',
    'const ok = true',
    '```',
    '',
    '| 列A | 列B |',
    '| --- | --- |',
    '| v1 | v2 |',
    '',
    '![架构图](https://example.com/diagram.png)',
    '',
    '[危险链接](javascript:alert(1)) [安全文档](https://example.com/docs)',
    '',
    '## 受信任维护者补充说明',
    '- @jionpz (#comment-99): 请补充回归测试',
    '',
    '来源：https://github.com/jionpz/keel/issues/264',
  ].join('\n')

  it('parseWorkflowRequest 正确拆分 GitHub issue、多行 Markdown 与单行文本', () => {
    const parsedGh = parseWorkflowRequest(sampleGithubRequest)
    expect(parsedGh.title).toBe('修复控制台 Issue 标题与 Markdown 渲染')
    expect(parsedGh.sourceUrl).toBe('https://github.com/jionpz/keel/issues/264')
    expect(parsedGh.body).toContain('## 背景')
    expect(parsedGh.body).toContain('## 受信任维护者补充说明')
    expect(parsedGh.body).not.toContain('GitHub issue jionpz/keel#264')
    expect(parsedGh.body).not.toContain('来源：https://github.com/jionpz/keel/issues/264')

    const emptyBodyGh = parseWorkflowRequest(
      'GitHub issue jionpz/keel#265：仅标题需求\n\n来源：https://github.com/jionpz/keel/issues/265',
    )
    expect(emptyBodyGh).toEqual({
      title: '仅标题需求',
      body: null,
      sourceUrl: 'https://github.com/jionpz/keel/issues/265',
    })

    const multiLineMd = parseWorkflowRequest('# 支持多仓配置\n\n第一段说明\n- 要点 A')
    expect(multiLineMd).toEqual({
      title: '支持多仓配置',
      body: '第一段说明\n- 要点 A',
      sourceUrl: null,
    })

    const shortSingle = parseWorkflowRequest('修复登录跳转错误')
    expect(shortSingle).toEqual({
      title: '修复登录跳转错误',
      body: null,
      sourceUrl: null,
    })

    const longSingle = parseWorkflowRequest(
      '在控制台工作台支持按仓库与工单编号快速过滤任务。同时保留当前筛选条件，并在页面刷新、切换项目或重新登录后自动恢复默认视图状态。',
    )
    expect(longSingle.title).toBe('在控制台工作台支持按仓库与工单编号快速过滤任务。')
    expect(longSingle.title.length).toBeLessThanOrEqual(72)
    expect(longSingle.body).toContain('自动恢复默认视图状态')

    const veryLongNoPunct =
      '实现一个支持多仓库自动调度并保留阶段上下文和审批历史记录以及分支基线校验与增量更新能力的托管工作流后台服务模块并支持高可用集群多实例部署与故障自动切换恢复'
    const parsedLongNoPunct = parseWorkflowRequest(veryLongNoPunct)
    expect(Array.from(parsedLongNoPunct.title).length).toBe(61)
    expect(parsedLongNoPunct.title.endsWith('…')).toBe(true)
    expect(parsedLongNoPunct.body).toBe(veryLongNoPunct)
  })

  it('workItems、workflowShortTitle 与 workflowOptionLabel 去除 GitHub 前缀与正文', () => {
    const wf: WorkflowRecord = {
      id: 'wf-264',
      repo: 'https://github.com/jionpz/keel.git',
      external_issue: 'jionpz/keel#264',
      status: 'ROUTING',
      request: sampleGithubRequest,
      updated_at: '2026-12-04T10:00:00Z',
    }
    const items = workItems([wf])
    expect(items[0]?.title).toBe('修复控制台 Issue 标题与 Markdown 渲染')
    expect(items[0]?.shortRef).toBe('#264')
    expect(workflowDisplayTitle(sampleGithubRequest)).toBe('修复控制台 Issue 标题与 Markdown 渲染')
    expect(workflowShortTitle(sampleGithubRequest, 12)).toBe('修复控制台 Issue…')
    const optionLabel = workflowOptionLabel(wf)
    expect(optionLabel).toContain('#264')
    expect(optionLabel).toContain('修复控制台 Issue')
    expect(optionLabel).not.toContain('GitHub issue jionpz/keel')
    expect(optionLabel).not.toContain('## 背景')
  })

  it('buildWorkflowFallbackViewModel 与 buildTicketViewModel 正确分离标题、正文与来源链接', () => {
    const wfVm = buildWorkflowFallbackViewModel({
      projection: 'jstack-managed-v1',
      workflow: {
        id: 'wf-264',
        external_issue: 'jionpz/keel#264',
        status: 'ROUTING',
        request: sampleGithubRequest,
        baseline_commit: '78a65b8a7f7a',
      },
      graph: null,
      nodes: [],
      evidence: [],
    })
    expect(wfVm.title).toBe('#264 修复控制台 Issue 标题与 Markdown 渲染')
    expect(wfVm.sourceUrl).toBe('https://github.com/jionpz/keel/issues/264')
    expect(wfVm.objectiveMarkdown).toContain('## 背景')
    expect(wfVm.objectiveMarkdown).not.toContain('GitHub issue jionpz/keel#264')
    expect(wfVm.inspector.summaryText).not.toContain('## 背景')

    const ticketWithAcceptance = buildTicketViewModel({
      projection: 'jstack-managed-v1',
      ticket: {
        id: 't-264',
        repo_id: 'r1',
        package_digest: 'a'.repeat(64),
        ticket_id: 'keel-264',
        ticket_title: '修复标题与 Markdown 渲染',
        baseline_commit: '78a65b8',
        worktree_path: '/tmp/wt-264',
        current_stage: 'execute',
        status: 'RUNNING',
        completion_target: 'pr_ready',
        attempts: 1,
        max_attempts: 5,
        rework_count: 0,
        pending_decision_id: null,
        pending_decision_revision: null,
        last_error: null,
        handoff: null,
        created_at: '2026-12-04T10:00:00Z',
        updated_at: '2026-12-04T10:05:00Z',
        repo: 'https://github.com/jionpz/keel.git',
        repo_provider: 'github',
      },
      node: {
        node_key: 'fix-md',
        external_issue: 'jionpz/keel#264',
        acceptance: ['标题仅显示一行', '正文按 GFM 渲染'],
        workflow_request: sampleGithubRequest,
      },
      siblings: [],
      stages: [],
      events: [],
      decisions: [],
      proposals: [],
      resolutions: [],
      actions: [],
      checkTargets: [],
      evidence: [],
    })
    expect(ticketWithAcceptance.title).toBe('#264 修复标题与 Markdown 渲染')
    expect(ticketWithAcceptance.objectiveMarkdown).toBe('- 标题仅显示一行\n- 正文按 GFM 渲染')
    expect(ticketWithAcceptance.issueBodyMarkdown).toContain('## 背景')
    expect(ticketWithAcceptance.sourceUrl).toBe('https://github.com/jionpz/keel/issues/264')

    const ticketWithoutAcceptance = buildTicketViewModel({
      projection: 'jstack-managed-v1',
      ticket: {
        id: 't-264b',
        repo_id: 'r1',
        package_digest: 'a'.repeat(64),
        ticket_id: 'keel-264',
        ticket_title: '修复标题与 Markdown 渲染',
        baseline_commit: '78a65b8',
        worktree_path: '/tmp/wt-264',
        current_stage: 'execute',
        status: 'RUNNING',
        completion_target: 'pr_ready',
        attempts: 1,
        max_attempts: 5,
        rework_count: 0,
        pending_decision_id: null,
        pending_decision_revision: null,
        last_error: null,
        handoff: null,
        created_at: '2026-12-04T10:00:00Z',
        updated_at: '2026-12-04T10:05:00Z',
        repo: 'https://github.com/jionpz/keel.git',
        repo_provider: 'github',
      },
      node: {
        node_key: 'fix-md',
        external_issue: 'jionpz/keel#264',
        workflow_request: sampleGithubRequest,
      },
      siblings: [],
      stages: [],
      events: [],
      decisions: [],
      proposals: [],
      resolutions: [],
      actions: [],
      checkTargets: [],
      evidence: [],
    })
    expect(ticketWithoutAcceptance.objectiveMarkdown).toContain('## 背景')
    expect(ticketWithoutAcceptance.issueBodyMarkdown).toBeNull()
  })

  it('CenterTimeline 标题精简且按标准 GFM Markdown 渲染正文并拦截不安全链接/外链图片', () => {
    const model = buildWorkflowFallbackViewModel({
      projection: 'jstack-managed-v1',
      workflow: {
        id: 'wf-render-264',
        external_issue: 'jionpz/keel#264',
        status: 'ROUTING',
        request: sampleGithubRequest,
        baseline_commit: '78a65b8a7f7a',
      },
      graph: null,
      nodes: [],
      evidence: [],
    })

    const { container } = render(<CenterTimeline model={model} />)
    const heading = container.querySelector('h1.keel-center-title')
    expect(heading?.textContent).toBe('#264 修复控制台 Issue 标题与 Markdown 渲染')

    const sourceLink = container.querySelector('a.keel-issue-source-link')
    expect(sourceLink?.getAttribute('href')).toBe('https://github.com/jionpz/keel/issues/264')
    expect(sourceLink?.getAttribute('target')).toBe('_blank')

    const mdRoot = container.querySelector('.keel-objective-card .keel-markdown')
    expect(mdRoot).toBeTruthy()
    expect(mdRoot?.querySelector('h2')?.textContent).toBe('背景')
    expect(mdRoot?.querySelector('strong')?.textContent).toBe('两处问题')
    expect(mdRoot?.querySelectorAll('ul > li').length).toBeGreaterThanOrEqual(2)
    expect(mdRoot?.querySelector('input[type="checkbox"]')).toBeTruthy()
    expect(mdRoot?.querySelector('blockquote')?.textContent).toContain('引用说明')
    expect(mdRoot?.querySelector('pre > code')?.textContent).toContain('const ok = true')
    expect(mdRoot?.querySelector('table th')?.textContent).toBe('列A')

    const safeDocLink = Array.from(mdRoot?.querySelectorAll('a') ?? []).find(
      (a) => a.textContent === '安全文档',
    )
    expect(safeDocLink?.getAttribute('href')).toBe('https://example.com/docs')
    expect(safeDocLink?.getAttribute('target')).toBe('_blank')
    expect(safeDocLink?.getAttribute('rel')).toBe('noopener noreferrer')

    // javascript: 协议不得渲染为 <a>
    expect(mdRoot?.querySelector('a[href^="javascript:"]')).toBeNull()
    expect(mdRoot?.textContent).toContain('危险链接')

    // 外链图片转为安全外链，不渲染被 CSP 拦截的 <img>
    expect(mdRoot?.querySelector('img')).toBeNull()
    const imgLink = mdRoot?.querySelector('a.keel-md-img-link')
    expect(imgLink?.getAttribute('href')).toBe('https://example.com/diagram.png')
    expect(imgLink?.textContent).toBe('[图片：架构图]')

    // 长文本默认 3 行折叠预览（aria-expanded="false"），点击「展开看全部」后展开为「收起」
    const toggleBtn = container.querySelector('button.keel-objective-toggle')
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('false')
    expect(toggleBtn?.textContent).toBe('展开看全部')
    if (!toggleBtn) throw new Error('缺少展开看全部/收起按钮')
    fireEvent.click(toggleBtn)
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true')
    expect(toggleBtn.textContent).toBe('收起')
    fireEvent.click(toggleBtn)
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false')
  })

  it('MarkdownContent 仅放行安全位图 data URI 图片，拦截 data:image/svg+xml', () => {
    const req = [
      'GitHub issue jionpz/keel#266：验证 data URI 图片安全边界',
      '',
      '![安全位图](data:image/png;base64,iVBORw0KGgo=)',
      '![危险矢量图](data:image/svg+xml;base64,PHN2Zy8+)',
    ].join('\n')
    const model = buildWorkflowFallbackViewModel({
      projection: 'jstack-managed-v1',
      workflow: {
        id: 'wf-data-img',
        external_issue: 'jionpz/keel#266',
        status: 'ROUTING',
        request: req,
      },
      graph: null,
      nodes: [],
      evidence: [],
    })
    const { container } = render(<CenterTimeline model={model} />)
    const imgs = container.querySelectorAll('.keel-markdown img')
    expect(imgs).toHaveLength(1)
    expect(imgs[0]?.getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo=')
    expect(container.textContent).toContain('[图片：危险矢量图]')
  })

  it('WorkflowView 展示精简工作流标题、查看原 Issue 外链及可折叠 Markdown 正文', () => {
    const wf: WorkflowRecord = {
      id: 'wf-view-264',
      external_issue: 'jionpz/keel#264',
      status: 'ROUTING',
      request: sampleGithubRequest,
      baseline_commit: '78a65b8a7f7a',
      completion_target: 'pr_ready',
      updated_at: '2026-12-04T10:00:00Z',
    }
    const { container } = render(
      <WorkflowView
        workflows={[wf]}
        selectedWorkflowId={wf.id}
        detail={{
          projection: 'jstack-managed-v1',
          workflow: wf,
          graph: { version: 1, status: 'COMMITTED' },
          nodes: [],
          evidence: [],
        }}
        meta={null}
        error=""
        onSelectWorkflow={() => {}}
        onOpenTicket={() => {}}
      />,
    )
    expect(container.textContent).toContain('工作流 #264')
    expect(container.textContent).toContain('修复控制台 Issue 标题与 Markdown 渲染')
    const sourceLink = container.querySelector('a.keel-issue-source-link')
    expect(sourceLink?.getAttribute('href')).toBe('https://github.com/jionpz/keel/issues/264')

    const disclosureBtn = screen.getByRole('button', { name: /查看 Issue \/ 需求内容/ })
    expect(disclosureBtn).toBeTruthy()
    fireEvent.click(disclosureBtn)
    expect(container.querySelector('.keel-markdown h2')?.textContent).toBe('背景')
  })

  it('CommandPalette 可按正文关键字检索工作流，但结果行仅展示精简标题', () => {
    const wf: WorkflowRecord = {
      id: 'wf-cmd-264',
      repo: 'https://github.com/jionpz/keel.git',
      external_issue: 'jionpz/keel#264',
      status: 'ROUTING',
      request: sampleGithubRequest,
      updated_at: '2026-12-04T10:00:00Z',
    }
    render(
      <CommandPalette
        open
        onClose={() => {}}
        items={[]}
        projects={[]}
        workflows={[wf]}
        meta={null}
        isDark={false}
        onSelectItem={() => {}}
        onSelectProject={() => {}}
        onSelectWorkflow={() => {}}
        onChangeViewMode={() => {}}
        onToggleTheme={() => {}}
        onManualRefresh={() => {}}
      />,
    )

    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: '两处问题' } })

    const option = screen.getByRole('option')
    expect(option.textContent).toContain('#264')
    expect(option.textContent).toContain('修复控制台 Issue 标题与 Markdown 渲染')
    expect(option.textContent).not.toContain('GitHub issue jionpz/keel')
    expect(option.textContent).not.toContain('## 背景')
  })
})

describe('UX 原则回归：系统吸收复杂度与零打断交互', () => {
  it('completion_target=merged 时 PR_READY 显示「待自动合并」且 MERGED/ARCHIVED 归入已完成并从总览活跃表排除', () => {
    const wfMergedReady: WorkflowRecord = {
      id: 'wf-automerge',
      repo: 'https://github.com/jionpz/keel.git',
      status: 'RUNNING',
      completion_target: 'merged',
      tickets: [
        {
          id: 'n-ready',
          workflow_id: 'wf-automerge',
          node_key: 'n1',
          ticket_task_id: 't-ready',
          ticket_id: 'T-201',
          ticket_title: '等待自动合并',
          ticket_status: 'PR_READY',
          ticket_completion_target: 'merged',
          current_stage: 'land',
        },
        {
          id: 'n-merged',
          workflow_id: 'wf-automerge',
          node_key: 'n2',
          ticket_task_id: 't-merged',
          ticket_id: 'T-202',
          ticket_title: '已合并历史项',
          ticket_status: 'MERGED',
          ticket_completion_target: 'merged',
          current_stage: 'land',
          status: 'ARCHIVED',
        },
      ],
    }

    const items = workItems([wfMergedReady])
    const readyItem = items.find((i) => i.id === 't-ready')
    const mergedItem = items.find((i) => i.id === 't-merged')
    if (!readyItem || !mergedItem) throw new Error('missing test items')

    expect(statusDisplayLabel(readyItem, null)).toBe('待自动合并')
    expect(statusToneOf(readyItem.status, { completionTarget: readyItem.completion_target })).toBe(
      'running',
    )
    expect(isWorkItemCompleted(readyItem)).toBe(false)
    expect(isTerminalWorkItem(readyItem)).toBe(false)

    expect(statusDisplayLabel(mergedItem, null)).toBe('已合并')
    expect(isWorkItemCompleted(mergedItem)).toBe(true)
    expect(isTerminalWorkItem(mergedItem)).toBe(true)
    expect(recordKind(mergedItem)).toBe('done')

    const projects = groupByRepo(items, [], [wfMergedReady])
    render(
      <OverviewView
        stats={null}
        statsError={false}
        items={items}
        projects={projects}
        meta={null}
        onSelectItem={() => {}}
        onSelectProject={() => {}}
      />,
    )
    expect(screen.getByText(/等待自动合并/)).toBeTruthy()
    expect(screen.queryByText(/已合并历史项/)).toBeNull()
  })

  it('用户手动收起阶段卡后，后台 5s 轮询更新模型不会打断并重新展开；再次点击顶部阶段步进条可收回', () => {
    const doneBase = makeDoneTicket(false)
    const baseDetail: TicketDetailResponse = {
      ...doneBase,
      ticket: {
        ...doneBase.ticket,
        id: 't-collapse',
        ticket_id: 'T-203',
        ticket_title: '不打断用户折叠记忆测试',
        current_stage: 'verify',
        status: 'RUNNING',
      },
      node: null,
      stages: [
        stageRecord({
          id: 's-exec',
          task_id: 't-collapse',
          stage: 'execute',
          attempt: 1,
          status: 'SUCCEEDED',
          result: { claim: '第一阶段开发完成' },
          started_at: '2026-12-01T10:00:00Z',
          ended_at: '2026-12-01T10:05:00Z',
        }),
      ],
      events: [
        {
          seq: 1,
          task_id: 't-collapse',
          type: 'ManagedTicketStageCompleted',
          payload: { stage: 'execute', attempt: 1, stageId: 's-exec' },
          occurred_at: '2026-12-01T10:05:00Z',
        },
      ],
    }
    const vm1 = buildTicketViewModel(baseDetail, null)
    const { rerender, container } = render(<CenterTimeline model={vm1} />)

    // 切到「排查日志」：开发卡默认因最新事件展开（'true'），点击「开发」步进按钮收回（'false'），再点展开（'true'），再点收回（'false'）
    fireEvent.click(screen.getByText('排查日志'))
    const execBtn = container.querySelector('.keel-step-btn[title*="开发"]') as HTMLButtonElement
    expect(execBtn).toBeTruthy()
    expect(
      container
        .querySelector('#stage-card-execute button.keel-stage-head')
        ?.getAttribute('aria-expanded'),
    ).toBe('true')
    expect(container.textContent).toContain('第一阶段开发完成')
    fireEvent.click(execBtn)
    expect(
      container
        .querySelector('#stage-card-execute button.keel-stage-head')
        ?.getAttribute('aria-expanded'),
    ).toBe('false')
    fireEvent.click(execBtn)
    expect(
      container
        .querySelector('#stage-card-execute button.keel-stage-head')
        ?.getAttribute('aria-expanded'),
    ).toBe('true')
    fireEvent.click(execBtn)
    expect(
      container
        .querySelector('#stage-card-execute button.keel-stage-head')
        ?.getAttribute('aria-expanded'),
    ).toBe('false')

    // 模拟 5s 轮询推送新事件与最新阶段进展，不能把用户刚收起的卡强行再弹开
    const vm2 = buildTicketViewModel(
      {
        ...baseDetail,
        events: [
          ...baseDetail.events,
          {
            seq: 9,
            task_id: 't-collapse',
            type: 'ManagedTicketStageStarted',
            payload: { stage: 'verify', attempt: 1 },
            occurred_at: '2026-12-01T10:06:00Z',
          },
        ],
      },
      null,
    )
    rerender(<CenterTimeline model={vm2} />)
    const cardBtn = container.querySelector('#stage-card-execute button.keel-stage-head')
    expect(cardBtn).not.toBeNull()
    expect(cardBtn?.getAttribute('aria-expanded')).toBe('false')
  })

  it('PAUSED 绑 PR、PR_CHECKS_FAILED 与 Workflow 失败分别提供一键对账 / 复检 / 重试且不生成错误 CLI', async () => {
    const ticketPausedId = '11111111-1111-4111-8111-111111111111'
    const wfPausedId = '22222222-2222-4222-8222-222222222222'
    const posts: { url: string; body: string }[] = []

    const metaTag = document.createElement('meta')
    metaTag.name = 'keel-console-token'
    metaTag.content = 'ui-test-token'
    document.head.appendChild(metaTag)

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST') {
        posts.push({ url, body: String(init.body ?? '') })
        return new Response(JSON.stringify({ ok: true, status: 'OPEN' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      const okJson = (data: unknown) =>
        new Response(JSON.stringify(data), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      if (url === '/api/meta') {
        return okJson({
          statuses: {
            workflow: [],
            workflowTerminal: [],
            ticket: [],
            ticketTerminal: [],
            stages: [],
          },
          managedStatusLabels: {},
          managedStageLabels: {},
          managedEventLabels: {},
        })
      }
      if (url === '/api/workflows') {
        return okJson({
          repos: [{ id: 'r1', provider: 'github', repo: 'https://github.com/jionpz/keel.git' }],
          workflows: [
            {
              id: wfPausedId,
              repo: 'https://github.com/jionpz/keel.git',
              status: 'PAUSED',
              tickets: [
                {
                  id: 'n1',
                  workflow_id: wfPausedId,
                  node_key: 'n1',
                  ticket_task_id: ticketPausedId,
                  ticket_id: 'T-PAUSE',
                  ticket_title: '已绑 PR 的暂停项',
                  ticket_status: 'PAUSED',
                  current_stage: 'land',
                },
              ],
            },
          ],
        })
      }
      if (url === `/api/tickets/${ticketPausedId}`) {
        return okJson({
          projection: 'jstack-managed-v1',
          ticket: {
            id: ticketPausedId,
            ticket_id: 'T-PAUSE',
            ticket_title: '已绑 PR 的暂停项',
            current_stage: 'land',
            status: 'PAUSED',
            completion_target: 'pr_ready',
            last_error: '网关推送失联等待对账',
          },
          node: { id: 'n1', workflow_id: wfPausedId, node_key: 'n1', status: 'WAITING_GATEWAY' },
          siblings: [],
          stages: [],
          events: [],
          decisions: [],
          proposals: [],
          resolutions: [],
          actions: [],
          checkTargets: [
            {
              id: 'ct-1',
              pr_number: 255,
              pr_url: 'https://github.com/jionpz/keel/pull/255',
              base_branch: 'main',
              head_branch: 'ai/t-pause',
              head_sha: '9999999999999999999999999999999999999999',
              required_checks: ['ci'],
              status: 'CHECKING',
              attempts: 1,
            },
          ],
          evidence: [],
        })
      }
      return okJson({})
    })

    render(<App />)
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /核对远端 PR 状态/ })).toBeTruthy()
    })
    // 已绑 PR 时隐藏必然报 409 的恢复按钮
    expect(screen.queryByRole('button', { name: /^恢复$/ })).toBeNull()
    // 点击直接发起 /reconcile-pr
    fireEvent.click(screen.getByRole('button', { name: /核对远端 PR 状态/ }))
    await waitFor(() => {
      expect(posts.some((p) => p.url === `/api/tickets/${ticketPausedId}/reconcile-pr`)).toBe(true)
    })

    // 校验 PR_CHECKS_FAILED 模型的一键复检按钮与正确 CLI 语法
    const failedBase = makeDoneTicket(false)
    const failedVm = buildTicketViewModel(
      {
        ...failedBase,
        ticket: {
          ...failedBase.ticket,
          id: ticketPausedId,
          ticket_id: 'T-CI',
          ticket_title: 'CI 红灯项',
          current_stage: 'land',
          status: 'PR_CHECKS_FAILED',
        },
        node: null,
        checkTargets: [
          {
            id: 'ct-2',
            pr_number: 256,
            pr_url: 'https://github.com/jionpz/keel/pull/256',
            base_branch: 'main',
            head_branch: 'ai/t-ci',
            head_sha: '1234567890abcdef1234567890abcdef12345678',
            required_checks: ['ci/test'],
            status: 'FAILED',
            failure_kind: 'CHECK_RED',
            reobserve_deadline_at: null,
            attempts: 1,
            last_observed_at: '2026-12-01T10:00:00Z',
            created_at: '2026-12-01T09:50:00Z',
            last_error: 'ci/test failed',
            updated_at: '2026-12-01T10:00:00Z',
          },
        ],
      },
      null,
    )
    expect(failedVm.inspector.nextStep.inlineAction?.kind).toBe('reobserve_checks')
    expect(failedVm.inspector.cliStatusCmd).toBe(
      `pnpm keel managed ticket-status ${ticketPausedId}`,
    )
    expect(failedVm.inspector.cliTimelineCmd).toBe(
      `pnpm keel managed ticket-stages ${ticketPausedId}`,
    )

    // 校验 WorkflowView 一键重试提交到 /api/workflows/:id/retry
    const wfPaused: WorkflowRecord = {
      id: wfPausedId,
      external_issue: 'jionpz/keel#255',
      status: 'PAUSED',
      last_error: '节点失败待重试',
    }
    render(
      <WorkflowView
        workflows={[wfPaused]}
        selectedWorkflowId={wfPaused.id}
        detail={{
          projection: 'jstack-managed-v1',
          workflow: wfPaused,
          graph: { version: 1, status: 'COMMITTED' },
          nodes: [
            {
              id: 'n-fail',
              node_key: 'n1',
              ticket_id: 'T-FAIL',
              ticket_title: '失败节点',
              status: 'FAILED',
            },
          ],
          evidence: [],
        }}
        meta={null}
        error=""
        onSelectWorkflow={() => {}}
        onOpenTicket={() => {}}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /重试工作流/ }))
    await waitFor(() => {
      expect(posts.some((p) => p.url === `/api/workflows/${wfPausedId}/retry`)).toBe(true)
    })

    metaTag.remove()
  })

  it('TopBar 渲染待你处理一键跳转胶囊，ProjectSidebar 条件展示待接单队列', () => {
    const onJump = vi.fn()
    const itemA: WorkItem = {
      id: 'w1',
      item_type: 'ticket',
      title: '需要决策 A',
      shortRef: '#10',
      status: 'WAITING_HUMAN',
      repo: 'https://github.com/jionpz/keel.git',
      updated_at: '2026-12-01T10:00:00Z',
      raw: {
        id: 'n-w1',
        node_key: 'n-w1',
        ticket_task_id: 'w1',
        ticket_id: 'T-W1',
        ticket_title: '需要决策 A',
        status: 'WAITING_HUMAN',
      },
    }
    const project = {
      repo: 'https://github.com/jionpz/keel.git',
      repoId: 'r1',
      shortName: 'keel',
      provider: 'github',
      defaultBranch: 'main',
      items: [itemA],
      counts: { all: 1, stage: 0, gate: 1, done: 0, bad: 0 },
      needsYou: 1,
      runs: 0,
      nodes: 1,
      unknownRuns: 0,
      totalCostUsd: 0,
      lastUpdated: '2026-12-01T10:00:00Z',
    }
    render(
      <TopBar
        viewMode="workspace"
        onChangeViewMode={() => {}}
        projects={[project]}
        activeProject={project}
        onSelectProject={() => {}}
        activeItem={itemA}
        projectItems={[itemA]}
        onSelectItem={() => {}}
        onOpenSearch={() => {}}
        syncStatus="ok"
        syncText="刚刚更新"
        autoRefresh
        onToggleAutoRefresh={() => {}}
        onManualRefresh={() => {}}
        isDark={false}
        onToggleTheme={() => {}}
        onLogout={() => {}}
        onJumpNextNeedsHuman={onJump}
      />,
    )
    const jumpBtn = screen.getByTestId('jump-needs-human')
    expect(jumpBtn.textContent).toContain('待你处理 · 1')
    fireEvent.click(jumpBtn)
    expect(onJump).toHaveBeenCalledTimes(1)

    const queueStatus: RepoQueueStatusResponse = {
      counts: {
        running: 4,
        waiting_human: 0,
        queued_capacity: 1,
        blocked_dependency: 1,
        filtered_out: 0,
      },
      queued_capacity: [
        {
          issue_number: 260,
          issue_title: '容量排队测试',
          status: 'queued_capacity',
          reason: '已达并发上限',
          blocker_numbers: [],
          active_count: 4,
          concurrency_limit: 4,
          comment_id: null,
          first_seen_at: '2026-12-01T10:00:00Z',
          updated_at: '2026-12-01T10:00:00Z',
        },
      ],
      blocked_dependency: [
        {
          issue_number: 261,
          issue_title: '依赖阻塞测试',
          status: 'blocked_dependency',
          reason: '等待前置关闭',
          blocker_numbers: [248],
          active_count: null,
          concurrency_limit: null,
          comment_id: null,
          first_seen_at: '2026-12-01T10:00:00Z',
          updated_at: '2026-12-01T10:00:00Z',
        },
      ],
      filtered_out: [],
    }

    render(
      <ProjectSidebar
        project={project}
        items={[itemA]}
        activeItemId={itemA.id}
        meta={null}
        relations={[]}
        prs={[]}
        queueStatus={queueStatus}
        onSelectItem={() => {}}
        onJumpToTaskId={() => {}}
      />,
    )
    expect(screen.getByText('待接单队列')).toBeTruthy()
    expect(screen.getByText('2 项')).toBeTruthy()
    expect(screen.getByText(/并发已满 4\/4/)).toBeTruthy()
    expect(screen.getByText(/等待前置 #248/)).toBeTruthy()
    expect(screen.getByText(/前置 #248/)).toBeTruthy()
  })

  it('步骤条已完成时阶段卡不再矛盾显示执行中，且兼容 diff_collected.patch 与 CLI 原文展示', () => {
    const doneBase = makeDoneTicket(false)
    const vm = buildTicketViewModel(
      {
        ...doneBase,
        ticket: {
          ...doneBase.ticket,
          id: 't-consistent',
          ticket_id: 'T-CONS',
          ticket_title: '同一件事处处一样测试',
          current_stage: 'review',
          status: 'RUNNING',
        },
        node: null,
        stages: [
          stageRecord({
            id: 's-exec',
            task_id: 't-consistent',
            stage: 'execute',
            attempt: 1,
            status: 'SUCCEEDED',
            result: {
              diff_collected: {
                patch:
                  'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n',
              },
            },
          }),
        ],
        events: [
          {
            seq: 1,
            task_id: 't-consistent',
            type: 'ManagedTicketStageStarted',
            payload: { stage: 'execute', attempt: 1 },
            occurred_at: '2026-12-01T10:00:00Z',
          },
        ],
      },
      null,
    )
    expect(vm.diffPatches).toHaveLength(1)
    expect(vm.diffPatches[0]?.patch).toContain('+new')

    const { container } = render(<CenterTimeline model={vm} />)
    fireEvent.click(screen.getByText('排查日志'))
    const executeCard = container.querySelector('#stage-card-execute')
    expect(executeCard?.textContent).toContain('最终通过')
    expect(executeCard?.textContent).not.toContain('执行中')
  })

  it('阶段卡按最新 attempt 切片判断终态：attempt 1 失败后 attempt 2 重跑不再卡在未通过', () => {
    const failedThenRunning = groupTimelineByStage([
      {
        id: 'e1',
        timeIso: '2026-12-01T10:00:00Z',
        actorName: '执行',
        actorKind: 'system',
        tagLabel: '阶段',
        summary: '尝试 #1 失败',
        isToolEvent: false,
        rawType: 'ManagedTicketStageFailed',
        payload: { stage: 'execute', attempt: 1, stageId: 's1' },
      },
      {
        id: 'e2',
        timeIso: '2026-12-01T10:05:00Z',
        actorName: '执行',
        actorKind: 'system',
        tagLabel: '阶段',
        summary: '开始尝试 #2',
        isToolEvent: false,
        rawType: 'ManagedTicketStageStarted',
        payload: { stage: 'execute', attempt: 2, stageId: 's2' },
      },
    ])
    expect(failedThenRunning[0]?.tone).toBe('running')
    expect(failedThenRunning[0]?.statusLabel).toBe('执行中')

    const passedThenRework = groupTimelineByStage([
      {
        id: 'e3',
        timeIso: '2026-12-01T10:00:00Z',
        actorName: '执行',
        actorKind: 'system',
        tagLabel: '阶段',
        summary: '尝试 #1 通过',
        isToolEvent: false,
        rawType: 'ManagedTicketStageCompleted',
        payload: { stage: 'execute', attempt: 1, stageId: 's1', verdict: 'pass' },
      },
      {
        id: 'e4',
        timeIso: '2026-12-01T10:05:00Z',
        actorName: '执行',
        actorKind: 'system',
        tagLabel: '阶段',
        summary: '尝试 #2 打回返工',
        isToolEvent: false,
        rawType: 'ManagedTicketReworkRequested',
        payload: { stage: 'execute', attempt: 2, stageId: 's2', feedback: '补充测试' },
      },
    ])
    expect(passedThenRework[0]?.tone).toBe('rework')
    expect(passedThenRework[0]?.statusLabel).toBe('待返工')
  })

  it('check_reobservation 已结算目标不再弹出复检按钮，且 CLI 生成 action-check-reobserve', () => {
    const base = makeDoneTicket(true)
    const targetId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const headSha = '1234567890abcdef1234567890abcdef12345678'
    const resolvedVm = buildTicketViewModel(
      {
        ...base,
        ticket: {
          ...base.ticket,
          id: 't-reobs',
          status: 'PR_CHECKS_FAILED',
          current_stage: 'land',
        },
        checkTargets: [
          {
            id: targetId,
            pr_number: 256,
            pr_url: 'https://github.com/jionpz/keel/pull/256',
            base_branch: 'main',
            head_branch: 'ai/t-reobs',
            head_sha: headSha,
            required_checks: ['ci'],
            status: 'FAILED',
            failure_kind: 'CHECK_RED',
            reobserve_deadline_at: null,
            attempts: 1,
            last_observed_at: '2026-12-01T10:00:00Z',
            created_at: '2026-12-01T09:50:00Z',
            last_error: 'ci failed',
            updated_at: '2026-12-01T10:00:00Z',
          },
        ],
        decisions: [
          {
            id: 'dec-reobs',
            revision: 1,
            decision_key: `check.reobserve:${targetId}:1`,
            kind: 'approval',
            question: '是否复检？',
            options: [{ id: 'option-1', label: '复检' }],
            action_category: 'check_reobservation',
            status: 'RESOLVED',
            created_at: '2026-12-01T10:01:00Z',
            updated_at: '2026-12-01T10:02:00Z',
          },
        ],
      },
      null,
    )
    expect(resolvedVm.inspector.nextStep.inlineAction).toBeUndefined()

    const waitingVm = buildTicketViewModel(
      {
        ...base,
        ticket: {
          ...base.ticket,
          id: 't-reobs-wait',
          status: 'PR_CHECKS_FAILED',
          current_stage: 'land',
        },
        checkTargets: [
          {
            id: targetId,
            pr_number: 256,
            pr_url: 'https://github.com/jionpz/keel/pull/256',
            base_branch: 'main',
            head_branch: 'ai/t-reobs',
            head_sha: headSha,
            required_checks: ['ci'],
            status: 'FAILED',
            failure_kind: 'CHECK_RED',
            reobserve_deadline_at: null,
            attempts: 1,
            last_observed_at: '2026-12-01T10:00:00Z',
            created_at: '2026-12-01T09:50:00Z',
            last_error: 'ci failed',
            updated_at: '2026-12-01T10:00:00Z',
          },
        ],
        decisions: [
          {
            id: 'dec-reobs-w',
            revision: 2,
            decision_key: `check.reobserve:${targetId}:1`,
            kind: 'approval',
            question: '是否复检？',
            options: [{ id: 'option-1', label: '复检' }],
            action_category: 'check_reobservation',
            status: 'WAITING_HUMAN',
            created_at: '2026-12-01T10:01:00Z',
            updated_at: '2026-12-01T10:01:00Z',
          },
        ],
      },
      null,
    )
    expect(waitingVm.inspector.gate?.cliCommands[0]).toBe(
      `pnpm keel managed action-check-reobserve --target ${targetId} --request dec-reobs-w --revision 2 --option option-1`,
    )

    // PR_CONFLICT 不可原地重观测且前缀人话化；CHECK_NOT_TRIGGERED 可原地重观测且前缀人话化
    const conflictVm = buildTicketViewModel(
      {
        ...base,
        ticket: {
          ...base.ticket,
          id: 't-conflict',
          status: 'PR_CHECKS_FAILED',
          current_stage: 'land',
          last_error: 'PR_CONFLICT: PR #256 与基线冲突',
        },
        checkTargets: [
          {
            id: targetId,
            pr_number: 256,
            pr_url: 'https://github.com/jionpz/keel/pull/256',
            base_branch: 'main',
            head_branch: 'ai/t-conflict',
            head_sha: headSha,
            required_checks: ['ci'],
            status: 'FAILED',
            failure_kind: 'PR_CONFLICT',
            reobserve_deadline_at: null,
            attempts: 1,
            last_observed_at: '2026-12-01T10:00:00Z',
            created_at: '2026-12-01T09:50:00Z',
            last_error: 'PR_CONFLICT: PR #256 与基线冲突',
            updated_at: '2026-12-01T10:00:00Z',
          },
        ],
        decisions: [],
      },
      null,
    )
    expect(conflictVm.inspector.nextStep.inlineAction).toBeUndefined()
    expect(conflictVm.inspector.nextStep.detail).toContain('PR 合并冲突：')

    const untriggeredVm = buildTicketViewModel(
      {
        ...base,
        ticket: {
          ...base.ticket,
          id: 't-untrig',
          status: 'PR_CHECKS_FAILED',
          current_stage: 'land',
          last_error: 'CHECK_NOT_TRIGGERED: 5 分钟内未产生任何 required check',
        },
        checkTargets: [
          {
            id: targetId,
            pr_number: 256,
            pr_url: 'https://github.com/jionpz/keel/pull/256',
            base_branch: 'main',
            head_branch: 'ai/t-untrig',
            head_sha: headSha,
            required_checks: ['ci'],
            status: 'FAILED',
            failure_kind: 'CHECK_NOT_TRIGGERED',
            reobserve_deadline_at: null,
            attempts: 2,
            last_observed_at: '2026-12-01T10:00:00Z',
            created_at: '2026-12-01T09:50:00Z',
            last_error: 'CHECK_NOT_TRIGGERED: 5 分钟内未产生任何 required check',
            updated_at: '2026-12-01T10:00:00Z',
          },
        ],
        decisions: [],
      },
      null,
    )
    expect(untriggeredVm.inspector.nextStep.inlineAction?.kind).toBe('reobserve_checks')
    expect(untriggeredVm.inspector.nextStep.detail).toContain('CI 未触发：')
  })

  it('WorkflowView 按 workflowId 隔离重试反馈并在不可自动重试节点展示阻塞原因', async () => {
    const wfA: WorkflowRecord = {
      id: 'wf-a',
      external_issue: 'jionpz/keel#1',
      status: 'PAUSED',
      current_graph_version: 1,
      last_error: '节点失败',
    }
    const wfB: WorkflowRecord = {
      id: 'wf-b',
      external_issue: 'jionpz/keel#2',
      status: 'PAUSED',
      current_graph_version: 1,
      last_error: '已绑 PR 节点不可原地重试',
    }
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(JSON.stringify({ ok: true, status: 'READY' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    )
    const { rerender } = render(
      <WorkflowView
        workflows={[wfA, wfB]}
        selectedWorkflowId={wfA.id}
        detail={{
          projection: 'jstack-managed-v1',
          workflow: wfA,
          graph: { version: 1, status: 'COMMITTED' },
          nodes: [
            {
              id: 'na',
              node_key: 'n1',
              ticket_task_id: 'ta',
              ticket_id: 'TA',
              ticket_status: 'PAUSED',
              status: 'FAILED',
            },
          ],
          evidence: [],
        }}
        meta={null}
        error=""
        onSelectWorkflow={() => {}}
        onOpenTicket={() => {}}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /重试工作流/ }))
    await waitFor(() => {
      expect(screen.getByText('工作流已重新调度')).toBeTruthy()
    })

    // 切换到另一条含「已绑 PR 失败节点」的工作流：不能串入上一条的成功提示，且显示阻塞原因
    rerender(
      <WorkflowView
        workflows={[wfA, wfB]}
        selectedWorkflowId={wfB.id}
        detail={{
          projection: 'jstack-managed-v1',
          workflow: wfB,
          graph: { version: 1, status: 'COMMITTED' },
          nodes: [
            {
              id: 'nb',
              node_key: 'n2',
              ticket_task_id: 'tb',
              ticket_id: 'TB',
              ticket_status: 'PAUSED',
              has_bound_pr: true,
              status: 'FAILED',
            },
          ],
          evidence: [],
        }}
        meta={null}
        error=""
        onSelectWorkflow={() => {}}
        onOpenTicket={() => {}}
      />,
    )
    expect(screen.queryByText('工作流已重新调度')).toBeNull()
    expect(screen.queryByRole('button', { name: /重试工作流/ })).toBeNull()
    expect(screen.getByText('已关联 PR，请前往工作台同步远端状态')).toBeTruthy()
    expect(screen.getByText('不可自动重试')).toBeTruthy()
  })

  it('WorkflowView 在计划版本为 0 时显示「尚未生成」，不展示 v0', () => {
    const wfNoGraph: WorkflowRecord = {
      id: 'wf-no-graph',
      repo: 'https://github.com/jionpz/keel.git',
      status: 'ROUTING',
      request: '等待生成执行计划',
      current_graph_version: 0,
    }
    render(
      <WorkflowView
        workflows={[wfNoGraph]}
        selectedWorkflowId={wfNoGraph.id}
        detail={{
          projection: 'jstack-managed-v1',
          workflow: wfNoGraph,
          graph: null,
          nodes: [],
          evidence: [],
        }}
        meta={null}
        error=""
        onSelectWorkflow={() => {}}
        onOpenTicket={() => {}}
      />,
    )
    expect(screen.getByText('尚未生成')).toBeTruthy()
    expect(screen.queryByText(/^v0$/)).toBeNull()
  })

  it('ProjectSidebar 分离已过滤项、防空数组并在「待处理」筛选下选中子项', () => {
    const onSelectItem = vi.fn()
    const makeItem = (
      id: string,
      status: string,
      externalIssue: string,
      updatedAt: string,
    ): WorkItem => ({
      id,
      item_type: 'ticket',
      title: `任务 ${id}`,
      shortRef: `#${externalIssue.split('#')[1] ?? id}`,
      status,
      repo: 'https://github.com/jionpz/keel.git',
      external_issue: externalIssue,
      updated_at: updatedAt,
      raw: {
        id: `node-${id}`,
        node_key: id,
        ticket_task_id: id,
        ticket_id: id,
        ticket_title: `任务 ${id}`,
        external_issue: externalIssue,
        status,
        ticket_status: status,
      },
    })
    // 6 个 Issue 组触发筛选条；第一组最新是 DONE、旧子项是 WAITING_HUMAN
    const items: WorkItem[] = [
      makeItem('done-newer', 'DONE', 'jionpz/keel#100', '2026-12-02T10:00:00Z'),
      makeItem('need-older', 'WAITING_HUMAN', 'jionpz/keel#100', '2026-12-01T10:00:00Z'),
      makeItem('i2', 'DONE', 'jionpz/keel#101', '2026-12-01T09:00:00Z'),
      makeItem('i3', 'DONE', 'jionpz/keel#102', '2026-12-01T08:00:00Z'),
      makeItem('i4', 'DONE', 'jionpz/keel#103', '2026-12-01T07:00:00Z'),
      makeItem('i5', 'DONE', 'jionpz/keel#104', '2026-12-01T06:00:00Z'),
      makeItem('i6', 'DONE', 'jionpz/keel#105', '2026-12-01T05:00:00Z'),
    ]
    const project = {
      repo: 'https://github.com/jionpz/keel.git',
      repoId: 'r1',
      shortName: 'keel',
      provider: 'github',
      defaultBranch: 'main',
      items,
      counts: { all: 7, stage: 0, gate: 1, done: 6, bad: 0 },
      needsYou: 1,
      runs: 0,
      nodes: 7,
      unknownRuns: 0,
      totalCostUsd: 0,
      lastUpdated: '2026-12-02T10:00:00Z',
    }
    const queueStatus = {
      counts: {
        running: 0,
        waiting_human: 1,
        queued_capacity: 1,
        blocked_dependency: 0,
        filtered_out: 1,
      },
      queued_capacity: [
        {
          issue_number: 301,
          issue_title: '排队项',
          status: 'queued_capacity',
          reason: '达到并发上限',
          blocker_numbers: undefined as unknown as number[],
          active_count: undefined as unknown as number | null,
          concurrency_limit: undefined as unknown as number | null,
          comment_id: null,
          first_seen_at: '2026-12-02T00:00:00Z',
          updated_at: '2026-12-02T00:00:00Z',
        },
      ],
      blocked_dependency: [],
      filtered_out: [
        {
          issue_number: 302,
          issue_title: '已忽略项',
          status: 'filtered_out',
          reason: '缺少触发标签',
          blocker_numbers: [],
          active_count: null,
          concurrency_limit: null,
          comment_id: null,
          first_seen_at: '2026-12-02T00:00:00Z',
          updated_at: '2026-12-02T00:00:00Z',
        },
      ],
    } as RepoQueueStatusResponse

    render(
      <ProjectSidebar
        project={project}
        items={items}
        activeItemId="done-newer"
        meta={null}
        relations={[]}
        prs={[]}
        queueStatus={queueStatus}
        onSelectItem={onSelectItem}
        onJumpToTaskId={() => {}}
      />,
    )
    expect(screen.getByText('待接单队列')).toBeTruthy()
    expect(screen.getAllByText('1 项')).toHaveLength(2)
    expect(screen.getByText('已过滤不接单')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /^待处理$/ }))
    fireEvent.click(screen.getByTitle(/#100 任务 done-newer/))
    expect(onSelectItem).toHaveBeenCalledWith(expect.objectContaining({ id: 'need-older' }))
  })

  it('CommandPalette 对 completion_target=merged 的 PR_READY 使用与侧栏一致的 running/待自动合并 语义', () => {
    const mergedReady: WorkItem = {
      id: 'w-merged-ready',
      item_type: 'ticket',
      title: '等待自动合并的 PR',
      shortRef: '#270',
      status: 'PR_READY',
      completion_target: 'merged',
      repo: 'https://github.com/jionpz/keel.git',
      updated_at: '2026-12-02T10:00:00Z',
      raw: {
        id: 'n-mr',
        node_key: 'n-mr',
        ticket_task_id: 'w-merged-ready',
        ticket_id: 'T-270',
        ticket_title: '等待自动合并的 PR',
        status: 'PR_READY',
        ticket_status: 'PR_READY',
      },
    }
    const project = {
      repo: 'https://github.com/jionpz/keel.git',
      repoId: 'r1',
      shortName: 'keel',
      provider: 'github',
      defaultBranch: 'main',
      items: [mergedReady],
      counts: { all: 1, stage: 1, gate: 0, done: 0, bad: 0 },
      needsYou: 0,
      runs: 0,
      nodes: 1,
      unknownRuns: 0,
      totalCostUsd: 0,
      lastUpdated: '2026-12-02T10:00:00Z',
    }
    render(
      <CommandPalette
        open
        items={[mergedReady]}
        projects={[project]}
        workflows={[]}
        meta={null}
        isDark={false}
        onClose={() => {}}
        onSelectItem={() => {}}
        onSelectProject={() => {}}
        onSelectWorkflow={() => {}}
        onChangeViewMode={() => {}}
        onToggleTheme={() => {}}
        onManualRefresh={() => {}}
      />,
    )
    const option = document.querySelector('button.keel-palette-row')
    expect(option?.querySelector('.ant-tag-green')).not.toBeNull()
    expect(option?.querySelector('.ant-tag-success')).toBeNull()
    expect(option?.textContent).toContain('待自动合并')
  })

  it('RightInspector 对已绑定 PR 的任务点击「暂停」弹出二次确认且确认前不发请求', async () => {
    const posts: string[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') posts.push(String(input))
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    const metaTag = document.createElement('meta')
    metaTag.name = 'keel-console-token'
    metaTag.content = 'ui-test-token'
    document.head.appendChild(metaTag)

    const base = makeDoneTicket(true)
    const vm = buildTicketViewModel(
      {
        ...base,
        ticket: { ...base.ticket, id: 't-pr-pause', status: 'RUNNING', current_stage: 'land' },
        node: null,
      },
      null,
    )
    render(
      <RightInspector
        itemId="t-pr-pause"
        model={vm}
        onActionSuccess={() => {}}
        onFocusTimelineEvent={() => {}}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /暂停/ }))
    await waitFor(() => {
      expect(screen.getByText('确认暂停已绑定 PR 的任务？')).toBeTruthy()
    })
    expect(posts).toHaveLength(0)

    fireEvent.click(screen.getByRole('button', { name: /确认暂停/ }))
    await waitFor(() => {
      expect(posts).toContain('/api/tickets/t-pr-pause/control')
    })
    metaTag.remove()
  })

  it('HarnessStatusPanel 与 OverviewView / TopBar 展示四类 Harness 检测状态并支持刷新', async () => {
    const sampleDoctor: DoctorReportResponse = {
      format: 'keel-doctor/v1',
      observed_at: '2026-12-05T00:00:00Z',
      scope: 'full',
      selected_harness: 'codex',
      ok: true,
      blockers: [],
      warnings: [],
      managed_write: { supported: true, backend: 'host', detail: '宿主直连写执行就绪' },
      harnesses: [
        {
          id: 'omp',
          binary: 'omp',
          available: true,
          version: 'omp 17.4.2',
          tier: 'L2',
          capabilities: ['CAP-HEADLESS'],
          credentials: { status: 'unknown', method: '目录命中' },
          config: {
            config_present: true,
            config_path: '/Users/alice/.omp/agent/config.yml',
            skills_count: 3,
            mcp_count: 1,
            hooks_configured: false,
            extensions_count: 2,
            hints: [],
          },
          verification: 'native-live',
          evidence: 'ok',
          limits: [],
        },
        {
          id: 'pi',
          binary: 'pi',
          available: false,
          version: null,
          tier: 'L0',
          capabilities: ['CAP-HEADLESS'],
          credentials: { status: 'unknown', method: '缺失' },
          config: {
            config_present: false,
            config_path: null,
            skills_count: 0,
            mcp_count: 0,
            hooks_configured: false,
            extensions_count: 0,
            hints: ['请安装 Pi coding agent（pi）并确认其位于 PATH 中。'],
          },
          verification: 'compat-live',
          evidence: 'ok',
          limits: [],
        },
        {
          id: 'claude',
          binary: 'claude',
          available: true,
          version: 'claude 2.1.3',
          tier: 'L2',
          capabilities: ['CAP-HEADLESS'],
          credentials: { status: 'ready', method: 'claude auth status' },
          config: {
            config_present: true,
            config_path: '/Users/alice/.claude/settings.json',
            skills_count: 5,
            mcp_count: 2,
            hooks_configured: true,
            extensions_count: 1,
            hints: [],
          },
          verification: 'deterministic-only',
          evidence: 'ok',
          limits: [],
        },
        {
          id: 'codex',
          binary: 'codex',
          available: true,
          version: 'codex-cli 0.173.0',
          tier: 'L1',
          capabilities: ['CAP-HEADLESS'],
          credentials: { status: 'ready', method: 'codex login status' },
          config: {
            config_present: true,
            config_path: '/Users/alice/.codex/config.toml',
            skills_count: 4,
            mcp_count: 1,
            hooks_configured: false,
            extensions_count: 0,
            hints: ['~/.codex/config.toml 含旧版配置键'],
          },
          verification: 'deterministic-only',
          evidence: 'ok',
          limits: [],
        },
      ],
    }

    const onRefresh = vi.fn()
    render(
      <>
        <TopBar
          viewMode="overview"
          onChangeViewMode={() => {}}
          projects={[]}
          activeProject={null}
          onSelectProject={() => {}}
          activeItem={null}
          projectItems={[]}
          onSelectItem={() => {}}
          onOpenSearch={() => {}}
          syncStatus="ok"
          syncText="已同步"
          autoRefresh={false}
          onToggleAutoRefresh={() => {}}
          onManualRefresh={() => {}}
          isDark={false}
          onToggleTheme={() => {}}
          onLogout={() => {}}
          doctor={sampleDoctor}
          onRefreshDoctor={onRefresh}
        />
        <OverviewView
          stats={null}
          statsError={false}
          items={[]}
          projects={[]}
          meta={null}
          doctor={sampleDoctor}
          onRefreshDoctor={onRefresh}
          onSelectItem={() => {}}
          onSelectProject={() => {}}
        />
      </>,
    )

    expect(screen.getByTestId('topbar-harness-pill').textContent).toContain('Harness 3/4')
    expect(screen.getByTestId('harness-card-codex').textContent).toContain('当前默认')
    expect(screen.getByTestId('harness-card-codex').textContent).toContain(
      '~/.codex/config.toml 含旧版配置键',
    )
    expect(screen.getByTestId('harness-card-pi').textContent).toContain('未检测到')
    fireEvent.click(screen.getByTestId('refresh-doctor-btn'))
    expect(onRefresh).toHaveBeenCalledTimes(1)

    cleanup()
    const fetchedUrls: string[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input)
      fetchedUrls.push(url)
      if (url.startsWith('/api/doctor')) {
        return new Response(JSON.stringify(sampleDoctor), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url === '/api/meta') {
        return new Response(JSON.stringify({ stages: [], events: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url === '/api/stats') {
        return new Response(
          JSON.stringify({
            days: [],
            totals: { tasks: 0, tasks_done: 0, runs: 0, cost_usd: '0' },
            generated_at: '2026-12-05T00:00:00Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({ projection: 'jstack-managed-v1', workflows: [], repos: [] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })
    window.location.hash = '#mode=overview'
    render(<App />)
    await waitFor(() => {
      expect(screen.getByTestId('harness-card-omp')).toBeTruthy()
    })
    expect(fetchedUrls).toContain('/api/doctor')
    fireEvent.click(screen.getByTestId('refresh-doctor-btn'))
    await waitFor(() => {
      expect(fetchedUrls).toContain('/api/doctor?refresh=1')
    })
  })

  it('issue #301: 区分天问 PROCESSING、真实 WAITING_HUMAN 与自动重验提示', () => {
    const doneBase = makeDoneTicket(false)
    if (!doneBase.node) throw new Error('缺少测试 node')
    const baseDetail: TicketDetailResponse = {
      ...doneBase,
      ticket: {
        ...doneBase.ticket,
        id: 't-301',
        ticket_id: 'T-301',
        ticket_title: '区分自动处理与等待人工',
        status: 'WAITING_HUMAN',
        current_stage: 'verify',
        pending_decision_id: 'dec-301',
        pending_decision_revision: 1,
        attempts: 2,
      },
      node: {
        ...doneBase.node,
        id: 'n-301',
        external_issue: 'https://github.com/jionpz/keel/issues/301',
        status: 'WAITING_HUMAN',
      },
      stages: [
        stageRecord({
          stage: 'execute',
          status: 'SUCCEEDED',
          output_commit: 'aaaaaaa',
        }),
        stageRecord({
          stage: 'verify',
          status: 'RUNNING',
          attempt: 1,
          ended_at: null,
        }),
      ],
      events: [],
      decisions: [
        {
          id: 'dec-301',
          revision: 1,
          decision_key: 'recovery:verify:1',
          kind: 'recovery_decision',
          action_category: 'recovery',
          question: '如何处理当前故障？',
          options: [
            { id: 'opt-retry', label: '重试', consequence: '重跑当前阶段' },
            { id: 'opt-stop', label: '暂停', consequence: '等待人工处理' },
          ],
          suggested_option_id: 'opt-retry',
          status: 'PROCESSING',
          created_at: '2026-12-05T10:00:00Z',
          updated_at: '2026-12-05T10:00:05Z',
        },
      ],
    }
    const baseDecision = baseDetail.decisions[0]
    if (!baseDecision) throw new Error('缺少测试 decision')

    const processingVm = buildTicketViewModel(baseDetail, null, Date.parse('2026-12-05T10:00:10Z'))
    expect(processingVm.statusLabel).toBe('天问处理中')
    expect(processingVm.statusTone).toBe('running')
    expect(processingVm.phaseLabel).toContain('天问处理中')
    expect(processingVm.steps.find((s) => s.key === 'verify')?.status).toBe('active')
    expect(processingVm.inspector.headerTitle).toBe('进展与下一步')
    expect(processingVm.inspector.bannerTitle).toBe('天问正在处理当前决定')
    expect(processingVm.inspector.nextStep.kind).toBe('running')
    expect(processingVm.inspector.nextStep.title).toBe('天问正在处理当前决定')
    expect(processingVm.inspector.gate?.kind).toBe('managed_override')

    const waitingVm = buildTicketViewModel(
      {
        ...baseDetail,
        decisions: [
          {
            ...baseDecision,
            status: 'WAITING_HUMAN',
          },
        ],
      },
      null,
      Date.parse('2026-12-05T10:00:20Z'),
    )
    expect(waitingVm.statusLabel).toBe('待你处理')
    expect(waitingVm.statusTone).toBe('waiting')
    expect(waitingVm.steps.find((s) => s.key === 'verify')?.status).toBe('waiting')
    expect(waitingVm.inspector.headerTitle).toBe('等待你的决定')
    expect(waitingVm.inspector.bannerTitle).toBe('待你处理')
    expect(waitingVm.inspector.nextStep.kind).toBe('waiting_human')
    expect(waitingVm.inspector.nextStep.title).toBe('等待你确认后继续')
    expect(waitingVm.inspector.gate?.kind).toBe('managed_decision')

    const sidebarProcessing = workItems([
      {
        id: 'wf-301',
        repo: 'https://github.com/jionpz/keel.git',
        status: 'WAITING_HUMAN',
        tickets: [
          {
            ticket_task_id: 't-301',
            ticket_id: 'T-301',
            ticket_status: 'WAITING_HUMAN',
            decision_status: 'PROCESSING',
          },
        ],
      },
    ])
    const sidebarFirst = sidebarProcessing[0]
    if (!sidebarFirst) throw new Error('缺少侧边栏工作项')
    expect(statusDisplayLabel(sidebarFirst, null)).toBe('天问处理中')

    const reverifyDetail: TicketDetailResponse = {
      ...doneBase,
      ticket: {
        ...doneBase.ticket,
        id: 't-301-reverify',
        ticket_id: 'T-301R',
        ticket_title: '自动重验样本',
        status: 'READY',
        current_stage: 'verify',
        pending_decision_id: null,
        pending_decision_revision: null,
        attempts: 1,
        last_error: 'VERIFY_FAILED: pnpm test 失败',
      },
      node: {
        ...doneBase.node,
        id: 'n-301-reverify',
        external_issue: 'https://github.com/jionpz/keel/issues/301',
        status: 'READY',
      },
      stages: [
        stageRecord({
          id: 'st-exec-1',
          stage: 'execute',
          status: 'SUCCEEDED',
          output_commit: 'bbbbbbb',
        }),
        stageRecord({
          id: 'st-verify-1',
          stage: 'verify',
          status: 'FAILED',
          attempt: 1,
          error: 'CHECKS_FAILED',
          result: {
            claim: '执行验证命令',
            checks: [
              { command: 'pnpm run lint', exit_code: 0, passed: true },
              { command: 'pnpm run check:isolated', exit_code: 1, passed: false },
            ],
          },
          evidence: {
            recovery: { selection: { action: 'reverify', budget: 'verification' } },
          },
        }),
      ],
      events: [
        {
          seq: 1,
          task_id: 't-301-reverify',
          type: 'ManagedTicketStageFailed',
          payload: { stage: 'verify', attempt: 1, stageId: 'st-verify-1', error: 'CHECKS_FAILED' },
          occurred_at: '2026-12-05T10:05:00Z',
        },
      ],
      decisions: [],
    }

    const reverifyVm = buildTicketViewModel(
      reverifyDetail,
      null,
      Date.parse('2026-12-05T10:05:05Z'),
    )
    expect(reverifyVm.steps.find((s) => s.key === 'verify')?.status).toBe('active')
    expect(reverifyVm.inspector.nextStep.kind).toBe('running')
    expect(reverifyVm.inspector.nextStep.title).toBe('排队等待自动重验')
    expect(reverifyVm.inspector.nextStep.detail).toContain('同一提交上自动重验')
    expect(reverifyVm.inspector.currentActionText).toContain('自动重验')
    const verifyEntry = reverifyVm.timeline.find((entry) => entry.stageReceipt?.stage === 'verify')
    expect(verifyEntry?.stageReceipt?.tone).toBe('danger')
    expect(verifyEntry?.stageReceipt?.facts).toContainEqual({
      label: '检查',
      value: '1/2 通过 · 1 失败',
    })
    expect(verifyEntry?.stageReceipt?.next).toBe('等待系统自动重验')
  })

  it('天问建议默认展示 operator_summary 并按需展开 rationale，且外层 scope 受限时给出替代操作指引（#327）', async () => {
    const base = makeDoneTicket(false)
    if (!base.node) throw new Error('missing node')
    const detailWithSummary: TicketDetailResponse = {
      ...base,
      ticket: {
        ...base.ticket,
        id: 't-327-ui',
        ticket_id: 'T-327',
        status: 'WAITING_HUMAN',
        current_stage: 'execute',
        pending_decision_id: 'dec-327',
        pending_decision_revision: 1,
        repo_default_scope_paths: ['docs'],
      },
      node: {
        ...base.node,
        workflow_id: 'wf-327',
        current_graph_version: 2,
        scope_paths: ['docs'],
        workflow_scope_paths: ['docs'],
        workflow_external_issue: 'jionpz/keel#327',
        status: 'WAITING_HUMAN',
      },
      decisions: [
        {
          id: 'dec-327',
          revision: 1,
          decision_key: 'ticket.execute.scope_expansion',
          kind: 'design',
          question: '任务需要修改 src/app.ts，是否扩展范围？',
          options: [
            { id: 'option-1', text: '批准扩展 node.scope_paths 至 src/ 并继续' },
            { id: 'option-2', text: '停止当前工单并等待人工处理' },
          ],
          action_category: 'workflow_scope_expansion',
          impact: {
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: ['src/app.ts'],
          },
          constraints: ['scope_expansion:blocked_by_workflow'],
          status: 'WAITING_HUMAN',
          created_at: '2026-12-06T08:00:00Z',
          updated_at: '2026-12-06T08:00:00Z',
        },
      ],
      proposals: [
        {
          id: 'prop-327',
          request_id: 'dec-327',
          request_revision: 1,
          payload: {
            operator_summary:
              '任务卡在修改范围限制：只放行了 docs，实际需要改动 src/app.ts，建议停止后放宽仓库范围重派。',
            rationale:
              'DETAILED_AUDIT: workflow_scope_expansion, delegation_policies=[], MUST_STOP',
          },
          created_at: '2026-12-06T08:01:00Z',
        },
      ],
    }

    const vm = buildTicketViewModel(detailWithSummary, null)
    // 默认展示简明摘要，详细审计依据折叠，且隐藏无法兑现的直接扩圈选项
    expect(vm.inspector.gate?.tianwenNote).toContain('任务卡在修改范围限制')
    expect(vm.inspector.gate?.tianwenDetail).toContain('DETAILED_AUDIT:')
    expect(vm.inspector.gate?.options.map((o) => o.text)).toEqual(['停止当前工单并等待人工处理'])
    expect(vm.inspector.gate?.scopeGuidance?.title).toBe('外层工作流范围限制，无法在此直接扩圈')
    expect(
      vm.inspector.gate?.scopeGuidance?.commands.some((c) => c.includes('--default-scope')),
    ).toBe(true)
    expect(
      vm.inspector.gate?.scopeGuidance?.commands.some((c) => c.includes('issue-redrive')),
    ).toBe(true)

    // 历史提案缺失 operator_summary 时平滑回退 rationale
    const legacyDetail: TicketDetailResponse = {
      ...detailWithSummary,
      proposals: [
        {
          id: 'prop-327-legacy',
          request_id: 'dec-327',
          request_revision: 1,
          payload: { rationale: '历史提案纯 rationale 回退文本' },
          created_at: '2026-12-06T08:01:00Z',
        },
      ],
    }
    const legacyVm = buildTicketViewModel(legacyDetail, null)
    expect(legacyVm.inspector.gate?.tianwenNote).toBe('历史提案纯 rationale 回退文本')
    expect(legacyVm.inspector.gate?.tianwenDetail).toBeNull()

    render(<RightInspector itemId="t-327-ui" model={vm} onActionSuccess={() => {}} />)
    expect(screen.getAllByText(/任务卡在修改范围限制/).length).toBeGreaterThanOrEqual(1)
    expect(screen.queryByText(/DETAILED_AUDIT:/)).toBeNull()
    expect(screen.queryByRole('button', { name: /批准扩展/ })).toBeNull()
    expect(screen.getByText('外层工作流范围限制，无法在此直接扩圈')).toBeTruthy()
    expect(screen.getByText(/--default-scope docs,src\/app\.ts/)).toBeTruthy()

    // 点击「查看详细审计依据」才展开 rationale，再次点击收起
    fireEvent.click(screen.getByRole('button', { name: '查看详细审计依据' }))
    expect(screen.getByText(/DETAILED_AUDIT:/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '收起详细审计依据' }))
    expect(screen.queryByText(/DETAILED_AUDIT:/)).toBeNull()
  })
})

describe('结构树归组、最近状态变更、目标 3 行折叠与 Agent 群聊流', () => {
  it('parseSubTicketRef 识别 2859-1 / JT-2859-2 但不误伤单票 keel-173 / T-203', () => {
    expect(parseSubTicketRef('2859-1')).toEqual({
      parentRef: '#2859',
      index: 1,
      displayRef: '2859-1',
    })
    expect(parseSubTicketRef('#2859-3')).toEqual({
      parentRef: '#2859',
      index: 3,
      displayRef: '2859-3',
    })
    expect(parseSubTicketRef('JT-2859-2')).toEqual({
      parentRef: 'JT-2859',
      index: 2,
      displayRef: 'JT-2859-2',
    })
    expect(parseSubTicketRef('keel-173')).toBeNull()
    expect(parseSubTicketRef('T-203')).toBeNull()
  })

  it('将 #2859 的 2859-1/-2/-3 收拢为父子结构树，展示完成度并支持点击父节点查看汇总群聊', async () => {
    const repo = 'https://github.com/jionpz/keel.git'
    const wfId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const t1Id = '11111111-1111-4111-8111-111111111101'
    const t2Id = '11111111-1111-4111-8111-111111111102'
    const t3Id = '11111111-1111-4111-8111-111111111103'
    const wfDoneId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const tDoneId = '22222222-2222-4222-8222-222222222201'

    const workflowsPayload: WorkflowRecord[] = [
      {
        id: wfId,
        repo,
        repo_provider: 'github',
        status: 'RUNNING',
        external_issue: 'jionpz/keel#2859',
        request: 'GitHub issue jionpz/keel#2859：控制台结构树与群聊重构\n\n详细背景描述',
        completion_target: 'pr_ready',
        created_at: '2026-12-06T09:00:00Z',
        updated_at: '2026-12-06T10:00:00Z',
        tickets: [
          // 故意乱序验证结构排序稳定按 1 -> 2 -> 3
          {
            id: 'n-3',
            node_key: 'step-3',
            ticket_task_id: t3Id,
            ticket_id: '2859-3',
            ticket_title: '2859-3 补齐回归测试',
            ticket_status: 'PENDING',
            depends_on: ['step-2'],
            activity_at: '2026-12-06T10:05:00Z',
          },
          {
            id: 'n-1',
            node_key: 'step-1',
            ticket_task_id: t1Id,
            ticket_id: '2859-1',
            ticket_title: '2859-1 后端读模型扩展',
            ticket_status: 'DONE',
            activity_at: '2026-12-06T09:30:00Z',
          },
          {
            id: 'n-2',
            node_key: 'step-2',
            ticket_task_id: t2Id,
            ticket_id: '2859-2',
            ticket_title: '2859-2 前端结构树实现',
            ticket_status: 'RUNNING',
            current_stage: 'execute',
            depends_on: ['step-1'],
            activity_at: '2026-12-06T10:00:00Z',
          },
        ],
      },
      {
        id: wfDoneId,
        repo,
        repo_provider: 'github',
        status: 'DONE',
        external_issue: 'jionpz/keel#2800',
        request: 'GitHub issue jionpz/keel#2800：已收口历史多任务',
        created_at: '2026-12-05T08:00:00Z',
        updated_at: '2026-12-05T09:00:00Z',
        tickets: [
          {
            id: 'nd-1',
            node_key: 'd-1',
            ticket_task_id: tDoneId,
            ticket_id: '2800-1',
            ticket_title: '已完成子项一',
            ticket_status: 'DONE',
            activity_at: '2026-12-05T09:00:00Z',
          },
        ],
      },
    ]

    const list = workItems(workflowsPayload)
    // ADR-0013 不变量：workItems 数量只等于真实 ticket 数，不重复计入父 workflow
    expect(list).toHaveLength(4)
    const groups = groupWorkItems(list, workflowsPayload)
    expect(groups).toHaveLength(2)

    const tree2859 = groups.find((g) => g.shortRef === '#2859')
    expect(tree2859?.isTree).toBe(true)
    expect(tree2859?.completedSubCount).toBe(1)
    expect(tree2859?.totalSubCount).toBe(3)
    expect(tree2859?.subTickets.map((t) => t.ticket_id)).toEqual(['2859-1', '2859-2', '2859-3'])
    expect(tree2859?.parentItem?.id).toBe(wfId)

    const base = makeDoneTicket(false)
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input)
      const okJson = (data: unknown) =>
        new Response(JSON.stringify(data), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      if (url === '/api/meta') {
        return okJson({
          statuses: {
            workflow: [],
            workflowTerminal: [],
            ticket: [],
            ticketTerminal: [],
            stages: [],
          },
          managedStatusLabels: { RUNNING: '执行中', DONE: '已完成', PENDING: '等待前置' },
          managedStageLabels: { execute: '开发' },
          managedEventLabels: {},
        })
      }
      if (url === '/api/workflows') {
        return okJson({
          repos: [{ id: 'r1', provider: 'github', repo, default_branch: 'main' }],
          workflows: workflowsPayload,
        })
      }
      if (url === `/api/workflows/${wfId}`) {
        const primaryWf = workflowsPayload[0]
        if (!primaryWf) throw new Error('缺少测试 workflow')
        return okJson({
          projection: 'jstack-managed-v1',
          workflow: primaryWf,
          graph: { version: 1, status: 'COMMITTED', committed_at: '2026-12-06T09:05:00Z' },
          nodes: primaryWf.tickets ?? [],
          evidence: [
            {
              id: 'ev-n1',
              node_id: 'n-1',
              stage: 'execute',
              attempt: 1,
              status: 'VALID',
              result: { claim: '已完成 2859-1 后端读模型字段扩展' },
              created_at: '2026-12-06T09:20:00Z',
            },
          ],
        } satisfies WorkflowDetailResponse)
      }
      return okJson({
        ...base,
        ticket: {
          ...base.ticket,
          id: t3Id,
          ticket_id: '2859-3',
          ticket_title: '2859-3 补齐回归测试',
          status: 'PENDING',
        },
        node: { node_key: 'step-3', acceptance: ['补齐回归'] },
      })
    })

    const { container } = render(<App />)
    await waitFor(() => {
      expect(screen.getByText('1/3')).toBeTruthy()
    })

    // 活跃树 #2859 默认展开且仅展示 #2859 的子任务 2859-1 / -2 / -3；全部终态树 #2800 默认收起
    const toggle2859 = screen.getByRole('button', { name: /收起 #2859 的 3 个子任务/ })
    expect(toggle2859.getAttribute('aria-expanded')).toBe('true')
    const toggle2800 = screen.getByRole('button', { name: /展开 #2800 的 1 个子任务/ })
    expect(toggle2800.getAttribute('aria-expanded')).toBe('false')

    // 子树顺序为 2859-1 -> 2859-2 -> 2859-3
    const subRefs = Array.from(container.querySelectorAll('.keel-tree-subref')).map(
      (el) => el.textContent,
    )
    expect(subRefs).toEqual(['2859-1', '2859-2', '2859-3'])

    // 点击父节点 #2859：加载 /api/workflows/:id 并在中栏显示整体拆解与各子任务汇总群聊
    fireEvent.click(screen.getByTitle(/#2859 控制台结构树与群聊重构（1\/3/))
    await waitFor(() => {
      expect(screen.getByText(/已将 #2859 拆分为 3 个子任务/)).toBeTruthy()
      expect(screen.getByText('已完成 2859-1 后端读模型字段扩展')).toBeTruthy()
    })
  })

  it('statusTransitions 忽略未变状态，捕获状态跃迁（含已完成项）并在左栏展示点击直达', async () => {
    const repo = 'https://github.com/jionpz/keel.git'
    const nowMs = Date.parse('2026-12-06T12:00:00Z')
    expect(fmtCompactRelative('2026-12-06T11:59:30Z', nowMs)).toBe('刚刚')
    expect(fmtCompactRelative('2026-12-06T11:55:00Z', nowMs)).toBe('5m前')
    expect(fmtCompactRelative('2026-12-06T09:00:00Z', nowMs)).toBe('3h前')

    const makeIt = (id: string, shortRef: string, status: string, ts: string): WorkItem => ({
      id,
      item_type: 'ticket',
      title: `任务 ${shortRef}`,
      shortRef,
      status,
      repo,
      ticket_id: shortRef,
      updated_at: ts,
      status_updated_at: ts,
      raw: { id },
    })

    const round1 = [makeIt('t-a', '#101', 'RUNNING', '2026-12-06T11:50:00Z')]
    const s1 = reconcileRepoStatusTransitions(
      createEmptyStatusTrackerState(),
      repo,
      round1,
      null,
      nowMs,
    )
    // 首次建立基线，不把存量工作项伪造成跃迁
    expect(s1.state.events[repo] ?? []).toHaveLength(0)

    const round2 = [makeIt('t-a', '#101', 'MERGED', '2026-12-06T11:58:00Z')]
    const s2 = reconcileRepoStatusTransitions(s1.state, repo, round2, null, nowMs)
    expect(s2.state.events[repo]).toHaveLength(1)
    expect(s2.state.events[repo]?.[0]).toMatchObject({
      fromLabel: '进行中',
      toLabel: '已合并',
      isCompleted: true,
    })

    const updates = buildRecentStatusUpdates(round2, s2.state.events[repo] ?? [], null, nowMs)
    expect(updates).toHaveLength(1)
    expect(updates[0]).toMatchObject({
      shortRef: '#101',
      fromLabel: '进行中',
      toLabel: '已合并',
      isTransition: true,
    })

    const onSelectItem = vi.fn()
    render(
      <ProjectSidebar
        project={{
          repo,
          repoId: 'r1',
          shortName: 'keel',
          provider: 'github',
          defaultBranch: 'main',
          items: round2,
          counts: { all: 1, stage: 0, gate: 0, done: 1, bad: 0 },
          needsYou: 0,
          runs: 1,
          nodes: 1,
          unknownRuns: 0,
          totalCostUsd: 0,
          lastUpdated: '2026-12-06T11:58:00Z',
        }}
        items={round2}
        recentUpdates={updates}
        activeItemId={null}
        meta={null}
        relations={[]}
        prs={[]}
        onSelectItem={onSelectItem}
        onJumpToTaskId={() => {}}
      />,
    )

    expect(screen.getByText('最近状态变更')).toBeTruthy()
    expect(screen.getAllByText('已合并').length).toBeGreaterThanOrEqual(2)
    fireEvent.click(screen.getByTitle(/#101 任务 #101（进行中 → 已合并）/))
    expect(onSelectItem).toHaveBeenCalledWith(expect.objectContaining({ id: 't-a' }))
  })

  it('目标与验收超过 3 行默认折叠预览并显示「展开看全部」，短文本不额外折叠', () => {
    const base = makeDoneTicket(false)
    const shortModel = buildTicketViewModel(
      {
        ...base,
        node: { node_key: 'short', acceptance: ['修复左栏树形缩进'] },
      },
      null,
    )
    const { container: shortContainer, unmount } = render(<CenterTimeline model={shortModel} />)
    expect(shortContainer.querySelector('button.keel-objective-toggle')).toBeNull()
    expect(shortContainer.querySelector('.keel-objective-body.clamped')).toBeNull()
    unmount()

    const longModel = buildTicketViewModel(
      {
        ...base,
        node: {
          node_key: 'long',
          acceptance: ['第一行验收标准', '第二行验收标准', '第三行验收标准', '第四行验收标准'],
        },
      },
      null,
    )
    const { container: longContainer } = render(<CenterTimeline model={longModel} />)
    expect(longContainer.querySelector('.keel-objective-body.clamped')).toBeTruthy()
    const expandBtn = longContainer.querySelector('button.keel-objective-toggle')
    expect(expandBtn?.textContent).toBe('展开看全部')
    if (!expandBtn) throw new Error('缺少展开看全部按钮')
    fireEvent.click(expandBtn)
    expect(longContainer.querySelector('.keel-objective-body.clamped')).toBeNull()
    expect(expandBtn.textContent).toBe('收起')
  })

  it('团队动态群聊过滤底层噪声、展示多 Agent 与人工气泡并支持底部就地回复裁决', async () => {
    const ticketId = '33333333-3333-4333-8333-333333333333'
    const decId = '44444444-4444-4444-8444-444444444444'
    const base = makeDoneTicket(false)
    const detail: TicketDetailResponse = {
      ...base,
      ticket: {
        ...base.ticket,
        id: ticketId,
        ticket_id: '2859-2',
        ticket_title: '群聊与就地裁决',
        current_stage: 'review',
        status: 'WAITING_HUMAN',
        pending_decision_id: decId,
        pending_decision_revision: 1,
      },
      stages: [
        stageRecord({
          id: 's-exec',
          task_id: ticketId,
          stage: 'execute',
          attempt: 1,
          status: 'SUCCEEDED',
          result: { claim: '已实现左栏结构树与状态追踪' },
          started_at: '2026-12-06T10:00:00Z',
          ended_at: '2026-12-06T10:05:00Z',
        }),
        stageRecord({
          id: 's-verify',
          task_id: ticketId,
          stage: 'verify',
          attempt: 1,
          status: 'SUCCEEDED',
          result: {
            checks: [{ command: 'pnpm run typecheck', passed: true, exit_code: 0 }],
          },
          started_at: '2026-12-06T10:06:00Z',
          ended_at: '2026-12-06T10:07:00Z',
        }),
      ],
      events: [
        {
          seq: 1,
          task_id: ticketId,
          type: 'ManagedTicketBound',
          payload: { baselineCommit: 'abc1234', worktreePath: '/tmp/wt' },
          occurred_at: '2026-12-06T09:59:00Z',
        },
        {
          seq: 2,
          task_id: ticketId,
          type: 'ManagedTicketProgress',
          payload: { stage: 'execute', stageId: 's-exec', kind: 'heartbeat' },
          occurred_at: '2026-12-06T10:02:00Z',
        },
      ],
      decisions: [
        {
          id: decId,
          revision: 1,
          decision_key: 'review-choice',
          kind: 'design',
          question: '是否合并后保留排查日志切换入口？',
          options: [
            { id: 'keep_logs', label: '保留排查日志切换' },
            { id: 'chat_only', label: '仅保留群聊' },
          ],
          suggested_option_id: 'keep_logs',
          action_category: 'local',
          status: 'WAITING_HUMAN',
          created_at: '2026-12-06T10:08:00Z',
          updated_at: '2026-12-06T10:08:00Z',
        },
      ],
      proposals: [
        {
          id: 'p-1',
          request_id: decId,
          request_revision: 1,
          payload: { operator_summary: '建议保留排查日志，方便定位运行态问题。' },
          created_at: '2026-12-06T10:08:30Z',
        },
      ],
      resolutions: [],
    }

    const chatMsgs = buildTicketChatMessages(detail, null)
    // 底层绑定与心跳已被过滤
    expect(chatMsgs.some((m) => m.text.includes('执行环境已就绪'))).toBe(false)
    expect(chatMsgs.map((m) => m.senderName)).toEqual(['开发代理', '验证代理', '评审代理', '天问'])

    // 验证 buildWorkflowChatMessages 也正确产出规划拆解与节点证据跳转
    const wfChat = buildWorkflowChatMessages(
      {
        projection: 'jstack-managed-v1',
        workflow: {
          id: 'wf-chat',
          status: 'RUNNING',
          external_issue: 'jionpz/keel#2859',
          request: 'GitHub issue jionpz/keel#2859：父级演示',
          completion_target: 'pr_ready',
        },
        graph: { version: 1, status: 'COMMITTED', committed_at: '2026-12-06T09:50:00Z' },
        nodes: [
          {
            id: 'n1',
            ticket_id: '2859-1',
            ticket_title: '子项一',
            ticket_task_id: ticketId,
            ticket_status: 'WAITING_HUMAN',
            decision_status: 'WAITING_HUMAN',
            decision_question: '请确认方案',
          },
        ],
        evidence: [],
      },
      null,
    )
    expect(wfChat[0]?.senderName).toBe('规划代理')
    expect(wfChat[1]?.jumpLabel).toBe('前往 2859-1 回复')

    const posts: { url: string; body?: string }[] = []
    const metaTag = document.createElement('meta')
    metaTag.name = 'keel-console-token'
    metaTag.content = 'ui-test-token'
    document.head.appendChild(metaTag)

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST') {
        posts.push({ url, ...(typeof init.body === 'string' ? { body: init.body } : {}) })
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const vm = buildTicketViewModel(detail, null)
    const onActionSuccess = vi.fn()
    render(<CenterTimeline itemId={ticketId} model={vm} onActionSuccess={onActionSuccess} />)

    expect(screen.getByText('已实现左栏结构树与状态追踪')).toBeTruthy()
    expect(screen.getByText('全部 1 项验证检查通过。')).toBeTruthy()
    expect(screen.getByText('是否合并后保留排查日志切换入口？')).toBeTruthy()
    expect(screen.getByText('建议保留排查日志，方便定位运行态问题。')).toBeTruthy()

    // 在群聊框底部就地回复并提交
    fireEvent.click(screen.getByRole('button', { name: '在群聊中回复' }))
    fireEvent.click(screen.getByRole('button', { name: /保留排查日志切换/ }))
    fireEvent.change(screen.getByPlaceholderText(/补充回复说明/), {
      target: { value: '同意保留' },
    })
    fireEvent.click(screen.getByRole('button', { name: /发送回复/ }))

    await waitFor(() => {
      expect(posts).toHaveLength(1)
      expect(posts[0]?.url).toBe(`/api/tickets/${ticketId}/decision`)
      expect(JSON.parse(posts[0]?.body ?? '{}')).toMatchObject({
        request_id: decId,
        revision: 1,
        option_id: 'keep_logs',
        mode: 'answer',
        reason: '同意保留',
      })
      expect(onActionSuccess).toHaveBeenCalledTimes(1)
    })

    metaTag.remove()
  })

  it('历史裁决按发起阶段归属对应代理，不随当前阶段漂移，且群聊拒绝非 http(s) 外链', () => {
    const ticketId = '55555555-5555-4555-8555-555555555555'
    const decId = '66666666-6666-4666-8666-666666666666'
    const base = makeDoneTicket(false)
    const detail: TicketDetailResponse = {
      ...base,
      ticket: {
        ...base.ticket,
        id: ticketId,
        ticket_id: '2859-3',
        current_stage: 'land',
        status: 'PR_OPENED',
      },
      stages: [
        stageRecord({
          id: 's-exec',
          task_id: ticketId,
          stage: 'execute',
          attempt: 1,
          status: 'SUCCEEDED',
          result: { claim: '完成开发实现' },
          started_at: '2026-12-06T09:00:00Z',
          ended_at: '2026-12-06T09:10:00Z',
        }),
      ],
      events: [
        {
          seq: 1,
          task_id: ticketId,
          type: 'ManagedTicketDecisionRequested',
          payload: { requestId: decId, stage: 'execute' },
          occurred_at: '2026-12-06T09:05:00Z',
        },
        {
          seq: 2,
          task_id: ticketId,
          type: 'ManagedActionSucceeded',
          payload: {},
          occurred_at: '2026-12-06T09:20:00Z',
        },
      ],
      checkTargets: [
        {
          pr_url: 'javascript:alert(1)',
          pr_number: 99,
        } as unknown as NonNullable<TicketDetailResponse['checkTargets']>[number],
      ],
      decisions: [
        {
          id: decId,
          revision: 1,
          decision_key: 'exec-scope',
          kind: 'scope',
          question: '是否扩大修改范围？',
          options: [{ id: 'yes', label: '同意' }],
          action_category: 'local',
          status: 'RESOLVED',
          created_at: '2026-12-06T09:05:00Z',
          updated_at: '2026-12-06T09:06:00Z',
        },
      ],
      resolutions: [
        {
          id: 'res-1',
          request_id: decId,
          request_revision: 1,
          disposition: 'human_confirmed',
          answer_option_id: 'yes',
          answer: '同意',
          rationale: '',
          evidence_grade: 'human',
          actor: { type: 'human' },
          resolved_at: '2026-12-06T09:06:00Z',
        },
      ],
    }

    const msgs = buildTicketChatMessages(detail, null)
    const decMsg = msgs.find((m) => m.text === '是否扩大修改范围？')
    expect(decMsg?.senderName).toBe('开发代理')

    const { container } = render(
      <TeamChatBox itemId={ticketId} itemTitle="2859-3" messages={msgs} />,
    )
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull()
  })
})
