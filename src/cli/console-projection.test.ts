import { describe, expect, it } from 'vitest'
import {
  projectTicketViewModel,
  projectWorkflowFallbackViewModel,
  projectWorkItems,
} from './console-projection.js'
import {
  buildTicketChatMessages,
  buildWorkflowChatMessages,
  collapseTimelineProgress,
  describeTimelineEvent,
  mergeAttemptStarts,
} from './console-projection-timeline.js'
import type {
  TicketDetailInput,
  TicketStageRecord,
  TimelineEntry,
  WorkflowDetailInput,
  WorkflowRecord,
} from './console-projection-types.js'

const TICKET_ID = 't-proj-1'
const WF_ID = 'wf-proj-1'
const DECISION_ID = '77777777-7777-4777-8777-777777777777'
const BASE_ISO = '2026-12-01T10:00:00Z'

function makeTicketDetail(
  overrides: {
    readonly ticket?: Partial<TicketDetailInput['ticket']>
    readonly node?: TicketDetailInput['node']
    readonly siblings?: TicketDetailInput['siblings']
    readonly stages?: readonly TicketStageRecord[]
    readonly events?: TicketDetailInput['events']
    readonly decisions?: TicketDetailInput['decisions']
    readonly proposals?: TicketDetailInput['proposals']
    readonly resolutions?: TicketDetailInput['resolutions']
    readonly actions?: TicketDetailInput['actions']
    readonly checkTargets?: TicketDetailInput['checkTargets']
    readonly evidence?: TicketDetailInput['evidence']
  } = {},
): TicketDetailInput {
  return {
    projection: 'jstack-managed-v1',
    ticket: {
      id: TICKET_ID,
      repo_id: 'repo-1',
      package_digest: 'a'.repeat(64),
      ticket_id: 'keel-180',
      ticket_title: '服务端投影收敛',
      baseline_commit: '75c5fd2abc',
      worktree_path: '/tmp/wt-keel',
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
      created_at: '2026-12-01T09:00:00Z',
      updated_at: BASE_ISO,
      repo: 'https://github.com/jionpz/keel.git',
      repo_provider: 'github',
      ...overrides.ticket,
    },
    node:
      overrides.node !== undefined
        ? overrides.node
        : {
            node_key: 'n1',
            external_issue: 'jionpz/keel#180',
            acceptance: ['服务端投影收口'],
          },
    siblings: overrides.siblings ?? [],
    stages: overrides.stages ?? [],
    events: overrides.events ?? [],
    decisions: overrides.decisions ?? [],
    proposals: overrides.proposals ?? [],
    resolutions: overrides.resolutions ?? [],
    actions: overrides.actions ?? [],
    checkTargets: overrides.checkTargets ?? [],
    evidence: overrides.evidence ?? [],
  }
}

function makeStage(overrides: Partial<TicketStageRecord> = {}): TicketStageRecord {
  return {
    id: 'st-1',
    task_id: TICKET_ID,
    stage: 'verify',
    attempt: 1,
    status: 'SUCCEEDED',
    baseline_commit: '75c5fd2',
    input_commit: '75c5fd2',
    output_commit: 'df5d875',
    result: { claim: '验证通过', checks: [{ command: 'pnpm run check', ok: true }] },
    evidence: { digest: 'e1' },
    usage: { cost_usd: 0.12 },
    error: null,
    started_at: '2026-12-01T09:10:00Z',
    ended_at: '2026-12-01T09:12:00Z',
    ...overrides,
  }
}

describe('服务端工作项列表投影（ADR-0013）', () => {
  it('零 ticket workflow 保留规划项，有 ticket 后只展开真实 ticket', () => {
    const workflows: WorkflowRecord[] = [
      {
        id: 'wf-plan',
        repo_id: 'r1',
        package_digest: 'p',
        request: 'GitHub issue #200: 规划中任务',
        status: 'ROUTING',
        completion_target: 'pr_ready',
        current_graph_version: 0,
        external_issue: 'jionpz/keel#200',
        last_error: null,
        created_at: BASE_ISO,
        updated_at: BASE_ISO,
        repo: 'https://github.com/jionpz/keel.git',
        repo_provider: 'github',
        tickets: [],
      },
      {
        id: 'wf-run',
        repo_id: 'r1',
        package_digest: 'p',
        request: '实现优化',
        status: 'RUNNING',
        completion_target: 'merged',
        current_graph_version: 1,
        external_issue: 'jionpz/keel#201',
        last_error: null,
        created_at: BASE_ISO,
        updated_at: BASE_ISO,
        repo: 'https://github.com/jionpz/keel.git',
        repo_provider: 'github',
        tickets: [
          {
            id: 'n1',
            node_key: 'impl',
            ticket_task_id: 't-201',
            ticket_id: 'keel-201',
            ticket_title: '拆分模块',
            ticket_status: 'PR_READY',
            ticket_completion_target: 'merged',
            current_stage: 'land',
            updated_at: BASE_ISO,
          },
        ],
      },
    ]

    const items = projectWorkItems(workflows)
    expect(items.map((i) => i.item_type)).toEqual(['workflow', 'ticket'])
    expect(items[0]?.id).toBe('wf-plan')
    expect(items[1]?.id).toBe('t-201')
    expect(items[1]?.status).toBe('PR_READY')
    expect(items[1]?.completion_target).toBe('merged')
  })

  it('保留天问 PROCESSING 与真实 WAITING_HUMAN 的决策状态供前端区分待处理', () => {
    const wf: WorkflowRecord = {
      id: WF_ID,
      repo_id: 'r1',
      package_digest: 'p',
      request: '审阅决策',
      status: 'RUNNING',
      completion_target: 'pr_ready',
      current_graph_version: 1,
      external_issue: null,
      last_error: null,
      created_at: BASE_ISO,
      updated_at: BASE_ISO,
      repo: 'https://github.com/jionpz/keel.git',
      repo_provider: 'github',
      tickets: [
        {
          id: 'n1',
          ticket_task_id: 't-proc',
          ticket_status: 'WAITING_HUMAN',
          decision_status: 'PROCESSING',
          decision_question: '天问分析中',
        },
        {
          id: 'n2',
          ticket_task_id: 't-human',
          ticket_status: 'WAITING_HUMAN',
          decision_status: 'WAITING_HUMAN',
          decision_question: '请确认方案',
        },
      ],
    }

    const items = projectWorkItems([wf])
    expect(items[0]?.decision_status).toBe('PROCESSING')
    expect(items[1]?.decision_status).toBe('WAITING_HUMAN')
  })
})

describe('服务端 Ticket 视图模型投影', () => {
  it('按阶段汇总收据、依赖关系、PR 列表、费用与控制权限', () => {
    const detail = makeTicketDetail({
      ticket: {
        current_stage: 'review',
        status: 'RUNNING',
        attempts: 11,
        max_attempts: 30,
        rework_count: 2,
      },
      siblings: [
        { node_key: 'dep-1', ticket_id: 'keel-170', ticket_task_id: 't-dep', status: 'ARCHIVED' },
        { node_key: 'n1', ticket_id: 'keel-180', ticket_task_id: TICKET_ID, status: 'RUNNING' },
      ],
      node: { node_key: 'n1', external_issue: 'jionpz/keel#180', depends_on: ['dep-1'] },
      stages: [
        makeStage({
          id: 's-exec',
          stage: 'execute',
          attempt: 1,
          status: 'SUCCEEDED',
          usage: { cost_usd: 0.25 },
        }),
        makeStage({
          id: 's-ver-1',
          stage: 'verify',
          attempt: 1,
          status: 'FAILED',
          error: 'TEST_FAILED',
        }),
        makeStage({
          id: 's-ver-2',
          stage: 'verify',
          attempt: 2,
          status: 'SUCCEEDED',
          result: { claim: '二轮通过' },
        }),
      ],
      checkTargets: [
        {
          id: 'chk-1',
          pr_number: 180,
          pr_url: 'https://github.com/jionpz/keel/pull/180',
          base_branch: 'main',
          head_branch: 'feat/180',
          head_sha: 'b'.repeat(40),
          required_checks: ['ci/test'],
          status: 'READY',
          attempts: 1,
          last_observed_at: BASE_ISO,
          last_error: null,
          created_at: BASE_ISO,
          updated_at: BASE_ISO,
        },
      ],
    })

    const model = projectTicketViewModel(detail, null, Date.parse(BASE_ISO) + 5_000)
    expect(model.steps.find((s) => s.key === 'execute')?.status).toBe('done')
    expect(model.steps.find((s) => s.key === 'verify')?.status).toBe('done')
    expect(model.steps.find((s) => s.key === 'review')?.status).toBe('active')
    expect(model.attemptLabel).toContain('第 11 次尝试（上限 30）')
    expect(model.reworkLabel).toContain('2')
    expect(model.relations.some((r) => r.targetTaskId === 't-dep')).toBe(true)
    expect(model.prs[0]?.title).toContain('180')
    expect(model.inspector.costSummary).toBe('$0.49')
    expect(model.inspector.canPause).toBe(true)
    expect(model.inspector.canCancel).toBe(true)
  })

  it('PAUSED 绑 PR / PR_CHECKS_FAILED / DONE 生成准确 NextStep 动作，check_reobservation 已结算不再弹出', () => {
    const pausedPr = makeTicketDetail({
      ticket: { status: 'PAUSED', current_stage: 'land' },
      checkTargets: [
        {
          id: 'chk-paused',
          pr_number: 42,
          pr_url: 'https://github.com/jionpz/keel/pull/42',
          base_branch: 'main',
          head_branch: 'feat/42',
          head_sha: 'c'.repeat(40),
          required_checks: ['ci'],
          status: 'CHECKING',
          attempts: 1,
          last_observed_at: BASE_ISO,
          last_error: null,
          created_at: BASE_ISO,
          updated_at: BASE_ISO,
        },
      ],
    })
    expect(projectTicketViewModel(pausedPr).inspector.nextStep.inlineAction?.kind).toBe(
      'reconcile_pr',
    )

    const failedChecks = makeTicketDetail({
      ticket: { status: 'PR_CHECKS_FAILED', current_stage: 'land' },
      checkTargets: [
        {
          id: 'chk-fail',
          pr_number: 43,
          pr_url: 'https://github.com/jionpz/keel/pull/43',
          base_branch: 'main',
          head_branch: 'feat/43',
          head_sha: 'd'.repeat(40),
          required_checks: ['ci'],
          status: 'FAILED',
          failure_kind: 'CHECK_TIMEOUT',
          attempts: 1,
          last_observed_at: BASE_ISO,
          last_error: 'CHECK_TIMEOUT: timed out',
          created_at: BASE_ISO,
          updated_at: BASE_ISO,
        },
      ],
    })
    expect(projectTicketViewModel(failedChecks).inspector.nextStep.inlineAction?.kind).toBe(
      'reobserve_checks',
    )

    const settledReobserve = makeTicketDetail({
      ...failedChecks,
      decisions: [
        {
          id: DECISION_ID,
          revision: 1,
          decision_key: 'dk-reobs',
          kind: 'execution_gate',
          action_category: 'check_reobservation',
          status: 'RESOLVED',
          question: '是否继续重试 CI？',
          options: [{ id: 'stop', label: '停止重试' }],
          created_at: BASE_ISO,
          updated_at: BASE_ISO,
        },
      ],
    })
    expect(projectTicketViewModel(settledReobserve).inspector.nextStep.inlineAction).toBeFalsy()

    const doneWithPr = makeTicketDetail({
      ticket: { status: 'DONE', current_stage: 'land' },
      checkTargets: pausedPr.checkTargets,
    })
    const doneVm = projectTicketViewModel(doneWithPr)
    expect(doneVm.inspector.nextStep.kind).toBe('done_with_pr')
    expect(doneVm.inspector.nextStep.href).toBe('https://github.com/jionpz/keel/pull/42')
  })

  it('扩圈决策（#327）在 workflow.scope_paths 受限时隐藏不可兑现直扩选项并给出替代指引，优先显示 operator_summary', () => {
    const scopeDetail = makeTicketDetail({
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
          question: '改动超出 web/，是否允许扩大范围？',
          impact: { affected_resources: ['src/cli/console.ts'] },
          options: [
            {
              id: 'expand_ticket_scope',
              label: '批准扩展当前节点 scope_paths 至 src/cli/console.ts',
            },
            { id: 'rework_in_scope', label: '在原范围内返工' },
          ],
          created_at: BASE_ISO,
          updated_at: BASE_ISO,
        },
      ],
      proposals: [
        {
          id: 'prop-1',
          request_id: DECISION_ID,
          request_revision: 1,
          payload: {
            recommended_option_id: 'rework_in_scope',
            operator_summary: '建议收敛改动到 web/ 内完成',
            rationale: '详细审计依据：外层工作流限制了 scope_paths',
          },
          created_at: BASE_ISO,
        },
      ],
    })

    const vm = projectTicketViewModel(scopeDetail)
    expect(vm.inspector.gate?.tianwenNote).toBe('建议收敛改动到 web/ 内完成')
    expect(vm.inspector.gate?.tianwenDetail).toContain('详细审计依据')
    expect(vm.inspector.gate?.options.map((o) => o.id)).toEqual(['rework_in_scope'])
    expect(
      vm.inspector.gate?.scopeGuidance?.commands.some((c) => c.includes('register-repo')),
    ).toBe(true)
  })
})

describe('工作流详情视图模型、时间线归并与群聊投影', () => {
  it('workflow 详情在 CANCELLED/PAUSED/READY 状态正确映射 5 步进度条、正文拆解与重试能力', () => {
    const wfDetail: WorkflowDetailInput = {
      projection: 'jstack-managed-v1',
      workflow: {
        id: WF_ID,
        repo_id: 'r1',
        package_digest: 'p',
        request:
          'GitHub issue #300: 标题精简\n\n正文章节\n\n来源: https://github.com/jionpz/keel/issues/300',
        status: 'PAUSED',
        completion_target: 'pr_ready',
        current_graph_version: 1,
        external_issue: 'jionpz/keel#300',
        last_error: 'STAGE_TIMEOUT',
        created_at: BASE_ISO,
        updated_at: BASE_ISO,
      },
      graph: { version: 1, status: 'COMMITTED' },
      nodes: [
        {
          id: 'n1',
          node_key: 'step1',
          status: 'FAILED',
          ticket_task_id: TICKET_ID,
          ticket_status: 'READY',
        },
      ],
      evidence: [],
    }
    const pausedVm = projectWorkflowFallbackViewModel(wfDetail)
    expect(pausedVm.steps).toHaveLength(5)
    expect(pausedVm.objectiveMarkdown).toBe('正文章节')
    expect(pausedVm.sourceUrl).toBe('https://github.com/jionpz/keel/issues/300')
    expect(pausedVm.inspector.nextStep.inlineAction?.kind).toBe('retry_workflow')

    const cancelledVm = projectWorkflowFallbackViewModel({
      ...wfDetail,
      workflow: { ...wfDetail.workflow, status: 'CANCELLED', last_error: null },
    })
    expect(cancelledVm.steps.every((s) => s.status !== 'active')).toBe(true)
    expect(cancelledVm.inspector.nextStep.inlineAction).toBeFalsy()
  })

  it('时间线合并 309 条同 stageId 心跳、去重 AttemptStarted 并过滤群聊非 http(s) 外链', () => {
    const raw: TimelineEntry[] = Array.from({ length: 309 }, (_, idx) => ({
      id: `hb-${idx}`,
      timeIso: `2026-12-01T10:00:${String(idx % 60).padStart(2, '0')}Z`,
      actorName: '开发代理',
      actorKind: 'dev',
      tagLabel: '心跳',
      summary: idx === 10 ? '正在跑测试' : '',
      isToolEvent: true,
      rawType: 'ManagedTicketProgress',
      payload: {
        stageId: 'st-1',
        stage: 'execute',
        attempt: 1,
        kind: idx === 10 ? 'message_update' : 'heartbeat',
        ...(idx === 10 ? { message: '正在跑测试' } : {}),
      },
    }))
    const collapsed = collapseTimelineProgress(raw)
    expect(collapsed).toHaveLength(1)
    expect(collapsed[0]?.run?.count).toBe(309)
    expect(collapsed[0]?.run?.readableMessages).toHaveLength(1)

    const merged = mergeAttemptStarts([
      {
        id: 'att',
        timeIso: BASE_ISO,
        actorName: '系统',
        actorKind: 'system',
        tagLabel: '尝试',
        summary: '尝试开始',
        isToolEvent: false,
        rawType: 'ManagedTicketAttemptStarted',
        payload: { stage: 'execute', attempt: 1 },
      },
      {
        id: 'st',
        timeIso: BASE_ISO,
        actorName: '开发代理',
        actorKind: 'dev',
        tagLabel: '开始',
        summary: '开发开始',
        isToolEvent: false,
        rawType: 'ManagedTicketStageStarted',
        payload: { stage: 'execute', attempt: 1 },
      },
    ])
    expect(merged).toHaveLength(1)
    expect(merged[0]?.rawType).toBe('ManagedTicketStageStarted')

    const narrative = describeTimelineEvent(
      'ManagedTicketReworkRequested',
      { stage: 'review', attempt: 1, findings: ['[P1] 缺少测试'] },
      [],
    )
    expect(narrative?.findings).toEqual(['[P1] 缺少测试'])

    const chat = buildTicketChatMessages(
      makeTicketDetail({
        stages: [makeStage({ stage: 'execute', attempt: 1 })],
        decisions: [
          {
            id: DECISION_ID,
            revision: 1,
            decision_key: 'dk-chat',
            kind: 'execution_gate',
            action_category: 'execution_gate',
            status: 'RESOLVED',
            question: '批准继续？',
            options: [{ id: 'yes', label: '继续' }],
            created_at: BASE_ISO,
            updated_at: BASE_ISO,
          },
        ],
        resolutions: [
          {
            id: 'res-1',
            request_id: DECISION_ID,
            request_revision: 1,
            disposition: 'human_confirmed',
            answer_option_id: 'yes',
            answer: '继续',
            rationale: '确认',
            evidence_grade: 'human',
            actor: { type: 'human' },
            resolved_at: BASE_ISO,
          },
        ],
        node: { node_key: 'n1', external_issue: 'javascript:alert(1)' },
      }),
    )
    expect(chat.some((m) => m.senderKind === 'human')).toBe(true)
    expect(chat.every((m) => !m.linkHref || m.linkHref.startsWith('http'))).toBe(true)

    const wfChat = buildWorkflowChatMessages({
      projection: 'jstack-managed-v1',
      workflow: {
        id: WF_ID,
        repo_id: 'r1',
        package_digest: 'p',
        request: '父任务',
        status: 'RUNNING',
        completion_target: 'pr_ready',
        current_graph_version: 1,
        external_issue: 'jionpz/keel#99',
        last_error: null,
        created_at: BASE_ISO,
        updated_at: BASE_ISO,
      },
      graph: null,
      nodes: [
        {
          id: 'n1',
          node_key: 'sub-1',
          ticket_id: 'keel-99-1',
          ticket_task_id: 't1',
          status: 'RUNNING',
        },
      ],
      evidence: [],
    })
    expect(wfChat.length).toBeGreaterThan(0)
  })
})
