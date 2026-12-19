import type { ConsoleMeta, WorkItem } from '../types.js'
import { humanizeStatusPrefix, isManualPauseError } from './statusText.js'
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

  if (item.item_type === 'workflow' && item.status === 'PAUSED') {
    const manualPause = item.is_manual_pause ?? isManualPauseError(item.ticket_error)
    return {
      item,
      lane: manualPause ? 'human' : 'anomaly',
      priority: manualPause ? 22 : 28,
      badgeLabel: manualPause ? '已手动暂停' : '工作流已暂停',
      badgeColor: manualPause ? 'warning' : 'error',
      reasonText: humanizeStatusPrefix(
        item.ticket_error || '工作流已暂停，可查看详情并决定是否重新调度。',
      ),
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
        '命中保护路径、大范围改动或高危合并红线，已暂停自动合并等待你拍板。',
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
      badgeLabel: '待你确认',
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
      badgeLabel: '长时间无进展',
      badgeColor: 'warning',
      reasonText: humanizeStatusPrefix(
        item.liveness_reason ||
          item.ticket_error ||
          `${statusDisplayLabel(item, meta)} 长时间未检测到新进展`,
      ),
    }
  }

  if (item.status === 'PR_CHECKS_FAILED' || item.status === 'CHECK_NOT_TRIGGERED') {
    return {
      item,
      lane: 'failed',
      priority: 35,
      badgeLabel: item.status === 'CHECK_NOT_TRIGGERED' ? 'CI 未触发' : 'CI 未通过',
      badgeColor: 'error',
      reasonText: humanizeStatusPrefix(
        item.ticket_error ||
          (item.status === 'CHECK_NOT_TRIGGERED'
            ? '远端必需 CI 检查尚未触发'
            : '远端必检 CI 用例未通过'),
      ),
    }
  }

  if (item.status === 'PR_CONFLICT') {
    return {
      item,
      lane: 'failed',
      priority: 34,
      badgeLabel: 'PR 合并冲突',
      badgeColor: 'error',
      reasonText: humanizeStatusPrefix(item.ticket_error || '远端 PR 存在合并冲突，需解决后继续。'),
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
    const manualPause = item.is_manual_pause ?? isManualPauseError(item.ticket_error)
    if (manualPause) {
      return {
        item,
        lane: 'human',
        priority: 22,
        badgeLabel: '人工已暂停',
        badgeColor: 'warning',
        reasonText: humanizeStatusPrefix(item.ticket_error || '任务已手动暂停，可随时恢复执行。'),
      }
    }
    return {
      item,
      lane: 'anomaly',
      priority: 28,
      badgeLabel: '异常暂停待处理',
      badgeColor: 'error',
      reasonText: humanizeStatusPrefix(
        item.ticket_error || '任务已暂停且暂未自动恢复，可触发天问诊断或打开详情排查。',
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
    const joinedReasons = card?.root_cause?.reasons?.filter(Boolean).join('；') ?? ''
    rows.push(
      card && members.length > 1
        ? {
            ...first,
            children: members,
            reasonText: joinedReasons || card.fact || first.reasonText,
          }
        : first,
    )
  }
  return rows
}
