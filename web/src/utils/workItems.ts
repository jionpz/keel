import type {
  ConsoleMeta,
  LegacyTaskRow,
  ProjectActionGroup,
  ProjectGroup,
  RepoRecord,
  WorkflowNodeSummary,
  WorkflowRecord,
  WorkItem,
  WorkItemKind,
} from '../types.js'
import { extractIssueRefNumber, shortId, shortRepo } from './format.js'

const LEGACY_GATE_ACTION_STATUSES = new Set(['S-HUMAN_REVIEW', 'S-NEED_CLARIFICATION'])
const LEGACY_TERMINAL_STATUSES = new Set(['S-DONE', 'S-FAILED', 'S-ABANDONED', 'S-REJECTED'])
const MANAGED_TERMINAL_STATUSES = new Set(['DONE', 'ARCHIVED', 'FAILED', 'CANCELLED'])

export function isLegacyGateStatus(status: string): boolean {
  return LEGACY_GATE_ACTION_STATUSES.has(status)
}

export function laterTimestamp(
  current: string | null | undefined,
  candidate: string | null | undefined,
): string | null {
  if (!candidate) return current ?? null
  if (!current) return candidate
  const currMs = Date.parse(current)
  const candMs = Date.parse(candidate)
  if (!Number.isFinite(currMs)) return candidate
  if (!Number.isFinite(candMs)) return current
  return candMs > currMs ? candidate : current
}

function ticketShortRef(node: WorkflowNodeSummary, fallbackId: string): string {
  const issueRef = extractIssueRefNumber(node.external_issue)
  if (issueRef) return issueRef
  if (node.ticket_id) return node.ticket_id
  if (node.node_key) return node.node_key
  return shortId(fallbackId)
}

export function workItems(
  tasks: readonly LegacyTaskRow[],
  workflows: readonly WorkflowRecord[],
): WorkItem[] {
  const out: WorkItem[] = []

  for (const task of tasks) {
    out.push({
      id: task.id,
      item_type: 'task',
      title: task.title || shortId(task.id),
      shortRef: `#${shortId(task.id)}`,
      status: task.status,
      repo: task.repo || '未关联仓库',
      repo_id: task.repo_id ?? null,
      repo_provider: task.repo_provider ?? null,
      work_branch: task.work_branch ?? null,
      control_mode: task.control_mode ?? 'auto',
      run_count: task.run_count ?? null,
      total_cost_usd: task.total_cost_usd ?? null,
      updated_at: task.updated_at ?? task.created_at ?? null,
      raw: task,
    })
  }

  for (const wf of workflows) {
    const tickets = wf.tickets ?? []
    if (tickets.length === 0) {
      out.push({
        id: wf.id,
        item_type: 'workflow',
        title: wf.request || `工作流 ${shortId(wf.id)}`,
        shortRef: extractIssueRefNumber(wf.external_issue) ?? `WF-${shortId(wf.id)}`,
        status: wf.status,
        repo: wf.repo || '未关联仓库',
        repo_id: wf.repo_id ?? null,
        repo_provider: wf.repo_provider ?? null,
        workflow_id: wf.id,
        external_issue: wf.external_issue ?? null,
        run_count: wf.run_count ?? null,
        updated_at: wf.activity_at ?? wf.updated_at ?? wf.created_at ?? null,
        raw: wf,
      })
      continue
    }

    for (const node of tickets) {
      const effectiveStatus = node.ticket_status ?? node.status ?? wf.status
      const id = node.ticket_task_id ?? `${wf.id}:${node.ticket_id ?? node.node_key ?? 'node'}`
      out.push({
        id,
        item_type: 'ticket',
        title: node.ticket_title || node.ticket_id || node.node_key || '未命名 Ticket',
        shortRef: ticketShortRef(node, id),
        status: effectiveStatus,
        repo: wf.repo || '未关联仓库',
        repo_id: wf.repo_id ?? null,
        repo_provider: wf.repo_provider ?? null,
        workflow_id: wf.id,
        ticket_task_id: node.ticket_task_id ?? null,
        node_key: node.node_key ?? null,
        ticket_id: node.ticket_id ?? null,
        external_issue: node.external_issue ?? null,
        current_stage: node.current_stage ?? node.latest_stage ?? null,
        decision_status: node.decision_status ?? null,
        decision_question: node.decision_question ?? null,
        ticket_error: node.ticket_error ?? node.last_error ?? null,
        run_count: node.run_count ?? null,
        updated_at:
          laterTimestamp(node.activity_at ?? node.updated_at, wf.updated_at) ??
          wf.created_at ??
          null,
        last_progress_at: node.last_progress_at ?? null,
        raw: node,
      })
    }
  }

  out.sort((a, b) => {
    const aMs = a.updated_at ? Date.parse(a.updated_at) : 0
    const bMs = b.updated_at ? Date.parse(b.updated_at) : 0
    return (Number.isFinite(bMs) ? bMs : 0) - (Number.isFinite(aMs) ? aMs : 0)
  })

  return out
}

const WORK_ITEM_TYPE_RANK: Record<WorkItem['item_type'], number> = {
  ticket: 0,
  task: 1,
  workflow: 2,
}

export interface WorkItemGroup {
  readonly key: string
  readonly repo: string
  readonly shortRef: string
  readonly title: string
  readonly primary: WorkItem
  readonly children: readonly WorkItem[]
  readonly updatedAt: string | null
}

/**
 * 展示层按 issue 归组：不合并事实，只把同一 repo + issue 短引用的工作项放在一起。
 * 主对象优先 ticket，其次 task，最后 workflow；组内顺序决定默认打开的对象。
 */
export function groupWorkItems(items: readonly WorkItem[]): WorkItemGroup[] {
  const map = new Map<string, WorkItem[]>()
  for (const item of items) {
    const key = `${item.repo}|${item.shortRef}`
    const bucket = map.get(key)
    if (bucket) bucket.push(item)
    else map.set(key, [item])
  }

  const groups: WorkItemGroup[] = []
  for (const [key, bucket] of map) {
    const children = [...bucket].sort((a, b) => {
      const rank = WORK_ITEM_TYPE_RANK[a.item_type] - WORK_ITEM_TYPE_RANK[b.item_type]
      if (rank !== 0) return rank
      const aMs = a.updated_at ? Date.parse(a.updated_at) : 0
      const bMs = b.updated_at ? Date.parse(b.updated_at) : 0
      return (Number.isFinite(bMs) ? bMs : 0) - (Number.isFinite(aMs) ? aMs : 0)
    })
    const primary = children[0]
    if (!primary) continue
    let updatedAt: string | null = null
    for (const child of children) {
      updatedAt = laterTimestamp(updatedAt, child.updated_at)
    }
    groups.push({
      key,
      repo: primary.repo,
      shortRef: primary.shortRef,
      title: primary.title,
      primary,
      children,
      updatedAt,
    })
  }

  groups.sort((a, b) => {
    const aMs = a.updatedAt ? Date.parse(a.updatedAt) : 0
    const bMs = b.updatedAt ? Date.parse(b.updatedAt) : 0
    return (Number.isFinite(bMs) ? bMs : 0) - (Number.isFinite(aMs) ? aMs : 0)
  })

  return groups
}

export function recordNeedsHuman(item: WorkItem): boolean {
  if (item.item_type === 'task') {
    return isLegacyGateStatus(item.status)
  }
  if (item.item_type === 'ticket') {
    if (item.decision_status === 'WAITING_HUMAN') return true
    if (item.decision_status === 'PROCESSING' || item.decision_status === 'OPEN') return false
    return item.status === 'WAITING_HUMAN'
  }
  const wf = item.raw as WorkflowRecord
  return Number(wf.waiting_human ?? 0) > 0
}

export function recordKind(item: WorkItem, meta?: ConsoleMeta | null): WorkItemKind {
  if (item.item_type === 'task') {
    const st = item.status
    if (st === 'S-DONE') return 'done'
    if (st === 'S-FAILED' || st === 'S-REJECTED' || st === 'S-ABANDONED') return 'bad'
    if (
      meta?.statuses.stage.includes(st) ||
      st === 'S-PM_ANALYZING' ||
      st === 'S-BRAINSTORM' ||
      st === 'S-RFC_DRAFT' ||
      st === 'S-DEVELOPING' ||
      st === 'S-QA' ||
      st === 'S-REVIEW'
    ) {
      return 'stage'
    }
    return 'gate'
  }

  if (item.item_type === 'ticket') {
    if (item.decision_status === 'PROCESSING') return 'stage'
    const st = item.status
    if (st === 'DONE' || st === 'ARCHIVED' || st === 'PR_READY') return 'done'
    if (st === 'FAILED' || st === 'CANCELLED' || st === 'PR_CHECKS_FAILED') return 'bad'
    if (st === 'RUNNING' || st === 'CHECKING') return 'stage'
    return 'gate'
  }

  const st = item.status
  if (st === 'DONE' || st === 'PR_READY') return 'done'
  if (st === 'FAILED' || st === 'CANCELLED') return 'bad'
  if (st === 'RUNNING') return 'stage'
  return 'gate'
}

export function projectGroupOf(item: WorkItem, meta?: ConsoleMeta | null): ProjectActionGroup {
  if (recordNeedsHuman(item)) return 'needs'
  const kind = recordKind(item, meta)
  if (kind === 'done' || kind === 'bad') return 'terminal'
  if (kind === 'stage') return 'stage'
  return 'waiting'
}

export function statusDisplayLabel(item: WorkItem, meta?: ConsoleMeta | null): string {
  if (item.item_type === 'ticket' && item.decision_status === 'PROCESSING') {
    return '天问处理中'
  }
  if (item.item_type === 'task') {
    return meta?.statusLabels[item.status] ?? item.status
  }
  return meta?.managedStatusLabels?.[item.status] ?? managedFallbackLabel(item.status)
}

export function managedFallbackLabel(status: string): string {
  const map: Record<string, string> = {
    ROUTING: '路由规划中',
    PENDING: '等待依赖',
    READY: '排队等待',
    RUNNING: '执行中',
    WAITING_HUMAN: '等待人工',
    WAITING_GATEWAY: '等待网关',
    PAUSED: '已暂停',
    PR_OPENED: 'PR 已创建',
    CHECKING: 'CI 检查中',
    PR_READY: '检查通过',
    PR_CHECKS_FAILED: 'CI 失败',
    ARCHIVED: '已归档',
    DONE: '已完成',
    FAILED: '已失败',
    CANCELLED: '已取消',
  }
  return map[status] ?? status
}

export function isTerminalWorkItem(item: WorkItem): boolean {
  return item.item_type === 'task'
    ? LEGACY_TERMINAL_STATUSES.has(item.status)
    : MANAGED_TERMINAL_STATUSES.has(item.status)
}

export function groupByRepo(
  items: readonly WorkItem[],
  repos: readonly RepoRecord[] = [],
  workflows: readonly WorkflowRecord[] = [],
  meta?: ConsoleMeta | null,
): ProjectGroup[] {
  const map = new Map<
    string,
    {
      repo: string
      repoId: string | null
      provider: string | null
      defaultBranch: string | null
      items: WorkItem[]
      counts: { all: number; stage: number; gate: number; done: number; bad: number }
      needsYou: number
      legacyRuns: number
      workflowRuns: Map<string, number | null>
      workflowNodes: Map<string, number>
      totalCostUsd: number
      lastUpdated: string | null
    }
  >()

  const ensureProject = (
    repoUrl: string,
    info?: { repoId?: string | null; provider?: string | null; defaultBranch?: string | null },
  ) => {
    const existing = map.get(repoUrl)
    if (existing) return existing
    const created = {
      repo: repoUrl,
      repoId: info?.repoId ?? null,
      provider: info?.provider ?? null,
      defaultBranch: info?.defaultBranch ?? null,
      items: [] as WorkItem[],
      counts: { all: 0, stage: 0, gate: 0, done: 0, bad: 0 },
      needsYou: 0,
      legacyRuns: 0,
      workflowRuns: new Map<string, number | null>(),
      workflowNodes: new Map<string, number>(),
      totalCostUsd: 0,
      lastUpdated: null as string | null,
    }
    map.set(repoUrl, created)
    return created
  }

  for (const r of repos) {
    ensureProject(r.repo, {
      repoId: r.id,
      provider: r.provider,
      defaultBranch: r.default_branch ?? null,
    })
  }

  const workflowById = new Map<string, WorkflowRecord>()
  for (const wf of workflows) {
    workflowById.set(wf.id, wf)
  }

  for (const item of items) {
    const proj = ensureProject(item.repo, {
      repoId: item.repo_id ?? null,
      provider: item.repo_provider ?? null,
    })
    proj.items.push(item)
    proj.counts.all += 1
    const kind = recordKind(item, meta)
    proj.counts[kind] += 1
    if (recordNeedsHuman(item)) proj.needsYou += 1
    proj.lastUpdated = laterTimestamp(proj.lastUpdated, item.updated_at)

    if (item.item_type === 'task') {
      proj.legacyRuns += Number(item.run_count ?? 0)
      proj.totalCostUsd += Number(item.total_cost_usd ?? 0) || 0
    } else if (item.workflow_id) {
      const wf = workflowById.get(item.workflow_id)
      if (wf) {
        if (!proj.workflowNodes.has(wf.id)) {
          proj.workflowNodes.set(wf.id, Number(wf.node_count ?? wf.tickets?.length ?? 0))
        }
        if (!proj.workflowRuns.has(wf.id)) {
          proj.workflowRuns.set(wf.id, wf.run_count == null ? null : Number(wf.run_count))
        }
      }
    }
  }

  const result: ProjectGroup[] = []
  for (const p of map.values()) {
    let wfRunSum = 0
    let unknownRuns = 0
    for (const rc of p.workflowRuns.values()) {
      if (rc === null) unknownRuns += 1
      else wfRunSum += rc
    }
    let nodeSum = 0
    for (const nc of p.workflowNodes.values()) nodeSum += nc

    result.push({
      repo: p.repo,
      repoId: p.repoId,
      shortName: shortRepo(p.repo),
      provider: p.provider,
      defaultBranch: p.defaultBranch,
      items: p.items,
      counts: p.counts,
      needsYou: p.needsYou,
      runs: p.legacyRuns + wfRunSum,
      nodes: nodeSum,
      unknownRuns,
      totalCostUsd: p.totalCostUsd,
      lastUpdated: p.lastUpdated,
    })
  }

  result.sort((a, b) => {
    if (b.needsYou !== a.needsYou) return b.needsYou - a.needsYou
    const aMs = a.lastUpdated ? Date.parse(a.lastUpdated) : 0
    const bMs = b.lastUpdated ? Date.parse(b.lastUpdated) : 0
    return (Number.isFinite(bMs) ? bMs : 0) - (Number.isFinite(aMs) ? aMs : 0)
  })

  return result
}
