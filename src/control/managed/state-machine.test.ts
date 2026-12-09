import { describe, expect, it } from 'vitest'
import {
  assertTicketTransition,
  assertWorkflowTransition,
  isAllowedManagedTicketTransition,
  isAllowedManagedWorkflowTransition,
  isManagedTicketTerminal,
  isManagedWorkflowTerminal,
  MANAGED_TICKET_STATUSES,
  MANAGED_TICKET_TRANSITIONS,
  MANAGED_WORKFLOW_STATUSES,
  MANAGED_WORKFLOW_TRANSITIONS,
  projectManagedTicketLifecycle,
  projectManagedWorkflowLifecycle,
  resolveTicketTransition,
  resolveWorkflowTransition,
} from './state-machine.js'

describe('managed 状态机纯转移表', () => {
  it('workflow 与 ticket 终态不允许自发迁移出终态', () => {
    for (const status of MANAGED_WORKFLOW_STATUSES) {
      if (isManagedWorkflowTerminal(status)) {
        expect(MANAGED_WORKFLOW_TRANSITIONS.some((rule) => rule.from === status)).toBe(false)
      }
    }
    for (const status of MANAGED_TICKET_STATUSES) {
      if (isManagedTicketTerminal(status)) {
        expect(MANAGED_TICKET_TRANSITIONS.some((rule) => rule.from === status)).toBe(false)
      }
    }
  })

  it('关键生命周期边校验正确', () => {
    expect(isAllowedManagedWorkflowTransition('ROUTING', 'READY')).toBe(true)
    expect(isAllowedManagedWorkflowTransition('DONE', 'READY')).toBe(false)
    expect(isAllowedManagedTicketTransition('PR_READY', 'MERGING')).toBe(true)
    expect(isAllowedManagedTicketTransition('MERGING', 'MERGED')).toBe(true)
    expect(isAllowedManagedTicketTransition('CANCELLED', 'READY')).toBe(false)
  })

  it('resolve/assertWorkflowTransition 与 resolve/assertTicketTransition 支持按 trigger 精确裁决', () => {
    expect(resolveWorkflowTransition('ROUTING', 'READY', 'CommitPlan')).toEqual({
      ok: true,
      ruleId: 'MW-002',
      trigger: 'CommitPlan',
      from: 'ROUTING',
      to: 'READY',
    })
    expect(resolveWorkflowTransition('ROUTING', 'READY', 'WorkflowRetry')).toMatchObject({
      ok: false,
      from: 'ROUTING',
      to: 'READY',
    })
    expect(assertWorkflowTransition('PAUSED', 'RUNNING', 'ClaimWorkflow')).toBe('MW-023')
    expect(() => assertWorkflowTransition('DONE', 'READY')).toThrow(/非法 workflow 状态转移/)

    expect(resolveTicketTransition('PR_READY', 'MERGING', 'QueueAutoMerge')).toEqual({
      ok: true,
      ruleId: 'MT-018',
      trigger: 'QueueAutoMerge',
      from: 'PR_READY',
      to: 'MERGING',
    })
    expect(resolveTicketTransition('PR_READY', 'MERGING', 'PrDecisionApprove')).toMatchObject({
      ok: false,
      from: 'PR_READY',
      to: 'MERGING',
    })
    expect(assertTicketTransition('MERGED', 'DONE', 'ArchiveMerged')).toBe('MT-032')
    expect(assertTicketTransition('WAITING_GATEWAY', 'READY', 'HeadDriftReverify')).toBe('MT-054')
    expect(assertTicketTransition('WAITING_GATEWAY', 'WAITING_HUMAN', 'HeadDriftNeedsHuman')).toBe(
      'MT-055',
    )
    expect(assertTicketTransition('PR_READY', 'READY', 'HeadDriftReverify')).toBe('MT-056')
    expect(assertTicketTransition('MERGING', 'READY', 'BranchSyncOrDriftReverify')).toBe('MT-057')
    expect(assertTicketTransition('PAUSED', 'WAITING_HUMAN', 'HeadDriftNeedsHuman')).toBe('MT-058')
    expect(assertTicketTransition('PR_CHECKS_FAILED', 'CHECKING', 'AutoReobserve')).toBe('MT-059')
    expect(assertTicketTransition('PAUSED', 'WAITING_HUMAN', 'SupervisorNeedDecision')).toBe(
      'MT-060',
    )
    expect(assertTicketTransition('PAUSED', 'FAILED', 'SupervisorFailTicket')).toBe('MT-061')
    expect(assertTicketTransition('WAITING_HUMAN', 'FAILED', 'SupervisorFailTicket')).toBe('MT-062')
    expect(assertTicketTransition('WAITING_HUMAN', 'CHECKING', 'SupervisorReobserve')).toBe(
      'MT-063',
    )
    expect(assertTicketTransition('WAITING_HUMAN', 'PR_READY', 'PolicyReevalRequeueMerge')).toBe(
      'MT-064',
    )
    expect(assertTicketTransition('RUNNING', 'PR_READY', 'CompleteElevatedReview')).toBe('MT-065')
    expect(assertWorkflowTransition('PAUSED', 'FAILED', 'SupervisorWorkflowFailed')).toBe('MW-035')
    expect(() => assertTicketTransition('CANCELLED', 'READY')).toThrow(/非法 ticket 状态转移/)
  })

  it('projectManagedTicketLifecycle 与 projectManagedWorkflowLifecycle 纯投影收敛顶层生命周期与责任方', () => {
    expect(projectManagedTicketLifecycle({ status: 'READY' }).lifecycle).toBe('READY')
    expect(
      projectManagedTicketLifecycle({
        status: 'READY',
        nextEligibleAt: '2026-12-09T06:00:00Z',
      }),
    ).toMatchObject({ lifecycle: 'WAITING', responsibleParty: 'task_agent' })
    expect(projectManagedTicketLifecycle({ status: 'WAITING_HUMAN' })).toMatchObject({
      lifecycle: 'NEEDS_OWNER',
      responsibleParty: 'owner',
    })
    expect(
      projectManagedTicketLifecycle({ status: 'CHECKING', completionTarget: 'merged' }),
    ).toMatchObject({ lifecycle: 'WAITING', responsibleParty: 'delivery_gateway' })
    expect(
      projectManagedTicketLifecycle({ status: 'PR_READY', completionTarget: 'pr_ready' }).lifecycle,
    ).toBe('DONE')
    expect(
      projectManagedTicketLifecycle({ status: 'PR_READY', completionTarget: 'merged' }).lifecycle,
    ).toBe('WAITING')
    expect(
      projectManagedTicketLifecycle({ status: 'PAUSED', lastError: 'PAUSED: operator hold' }),
    ).toMatchObject({ lifecycle: 'PAUSED', responsibleParty: 'owner' })
    expect(
      projectManagedTicketLifecycle({
        status: 'PAUSED',
        lastError: 'DEPENDENCY_WAIT:task-upstream',
      }),
    ).toMatchObject({ lifecycle: 'WAITING', responsibleParty: 'tianwen_supervisor' })
    expect(projectManagedWorkflowLifecycle('DONE').lifecycle).toBe('DONE')
    expect(projectManagedWorkflowLifecycle('WAITING_HUMAN').lifecycle).toBe('NEEDS_OWNER')
  })
})
