import type {
  ConsoleMeta,
  ProjectActionGroup,
  ProjectGroup,
  RepoRecord,
  WorkflowNodeSummary,
  WorkflowRecord,
  WorkItem,
  WorkItemKind,
} from '../types.js'
import { extractIssueRefNumber, shortId, shortRepo } from './format.js'
import { humanStatusLabel } from './statusText.js'
import { workflowDisplayTitle } from './workflowRequest.js'

export function isWorkItemCompleted(item: WorkItem): boolean {
  if (item.node_status === 'ARCHIVED') return true
  if (item.status === 'DONE' || item.status === 'ARCHIVED' || item.status === 'MERGED') {
    return true
  }
  return item.status === 'PR_READY' && item.completion_target !== 'merged'
}

export function isTerminalWorkItem(item: WorkItem): boolean {
  return isWorkItemCompleted(item) || item.status === 'FAILED' || item.status === 'CANCELLED'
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

export function workItems(workflows: readonly WorkflowRecord[]): WorkItem[] {
  const out: WorkItem[] = []

  for (const wf of workflows) {
    const tickets = wf.tickets ?? []
    if (tickets.length === 0) {
      out.push({
        id: wf.id,
        item_type: 'workflow',
        title: workflowDisplayTitle(wf.request, `工作流 ${shortId(wf.id)}`),
        shortRef: extractIssueRefNumber(wf.external_issue) ?? `WF-${shortId(wf.id)}`,
        status: wf.status,
        repo: wf.repo || '未关联仓库',
        repo_id: wf.repo_id ?? null,
        repo_provider: wf.repo_provider ?? null,
        workflow_id: wf.id,
        completion_target: wf.completion_target ?? null,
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
        title: node.ticket_title
          ? workflowDisplayTitle(node.ticket_title, node.ticket_title)
          : node.ticket_id || node.node_key || '未命名 Ticket',
        shortRef: ticketShortRef(node, id),
        status: effectiveStatus,
        repo: wf.repo || '未关联仓库',
        repo_id: wf.repo_id ?? null,
        repo_provider: wf.repo_provider ?? null,
        workflow_id: wf.id,
        ticket_task_id: node.ticket_task_id ?? null,
        node_key: node.node_key ?? null,
        node_status: node.status ?? null,
        completion_target: node.ticket_completion_target ?? wf.completion_target ?? null,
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
  workflow: 1,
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
  if (item.item_type === 'ticket') {
    if (item.decision_status === 'WAITING_HUMAN') return true
    if (item.decision_status === 'PROCESSING' || item.decision_status === 'OPEN') return false
    return item.status === 'WAITING_HUMAN'
  }
  const wf = (item.raw ?? item) as WorkflowRecord | undefined
  return Number(wf?.waiting_human ?? 0) > 0
}

export function recordKind(item: WorkItem, _meta?: ConsoleMeta | null): WorkItemKind {
  if (item.item_type === 'ticket') {
    if (item.decision_status === 'PROCESSING') return 'stage'
    if (isWorkItemCompleted(item)) return 'done'
    const st = item.status
    if (st === 'FAILED' || st === 'CANCELLED' || st === 'PR_CHECKS_FAILED') return 'bad'
    if (
      st === 'RUNNING' ||
      st === 'CHECKING' ||
      st === 'PR_OPENED' ||
      st === 'MERGING' ||
      st === 'WAITING_GATEWAY' ||
      st === 'PR_READY'
    ) {
      return 'stage'
    }
    return 'gate'
  }

  if (isWorkItemCompleted(item)) return 'done'
  const st = item.status
  if (st === 'FAILED' || st === 'CANCELLED') return 'bad'
  if (st === 'RUNNING' || st === 'ROUTING') return 'stage'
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
  return humanStatusLabel(item.status, meta, {
    completionTarget: item.completion_target,
    decisionStatus: item.decision_status ?? null,
  })
}

export function managedFallbackLabel(status: string): string {
  return humanStatusLabel(status)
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

    if (item.workflow_id) {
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
      runs: wfRunSum,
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
