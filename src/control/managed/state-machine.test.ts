import { describe, expect, it } from 'vitest'
import {
  isAllowedManagedTicketTransition,
  isAllowedManagedWorkflowTransition,
  isManagedTicketTerminal,
  isManagedWorkflowTerminal,
  MANAGED_TICKET_STATUSES,
  MANAGED_TICKET_TRANSITIONS,
  MANAGED_WORKFLOW_STATUSES,
  MANAGED_WORKFLOW_TRANSITIONS,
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
})
