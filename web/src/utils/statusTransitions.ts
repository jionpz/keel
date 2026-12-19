import type { ConsoleMeta, WorkItem } from '../types.js'
import { eventTypeLabel } from './timelineFacts.js'
import { isWorkItemCompleted, recordNeedsHuman, statusDisplayLabel } from './workItems.js'

const STORAGE_KEY = 'keel-status-transitions-v1'
export const STATUS_TRANSITION_WINDOW_MS = 24 * 60 * 60 * 1000
const MAX_EVENTS_PER_REPO = 30

export interface StatusTransitionEvent {
  readonly id: string
  readonly itemId: string
  readonly repo: string
  readonly shortRef: string
  readonly title: string
  readonly fromLabel: string
  readonly toLabel: string
  readonly toStatus: string
  readonly changedAt: string
  readonly isCompleted: boolean
}

export interface StatusTrackerState {
  readonly snapshots: Readonly<Record<string, Readonly<Record<string, string>>>>
  readonly events: Readonly<Record<string, readonly StatusTransitionEvent[]>>
}

export interface RecentStatusUpdateItem {
  readonly id: string
  readonly itemId: string
  readonly item: WorkItem | null
  readonly shortRef: string
  readonly title: string
  readonly fromLabel: string | null
  readonly toLabel: string
  readonly status: string
  readonly changedAt: string
  readonly eventHint: string | null
  readonly isTransition: boolean
  readonly isCompleted: boolean
  readonly needsHuman: boolean
}

export function createEmptyStatusTrackerState(): StatusTrackerState {
  return { snapshots: {}, events: {} }
}

export function loadStatusTrackerState(): StatusTrackerState {
  try {
    if (typeof localStorage === 'undefined') return createEmptyStatusTrackerState()
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return createEmptyStatusTrackerState()
    const parsed = JSON.parse(raw) as Partial<StatusTrackerState>
    if (!parsed || typeof parsed !== 'object') return createEmptyStatusTrackerState()
    return {
      snapshots: parsed.snapshots && typeof parsed.snapshots === 'object' ? parsed.snapshots : {},
      events: parsed.events && typeof parsed.events === 'object' ? parsed.events : {},
    }
  } catch {
    return createEmptyStatusTrackerState()
  }
}

export function persistStatusTrackerState(state: StatusTrackerState): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  } catch {
    // 忽略存储配额或隐私模式异常
  }
}

function pruneEvents(
  events: readonly StatusTransitionEvent[],
  nowMs: number,
): StatusTransitionEvent[] {
  const cutoff = nowMs - STATUS_TRANSITION_WINDOW_MS
  return events
    .filter((ev) => {
      const ms = Date.parse(ev.changedAt)
      return Number.isFinite(ms) && ms >= cutoff
    })
    .sort((a, b) => Date.parse(b.changedAt) - Date.parse(a.changedAt))
    .slice(0, MAX_EVENTS_PER_REPO)
}

function itemDisplayRef(item: WorkItem): string {
  const rawId = item.ticket_id?.trim()
  if (rawId && !item.external_issue) return rawId
  return item.shortRef
}

function resolveTransitionTimestamp(item: WorkItem, nowMs: number): string {
  const candidate = item.status_updated_at ?? item.updated_at
  if (candidate) {
    const ms = Date.parse(candidate)
    if (Number.isFinite(ms) && ms >= nowMs - STATUS_TRANSITION_WINDOW_MS && ms <= nowMs + 60_000) {
      return candidate
    }
  }
  return new Date(nowMs).toISOString()
}

/**
 * 对比单项目当前状态快照：
 * - 首次见到项目时只记录基线，不把存量列表误判为刚刚变更；
 * - 后续轮询检测到 statusDisplayLabel 变化时记录「旧状态 → 新状态」，包含变为已完成/已合并的项。
 */
export function reconcileRepoStatusTransitions(
  prevState: StatusTrackerState,
  repo: string,
  items: readonly WorkItem[],
  meta: ConsoleMeta | null,
  nowMs = Date.now(),
): { readonly state: StatusTrackerState; readonly changed: boolean } {
  if (!repo || items.length === 0) {
    return { state: prevState, changed: false }
  }

  const prevSnapshot = prevState.snapshots[repo]
  const nextSnapshot: Record<string, string> = {}
  for (const item of items) {
    nextSnapshot[item.id] = statusDisplayLabel(item, meta)
  }

  if (!prevSnapshot) {
    return {
      state: {
        snapshots: { ...prevState.snapshots, [repo]: nextSnapshot },
        events: prevState.events,
      },
      changed: true,
    }
  }

  const existingEvents = pruneEvents(prevState.events[repo] ?? [], nowMs)
  const newEvents: StatusTransitionEvent[] = []
  let snapshotChanged = Object.keys(prevSnapshot).length !== Object.keys(nextSnapshot).length

  for (const item of items) {
    const nextLabel = nextSnapshot[item.id] ?? statusDisplayLabel(item, meta)
    const prevLabel = prevSnapshot[item.id]
    if (prevLabel !== nextLabel) snapshotChanged = true
    if (prevLabel !== undefined && prevLabel !== nextLabel) {
      const changedAt = resolveTransitionTimestamp(item, nowMs)
      newEvents.push({
        id: `${item.id}:${prevLabel}->${nextLabel}:${changedAt}:${nowMs}`,
        itemId: item.id,
        repo,
        shortRef: itemDisplayRef(item),
        title: item.title,
        fromLabel: prevLabel,
        toLabel: nextLabel,
        toStatus: item.status,
        changedAt,
        isCompleted: isWorkItemCompleted(item),
      })
    }
  }

  const mergedEvents = pruneEvents([...newEvents, ...existingEvents], nowMs)
  const eventsChanged =
    newEvents.length > 0 || mergedEvents.length !== (prevState.events[repo]?.length ?? 0)

  if (!snapshotChanged && !eventsChanged) {
    return { state: prevState, changed: false }
  }

  return {
    state: {
      snapshots: { ...prevState.snapshots, [repo]: nextSnapshot },
      events: { ...prevState.events, [repo]: mergedEvents },
    },
    changed: true,
  }
}

/** 面向极窄侧栏的紧凑相对时间（刚刚 / 3分前 / 2小时前 / 1天前）。 */
export function fmtCompactRelative(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return ''
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  const diff = Math.max(0, nowMs - ms)
  if (diff < 60_000) return '刚刚'
  const mins = Math.floor(diff / 60_000)
  if (mins < 60) return `${mins}分前`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}小时前`
  const days = Math.floor(hours / 24)
  return `${days}天前`
}

/**
 * 合并「会话捕获到的真实状态跃迁」与「24h 内有非心跳状态更新的冷启动工作项」，
 * 优先展示带 `旧状态 → 新状态` 的实时跃迁，避免状态变更后消失找不到。
 */
export function buildRecentStatusUpdates(
  items: readonly WorkItem[],
  transitions: readonly StatusTransitionEvent[],
  meta: ConsoleMeta | null,
  nowMs = Date.now(),
  limit = 5,
): RecentStatusUpdateItem[] {
  const byId = new Map<string, WorkItem>()
  for (const item of items) {
    byId.set(item.id, item)
  }

  const out: RecentStatusUpdateItem[] = []
  const seenItemIds = new Set<string>()
  const cutoff = nowMs - STATUS_TRANSITION_WINDOW_MS

  const validTransitions = pruneEvents(transitions, nowMs)
  for (const ev of validTransitions) {
    if (seenItemIds.has(ev.itemId)) continue
    const liveItem = byId.get(ev.itemId) ?? null
    if (!liveItem) continue
    seenItemIds.add(ev.itemId)
    const liveToLabel = statusDisplayLabel(liveItem, meta)
    out.push({
      id: ev.id,
      itemId: ev.itemId,
      item: liveItem,
      shortRef: itemDisplayRef(liveItem),
      title: liveItem.title,
      fromLabel: ev.fromLabel === liveToLabel ? null : ev.fromLabel,
      toLabel: liveToLabel,
      status: liveItem.status,
      changedAt: ev.changedAt,
      eventHint: null,
      isTransition: true,
      isCompleted: isWorkItemCompleted(liveItem),
      needsHuman: recordNeedsHuman(liveItem),
    })
    if (out.length >= limit) return out
  }

  // 冷启动补充：只看无心跳的 status_updated_at 在 24h 内的工作项
  const coldCandidates = items
    .filter((item) => {
      if (seenItemIds.has(item.id)) return false
      const ts = item.status_updated_at ?? item.updated_at
      if (!ts) return false
      const ms = Date.parse(ts)
      return Number.isFinite(ms) && ms >= cutoff
    })
    .sort((a, b) => {
      const aMs = Date.parse(a.status_updated_at ?? a.updated_at ?? '') || 0
      const bMs = Date.parse(b.status_updated_at ?? b.updated_at ?? '') || 0
      return bMs - aMs
    })

  for (const item of coldCandidates) {
    if (out.length >= limit) break
    const ts = item.status_updated_at ?? item.updated_at ?? ''
    const eventHint =
      item.last_status_event_label ??
      (item.last_status_event ? eventTypeLabel(item.last_status_event) : null)
    out.push({
      id: `recent:${item.id}:${ts}`,
      itemId: item.id,
      item,
      shortRef: itemDisplayRef(item),
      title: item.title,
      fromLabel: null,
      toLabel: statusDisplayLabel(item, meta),
      status: item.status,
      changedAt: ts,
      eventHint,
      isTransition: false,
      isCompleted: isWorkItemCompleted(item),
      needsHuman: recordNeedsHuman(item),
    })
  }

  return out
}
