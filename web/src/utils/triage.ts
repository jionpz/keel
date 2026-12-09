import type { ConsoleMeta, WorkItem } from '../types.js'
import { humanizeStatusPrefix } from './statusText.js'
import {
  recordHasUncertainGateway,
  recordIsRedline,
  recordNeedsHuman,
  statusDisplayLabel,
} from './workItems.js'

export type TriageLane = 'all' | 'redline' | 'human' | 'anomaly' | 'failed'

export interface TriageEntry {
  readonly children?: TriageEntry[]
  readonly item: WorkItem
  readonly lane: Exclude<TriageLane, 'all'>
  readonly priority: number
  readonly badgeLabel: string
  readonly badgeColor: string
  readonly reasonText: string
}

function classifyTriageEntry(item: WorkItem, meta: ConsoleMeta | null): TriageEntry | null {
  if (item.item_type === 'workflow' && item.status === 'FAILED') {
    return {
      item,
      lane: 'failed',
      priority: 40,
      badgeLabel: '工作流失败',
      badgeColor: 'error',
      reasonText: humanizeStatusPrefix(item.ticket_error || '工作流规划或执行失败'),
    }
  }

  if (recordIsRedline(item)) {
    return {
      item,
      lane: 'redline',
      priority: 10,
      badgeLabel: '红线待拍板',
      badgeColor: 'error',
      reasonText:
        item.decision_question ||
        '命中保护路径、大范围改动或高危合并红线，已暂停自动合并等待人工拍板。',
    }
  }

  if (
    recordNeedsHuman(item) ||
    (item.item_type === 'workflow' && item.status === 'WAITING_HUMAN')
  ) {
    return {
      item,
      lane: 'human',
      priority: 20,
      badgeLabel: '待人工确认',
      badgeColor: 'warning',
      reasonText: item.decision_question || '等待你确认下一步方案。',
    }
  }

  if (item.item_type !== 'ticket') return null

  if (recordHasUncertainGateway(item)) {
    return {
      item,
      lane: 'anomaly',
      priority: 25,
      badgeLabel: 'PR 状态待核对',
      badgeColor: 'error',
      reasonText: '推送或合并 PR 时未收到明确回执，请先核对远端状态，避免重复操作。',
    }
  }

  if (item.liveness_tone === 'stuck') {
    return {
      item,
      lane: 'anomaly',
      priority: 30,
      badgeLabel: '超 5 分钟无进展',
      badgeColor: 'warning',
      reasonText: humanizeStatusPrefix(
        item.ticket_error || `${statusDisplayLabel(item, meta)} 已超过 5 分钟无最新进展`,
      ),
    }
  }

  if (item.status === 'PR_CHECKS_FAILED') {
    return {
      item,
      lane: 'failed',
      priority: 35,
      badgeLabel: 'CI 未通过',
      badgeColor: 'error',
      reasonText: humanizeStatusPrefix(item.ticket_error || '远端必检 CI 用例未通过'),
    }
  }

  if (item.status === 'FAILED') {
    return {
      item,
      lane: 'failed',
      priority: 40,
      badgeLabel: '执行失败',
      badgeColor: 'error',
      reasonText: humanizeStatusPrefix(item.ticket_error || '任务执行异常终止'),
    }
  }

  if (item.status === 'PAUSED') {
    const errText = (item.ticket_error ?? '').trim()
    if (
      errText.startsWith('SYSTEMIC_ISSUE_WAIT:#') ||
      errText.startsWith('SYSTEMIC_EXTERNAL_WAIT:')
    ) {
      return null
    }
    if (errText.startsWith('SYSTEMIC_ISOLATED:')) {
      return {
        item,
        lane: 'failed',
        priority: 30,
        badgeLabel: '系统故障已隔离',
        badgeColor: 'error',
        reasonText: humanizeStatusPrefix(errText),
      }
    }
    if (errText.startsWith('PAUSED:')) {
      return {
        item,
        lane: 'human',
        priority: 22,
        badgeLabel: '人工已暂停',
        badgeColor: 'warning',
        reasonText: humanizeStatusPrefix(
          item.ticket_error || '任务已由操作者显式暂停，等待人工恢复或诊断。',
        ),
      }
    }
    return {
      item,
      lane: 'anomaly',
      priority: 28,
      badgeLabel: '系统暂停待救援',
      badgeColor: 'error',
      reasonText: humanizeStatusPrefix(
        item.ticket_error || '任务处于暂停且缺少自动出口，可触发天问诊断救援。',
      ),
    }
  }

  return null
}

export function buildTriageEntries(
  items: readonly WorkItem[],
  meta: ConsoleMeta | null,
): TriageEntry[] {
  const classified: TriageEntry[] = []
  for (const item of items) {
    const entry = classifyTriageEntry(item, meta)
    if (entry) classified.push(entry)
  }
  classified.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority
    return (Date.parse(b.item.updated_at ?? '') || 0) - (Date.parse(a.item.updated_at ?? '') || 0)
  })

  const groups = new Map<string, TriageEntry[]>()
  for (const entry of classified) {
    const key = entry.item.owner_decision_card?.dedup_key ?? entry.item.id
    const group = groups.get(key)
    if (group) group.push(entry)
    else groups.set(key, [entry])
  }
  const rows: TriageEntry[] = []
  for (const members of groups.values()) {
    const first = members[0]
    if (!first) continue
    const card = first.item.owner_decision_card
    rows.push(
      card && members.length > 1
        ? {
            ...first,
            children: members,
            reasonText: card.root_cause?.reasons.join('；') ?? card.fact,
          }
        : first,
    )
  }
  return rows
}
