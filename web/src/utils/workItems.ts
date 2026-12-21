import type {
  ConsoleMeta,
  OwnerDecisionCard,
  ProjectGroup,
  RepoRecord,
  WorkflowNodeSummary,
  WorkflowRecord,
  WorkItem,
  WorkItemKind,
} from '../types.js'
import { extractIssueRefNumber, shortId, shortRepo } from './format.js'
import { humanStatusLabel, isRedlineCategory } from './statusText.js'
import { workflowDisplayTitle } from './workflowRequest.js'

export function withOwnerDecisionCards(
  items: readonly WorkItem[],
  cards: readonly OwnerDecisionCard[],
  repos: readonly RepoRecord[],
): readonly WorkItem[] {
  if (cards.length === 0) return items
  const result = [...items]
  const taskIndex = new Map(items.map((item, i) => [item.ticket_task_id, i]))
  const repoById = new Map(repos.map((repo) => [repo.id, repo]))
  for (const card of cards) {
    for (const member of card.affected_tasks) {
      const index = taskIndex.get(member.task_id)
      if (index !== undefined) {
        const item = items[index]
        if (
          item &&
          recordNeedsHuman(item) &&
          item.repo_id === card.repo_id &&
          'pending_decision_id' in item.raw &&
          item.raw.pending_decision_id === member.request_id &&
          item.raw.pending_decision_revision === member.request_revision
        ) {
          result[index] = {
            ...item,
            pr_number: member.pr_number ?? item.pr_number ?? null,
            pr_url: member.pr_url ?? item.pr_url ?? null,
            owner_decision_card: card,
          }
        }
      } else {
        // 收件箱包含独立 ticket 和工作流列表当前分页之外的待决请求。
        const repo = repoById.get(card.repo_id)
        result.push({
          id: member.task_id,
          ticket_task_id: member.task_id,
          ticket_id: member.ticket_id,
          item_type: 'ticket',
          title: member.ticket_title,
          shortRef: member.ticket_id,
          status: member.task_status,
          repo: repo?.repo ?? card.repo_id,
          repo_id: card.repo_id,
          repo_provider: repo?.provider ?? null,
          decision_status: 'WAITING_HUMAN',
          decision_category: card.action_category,
          decision_question: member.question,
          pr_number: member.pr_number,
          pr_url: member.pr_url,
          updated_at: member.created_at,
          owner_decision_card: card,
          raw: {
            pending_decision_id: member.request_id,
            pending_decision_revision: member.request_revision,
          },
        })
      }
    }
  }
  return result
}

export function isWorkItemCompleted(item: WorkItem): boolean {
  if (item.node_status === 'ARCHIVED') return true
  if (item.status === 'DONE' || item.status === 'ARCHIVED' || item.status === 'MERGED') {
    return true
  }
  return item.status === 'PR_READY' && item.completion_target !== 'merged'
}

function isTaskDirectoryCompleted(item: WorkItem): boolean {
  return (
    item.node_status === 'ARCHIVED' ||
    item.status === 'DONE' ||
    item.status === 'ARCHIVED' ||
    (item.status === 'PR_READY' && item.completion_target === 'pr_ready')
  )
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

export interface ParsedSubTicketRef {
  readonly parentRef: string
  readonly index: number
  readonly displayRef: string
}

/**
 * 解析拆分子任务编号（如 `2859-1`、`#2859-2`、`JT-2859-1`）。
 * 严格排除单连字符仓库前缀编号（如 `keel-173`、`T-203`），避免把单票误判为子树。
 */
export function parseSubTicketRef(ref: string | null | undefined): ParsedSubTicketRef | null {
  if (!ref) return null
  const trimmed = ref.trim()
  const numMatch = /^#?(\d+)-(\d+)$/.exec(trimmed)
  if (numMatch?.[1] && numMatch[2]) {
    return {
      parentRef: `#${numMatch[1]}`,
      index: Number(numMatch[2]),
      displayRef: `${numMatch[1]}-${numMatch[2]}`,
    }
  }
  const prefixMatch = /^([A-Za-z]+-\d+)-(\d+)$/.exec(trimmed)
  if (prefixMatch?.[1] && prefixMatch[2]) {
    return {
      parentRef: prefixMatch[1],
      index: Number(prefixMatch[2]),
      displayRef: `${prefixMatch[1]}-${prefixMatch[2]}`,
    }
  }
  return null
}

export function workItems(workflows: readonly WorkflowRecord[]): WorkItem[] {
  const out: WorkItem[] = []
  for (const wf of workflows) {
    const wfTitle = wf.request
      ? workflowDisplayTitle(wf.request, `工作流 ${shortId(wf.id)}`)
      : `工作流 ${shortId(wf.id)}`
    const tickets = wf.tickets ?? []
    if (tickets.length === 0) {
      const wfUpdated = wf.updated_at ?? wf.created_at ?? null
      out.push({
        id: wf.id,
        item_type: 'workflow',
        title: wfTitle,
        shortRef: extractIssueRefNumber(wf.external_issue) ?? `WF-${shortId(wf.id)}`,
        status: wf.status,
        repo: wf.repo || '未关联仓库',
        repo_id: wf.repo_id ?? null,
        repo_provider: wf.repo_provider ?? null,
        workflow_id: wf.id,
        workflow_external_issue: wf.external_issue ?? null,
        workflow_title: wfTitle,
        workflow_status: wf.status,
        completion_target: wf.completion_target ?? null,
        external_issue: wf.external_issue ?? null,
        run_count: wf.run_count ?? null,
        liveness_tone: 'none',
        updated_at: wf.activity_at ?? wfUpdated,
        status_updated_at: wf.status_updated_at ?? null,
        last_status_event: wf.last_status_event ?? null,
        raw: wf,
      })
      continue
    }

    for (const node of tickets) {
      const effectiveStatus = node.ticket_status ?? node.status ?? wf.status
      const id = node.ticket_task_id ?? `${wf.id}:${node.ticket_id ?? node.node_key ?? 'node'}`
      const wfExtIssue = wf.external_issue ?? node.workflow_external_issue ?? null
      const nodeWfTitle = wf.request
        ? wfTitle
        : node.workflow_request
          ? workflowDisplayTitle(node.workflow_request, `工作流 ${shortId(wf.id)}`)
          : null
      const updatedAt =
        laterTimestamp(node.activity_at ?? node.updated_at, wf.updated_at) ?? wf.created_at ?? null
      const needsHuman =
        node.decision_status === 'WAITING_HUMAN' ||
        (node.decision_status !== 'PROCESSING' &&
          node.decision_status !== 'OPEN' &&
          effectiveStatus === 'WAITING_HUMAN')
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
        workflow_external_issue: wfExtIssue,
        workflow_title: nodeWfTitle,
        workflow_status: wf.status ?? node.workflow_status ?? null,
        ticket_task_id: node.ticket_task_id ?? null,
        node_key: node.node_key ?? null,
        node_status: node.status ?? null,
        ...(node.depends_on ? { depends_on: node.depends_on } : {}),
        completion_target: node.ticket_completion_target ?? wf.completion_target ?? null,
        ticket_id: node.ticket_id ?? null,
        external_issue: node.external_issue ?? null,
        current_stage: node.current_stage ?? node.latest_stage ?? null,
        decision_status: node.decision_status ?? null,
        decision_question: node.decision_question ?? null,
        decision_category: node.decision_category ?? null,
        is_redline: needsHuman && isRedlineCategory(node.decision_category),
        pr_number: node.pr_number ?? null,
        pr_url: node.pr_url ?? null,
        check_status: node.check_status ?? null,
        outbox_status: node.outbox_status ?? null,
        outbox_action: node.outbox_action ?? null,
        liveness_tone: 'none', // 老接口无控制面结论，保持未知。
        ticket_error: node.ticket_error ?? node.last_error ?? null,
        run_count: node.run_count ?? null,
        updated_at: updatedAt,
        status_updated_at: node.status_updated_at ?? null,
        reported_tokens: node.reported_tokens ?? null,
        token_usage_partial: node.token_usage_partial === true,
        last_status_event: node.last_status_event ?? null,
        last_progress_at: node.last_progress_at ?? null,
        raw: node,
      })
    }
  }

  out.sort((a, b) => {
    const aMs = a.status_updated_at ? Date.parse(a.status_updated_at) : 0
    const bMs = b.status_updated_at ? Date.parse(b.status_updated_at) : 0
    return (
      (Number.isFinite(bMs) ? bMs : 0) - (Number.isFinite(aMs) ? aMs : 0) ||
      (a.workflow_id ?? a.id).localeCompare(b.workflow_id ?? b.id) ||
      a.id.localeCompare(b.id)
    )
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
  readonly subTickets: readonly WorkItem[]
  readonly historyItems: readonly WorkItem[]
  readonly isTree: boolean
  readonly completedSubCount: number
  readonly totalSubCount: number
  readonly parentItem: WorkItem | null
  readonly updatedAt: string | null
  readonly statusUpdatedAt: string | null
  readonly lastChangedItem: WorkItem | null
  readonly lastRootEvent: string | null
}

function sortSubTicketsStructurally(tickets: readonly WorkItem[]): WorkItem[] {
  if (tickets.length <= 1) return [...tickets]

  const byNodeKey = new Map<string, WorkItem>()
  for (const t of tickets) {
    if (t.node_key) byNodeKey.set(t.node_key, t)
  }
  const depthMemo = new Map<string, number>()
  const visiting = new Set<string>()
  const depthOf = (item: WorkItem): number => {
    const key = item.node_key
    if (!key) return 0
    const cached = depthMemo.get(key)
    if (cached !== undefined) return cached
    if (visiting.has(key)) return 0
    visiting.add(key)
    let maxParentDepth = -1
    for (const dep of item.depends_on ?? []) {
      const parent = byNodeKey.get(dep)
      if (parent) {
        maxParentDepth = Math.max(maxParentDepth, depthOf(parent))
      }
    }
    visiting.delete(key)
    const depth = maxParentDepth + 1
    depthMemo.set(key, depth)
    return depth
  }

  return [...tickets].sort((a, b) => {
    const pa = parseSubTicketRef(a.ticket_id ?? a.shortRef)
    const pb = parseSubTicketRef(b.ticket_id ?? b.shortRef)
    if (pa && pb && pa.parentRef === pb.parentRef && pa.index !== pb.index) {
      return pa.index - pb.index
    }
    const da = depthOf(a)
    const db = depthOf(b)
    if (da !== db) return da - db
    const refA = a.ticket_id ?? a.node_key ?? a.shortRef
    const refB = b.ticket_id ?? b.node_key ?? b.shortRef
    const cmp = refA.localeCompare(refB, undefined, { numeric: true, sensitivity: 'base' })
    if (cmp !== 0) return cmp
    return a.id.localeCompare(b.id)
  })
}

function deriveParentStatus(
  wf: WorkflowRecord | undefined,
  subTickets: readonly WorkItem[],
  primary: WorkItem,
): string {
  if (subTickets.some(recordNeedsHuman)) return 'WAITING_HUMAN'
  if (subTickets.length > 0 && subTickets.every(isWorkItemCompleted)) return 'DONE'
  if (subTickets.some((it) => it.status === 'FAILED' || it.status === 'PR_CHECKS_FAILED')) {
    return 'FAILED'
  }
  if (subTickets.some((it) => recordKind(it) === 'stage')) return 'RUNNING'
  return wf?.status ?? primary.workflow_status ?? primary.status
}

/**
 * 展示层按 issue 归组：不合并事实，只把同一 repo + 父 issue（或同一多票工作流）的工作项放在一起。
 * 拆分子任务（如 2859-1 / -2 / -3）收拢为父子结构树，单票+历史工作流保持平铺组语义。
 */
export function groupWorkItems(
  items: readonly WorkItem[],
  workflows: readonly WorkflowRecord[] = [],
): WorkItemGroup[] {
  const workflowById = new Map<string, WorkflowRecord>()
  for (const wf of workflows) {
    workflowById.set(wf.id, wf)
  }

  const subParentCounts = new Map<string, number>()
  const explicitIssueKeys = new Set<string>()
  const workflowTicketCounts = new Map<string, number>()
  for (const item of items) {
    const ext =
      extractIssueRefNumber(item.workflow_external_issue) ??
      extractIssueRefNumber(item.external_issue)
    if (ext) explicitIssueKeys.add(`${item.repo}|${ext}`)
    const parsedSub = parseSubTicketRef(item.ticket_id ?? item.shortRef)
    if (parsedSub) {
      const k = `${item.repo}|${parsedSub.parentRef}`
      subParentCounts.set(k, (subParentCounts.get(k) ?? 0) + 1)
    }
    if (item.item_type === 'ticket' && item.workflow_id) {
      const k = `${item.repo}|wf:${item.workflow_id}`
      workflowTicketCounts.set(k, (workflowTicketCounts.get(k) ?? 0) + 1)
    }
  }

  const groupMeta = new Map<string, { shortRef: string; items: WorkItem[] }>()

  const resolveGroupRef = (item: WorkItem): { key: string; shortRef: string } => {
    const wfIssue = extractIssueRefNumber(item.workflow_external_issue)
    if (wfIssue) {
      return { key: `${item.repo}|${wfIssue}`, shortRef: wfIssue }
    }
    const itemIssue = extractIssueRefNumber(item.external_issue)
    if (itemIssue) {
      return { key: `${item.repo}|${itemIssue}`, shortRef: itemIssue }
    }
    const parsedSub = parseSubTicketRef(item.ticket_id ?? item.shortRef)
    if (parsedSub) {
      const parentKey = `${item.repo}|${parsedSub.parentRef}`
      if ((subParentCounts.get(parentKey) ?? 0) > 1 || explicitIssueKeys.has(parentKey)) {
        return { key: parentKey, shortRef: parsedSub.parentRef }
      }
    }
    if (item.item_type === 'ticket' && item.workflow_id) {
      const wfKey = `${item.repo}|wf:${item.workflow_id}`
      if ((workflowTicketCounts.get(wfKey) ?? 0) > 1) {
        return { key: wfKey, shortRef: `WF-${shortId(item.workflow_id)}` }
      }
    }
    return { key: `${item.repo}|${item.shortRef}`, shortRef: item.shortRef }
  }

  for (const item of items) {
    const resolved = resolveGroupRef(item)
    const bucket = groupMeta.get(resolved.key)
    if (bucket) bucket.items.push(item)
    else groupMeta.set(resolved.key, { shortRef: resolved.shortRef, items: [item] })
  }

  const groups: WorkItemGroup[] = []
  for (const [key, { shortRef, items: bucket }] of groupMeta) {
    const children = [...bucket].sort((a, b) => {
      const rank = WORK_ITEM_TYPE_RANK[a.item_type] - WORK_ITEM_TYPE_RANK[b.item_type]
      if (rank !== 0) return rank
      const aMs = a.status_updated_at ? Date.parse(a.status_updated_at) : 0
      const bMs = b.status_updated_at ? Date.parse(b.status_updated_at) : 0
      return (
        (Number.isFinite(bMs) ? bMs : 0) - (Number.isFinite(aMs) ? aMs : 0) ||
        a.id.localeCompare(b.id)
      )
    })
    const primary = children[0]
    if (!primary) continue

    const rawTickets = children.filter((item) => item.item_type === 'ticket')
    const rawWorkflows = children.filter((item) => item.item_type !== 'ticket')

    const wfIdsInTickets = [
      ...new Set(rawTickets.map((t) => t.workflow_id).filter(Boolean)),
    ] as string[]
    let activeTickets = rawTickets
    let supersededTickets: WorkItem[] = []
    if (wfIdsInTickets.length > 1) {
      const latestByWf = new Map<string, string | null>()
      for (const t of rawTickets) {
        if (!t.workflow_id) continue
        latestByWf.set(
          t.workflow_id,
          laterTimestamp(latestByWf.get(t.workflow_id), t.status_updated_at),
        )
      }
      const sortedWfIds = [...wfIdsInTickets].sort((a, b) => {
        const aMs = latestByWf.get(a) ? Date.parse(latestByWf.get(a) ?? '') : 0
        const bMs = latestByWf.get(b) ? Date.parse(latestByWf.get(b) ?? '') : 0
        return (
          (Number.isFinite(bMs) ? bMs : 0) - (Number.isFinite(aMs) ? aMs : 0) || a.localeCompare(b)
        )
      })
      const newestWfId = sortedWfIds[0]
      const keepWfIds = new Set<string>()
      if (newestWfId) keepWfIds.add(newestWfId)
      for (const wfId of sortedWfIds) {
        const wfSt = workflowById.get(wfId)?.status
        if (wfSt !== 'CANCELLED' && wfSt !== 'FAILED') {
          keepWfIds.add(wfId)
        }
      }
      activeTickets = rawTickets.filter((t) => !t.workflow_id || keepWfIds.has(t.workflow_id))
      supersededTickets = rawTickets.filter((t) => t.workflow_id && !keepWfIds.has(t.workflow_id))
    }

    const subTickets = sortSubTicketsStructurally(activeTickets)
    const historyItems = [...supersededTickets, ...rawWorkflows]

    const ticketWfIds = new Set(subTickets.map((t) => t.workflow_id).filter(Boolean))
    const sharedWfId =
      ticketWfIds.size === 1
        ? ([...ticketWfIds][0] ?? null)
        : (subTickets.find((t) => t.workflow_id)?.workflow_id ?? null)

    const hasExplicitSubTickets =
      subTickets.length >= 2 &&
      (ticketWfIds.size >= 1 ||
        subTickets.some((t) => parseSubTicketRef(t.ticket_id ?? t.shortRef) !== null))
    const isSingleSplitSub =
      subTickets.length === 1 &&
      parseSubTicketRef(subTickets[0]?.ticket_id ?? subTickets[0]?.shortRef) !== null &&
      Boolean(subTickets[0]?.workflow_external_issue || subTickets[0]?.workflow_id)
    const isTree = hasExplicitSubTickets || isSingleSplitSub

    let updatedAt: string | null = null
    let statusUpdatedAt: string | null = null
    let lastChangedItem: WorkItem | null = null
    let parentEvent: string | null = null
    for (const child of children) {
      updatedAt = laterTimestamp(updatedAt, child.updated_at)
      const next = laterTimestamp(statusUpdatedAt, child.status_updated_at)
      if (next !== statusUpdatedAt) {
        statusUpdatedAt = next
        lastChangedItem = child
        parentEvent = null
      }
      const workflow = child.workflow_id ? workflowById.get(child.workflow_id) : undefined
      const parentTime = laterTimestamp(statusUpdatedAt, workflow?.own_status_updated_at)
      if (parentTime !== statusUpdatedAt) {
        statusUpdatedAt = parentTime
        lastChangedItem = null
        parentEvent = workflow?.last_status_event ?? null
      }
    }

    const matchedWf = sharedWfId ? workflowById.get(sharedWfId) : undefined
    const parentTitle =
      (isTree
        ? ((matchedWf?.request
            ? workflowDisplayTitle(matchedWf.request, primary.title)
            : primary.workflow_title) ?? primary.title)
        : primary.title) || primary.title

    const parentItem: WorkItem | null =
      isTree && sharedWfId
        ? {
            id: sharedWfId,
            item_type: 'workflow',
            title: parentTitle,
            shortRef,
            status: deriveParentStatus(matchedWf, subTickets, primary),
            repo: primary.repo,
            repo_id: primary.repo_id ?? null,
            repo_provider: primary.repo_provider ?? null,
            workflow_id: sharedWfId,
            workflow_external_issue:
              primary.workflow_external_issue ?? matchedWf?.external_issue ?? null,
            workflow_title: parentTitle,
            workflow_status: matchedWf?.status ?? primary.workflow_status ?? primary.status,
            completion_target: matchedWf?.completion_target ?? primary.completion_target ?? null,
            external_issue: matchedWf?.external_issue ?? primary.workflow_external_issue ?? null,
            run_count: matchedWf?.run_count ?? null,
            is_redline: subTickets.some(recordIsRedline),
            updated_at: updatedAt,
            status_updated_at: statusUpdatedAt,
            last_status_event: parentEvent,
            raw: matchedWf ?? (primary.raw as WorkflowNodeSummary),
          }
        : null

    const completedSubCount = subTickets.filter(isTaskDirectoryCompleted).length

    groups.push({
      key,
      repo: primary.repo,
      shortRef,
      title: parentTitle,
      primary,
      children,
      subTickets,
      historyItems,
      isTree,
      completedSubCount,
      totalSubCount: subTickets.length,
      parentItem,
      updatedAt,
      statusUpdatedAt,
      lastChangedItem,
      lastRootEvent: parentEvent,
    })
  }

  groups.sort((a, b) => {
    const aMs = a.statusUpdatedAt ? Date.parse(a.statusUpdatedAt) : 0
    const bMs = b.statusUpdatedAt ? Date.parse(b.statusUpdatedAt) : 0
    return (
      (Number.isFinite(bMs) ? bMs : 0) - (Number.isFinite(aMs) ? aMs : 0) ||
      (a.primary.workflow_id ?? a.primary.id).localeCompare(
        b.primary.workflow_id ?? b.primary.id,
      ) ||
      a.key.localeCompare(b.key)
    )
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

export function recordIsRedline(item: WorkItem): boolean {
  if (item.is_redline) return true
  return recordNeedsHuman(item) && isRedlineCategory(item.decision_category)
}

export function recordHasUncertainGateway(item: WorkItem): boolean {
  return item.outbox_status === 'UNCERTAIN'
}

export function recordHasActivePr(item: WorkItem): boolean {
  return (
    !isTaskDirectoryCompleted(item) &&
    (item.status === 'PR_OPENED' ||
      item.status === 'CHECKING' ||
      item.status === 'PR_READY' ||
      item.status === 'PR_CHECKS_FAILED' ||
      item.status === 'MERGING')
  )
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

export function formatReportedTokens(
  count: string | number | null | undefined,
  partial?: boolean,
): string {
  if (count === null || count === undefined || count === '') return '用量暂未上报'
  const tokens = Number(count)
  if (!Number.isFinite(tokens) || tokens < 0) return '用量暂未上报'
  const amount = tokens > 0 && tokens < 10_000 ? '<0.01' : (tokens / 1_000_000).toFixed(2)
  return `${amount} M tokens${partial ? '（已上报，总量未齐）' : ''}`
}

export function sumGroupReportedTokens(items: readonly WorkItem[]): string {
  const seen = new Set<string>()
  let total: number | null = null
  let partial = false
  for (const item of items) {
    const id = item.ticket_task_id ?? item.id
    if (seen.has(id)) continue
    seen.add(id)
    const value = item.reported_tokens
    if (
      value === null ||
      value === undefined ||
      value === '' ||
      !Number.isFinite(Number(value)) ||
      Number(value) < 0
    ) {
      partial = true
      continue
    }
    total = (total ?? 0) + Number(value)
    partial ||= item.token_usage_partial === true
  }
  return formatReportedTokens(total, partial)
}

export function taskDirectoryStatus(item: WorkItem, meta?: ConsoleMeta | null): string {
  if (item.status === 'MERGED') {
    return isTaskDirectoryCompleted(item) ? '已完成（PR 已合并）' : 'PR 已合并，待收尾'
  }
  return statusDisplayLabel(item, meta)
}

export function statusDisplayLabel(item: WorkItem, meta?: ConsoleMeta | null): string {
  return humanStatusLabel(item.status, meta, {
    completionTarget: item.completion_target,
    decisionStatus: item.decision_status ?? null,
  })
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
