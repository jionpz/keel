import type { WorkflowNodeSummary, WorkflowRecord } from '../types.js'
import { extractIssueRefNumber, fmtListTime, shortId } from './format.js'
import { humanStatusLabel } from './statusText.js'

const STAGE_LABELS: Readonly<Record<string, string>> = {
  plan: '计划',
  execute: '开发',
  verify: '验证',
  review: '评审',
  land: '交付',
  archive: '归档',
}

const STAGE_ORDER = ['plan', 'execute', 'verify', 'review', 'land', 'archive']

export function workflowStageLabel(stage: string | null | undefined): string {
  if (!stage) return '—'
  return STAGE_LABELS[stage] ?? stage
}

export function workflowIssueRef(workflow: WorkflowRecord): string {
  return (
    extractIssueRefNumber(workflow.external_issue) ??
    extractIssueRefNumber(workflow.tickets?.[0]?.external_issue ?? null) ??
    shortId(workflow.id)
  )
}

export function workflowShortTitle(request: string | null | undefined, max = 18): string {
  const text = (request ?? '未命名工作流').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

export function workflowOptionLabel(workflow: WorkflowRecord): string {
  return [
    workflowIssueRef(workflow),
    workflowShortTitle(workflow.request),
    humanStatusLabel(workflow.status),
    fmtListTime(workflow.updated_at ?? workflow.activity_at ?? workflow.created_at),
  ].join(' · ')
}

export function completionTargetLabel(target: string | null | undefined): string {
  const raw = target ?? 'branch_ready'
  if (raw === 'branch_ready') return '分支就绪'
  if (raw === 'pr_ready') return 'PR 就绪'
  return raw.replaceAll('_', ' ')
}

export function dependencyLabels(
  deps: readonly string[] | undefined,
  nodes: readonly WorkflowNodeSummary[],
): string[] {
  if (!deps || deps.length === 0) return []
  return deps.map((dep) => {
    const node = nodes.find((item) => item.node_key === dep || item.id === dep)
    if (!node) return `上游 ${shortId(dep)}`
    return (
      extractIssueRefNumber(node.external_issue ?? null) ??
      node.ticket_title ??
      (node.ticket_id ? `Ticket ${node.ticket_id}` : `上游 ${shortId(dep)}`)
    )
  })
}

export interface EvidenceItem {
  readonly id: string
  readonly nodeId: string | null
  readonly nodeLabel: string | null
  readonly stage: string
  readonly stageLabel: string
  readonly status: string
  readonly statusLabel: string
  readonly timeIso: string | null
  readonly inputCommit: string | null
  readonly targetDigest: string | null
  readonly headline: string | null
  readonly raw: Record<string, unknown>
}

export interface EvidenceStageSummary {
  readonly nodeId: string | null
  readonly nodeLabel: string | null
  readonly stage: string
  readonly label: string
  readonly headline: string | null
  readonly valid: number
  readonly invalidated: number
  readonly total: number
  readonly latestCommit: string | null
  readonly items: readonly EvidenceItem[]
}

function evidenceStatus(status: string): string {
  if (status === 'VALID' || status === '有效') return '有效'
  if (status === 'INVALIDATED' || status === '已失效') return '已失效'
  return '状态未知'
}

function stringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key]
  return typeof value === 'string' && value.trim() ? value : null
}

function headlineOf(record: Record<string, unknown>): string | null {
  const result = record.result
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return null
  const raw = (result as Record<string, unknown>).headline
  if (typeof raw !== 'string') return null
  const text = raw.replace(/\s+/g, ' ').trim()
  if (text.length === 0) return null
  return text.length > 160 ? `${text.slice(0, 157)}…` : text
}

function nodeRefLabel(node: WorkflowNodeSummary): string {
  return (
    extractIssueRefNumber(node.external_issue ?? null) ??
    node.ticket_id ??
    (node.node_key ? shortId(node.node_key) : null) ??
    '未命名节点'
  )
}

function evidenceItem(
  record: Record<string, unknown>,
  index: number,
  nodeLabel: string | null,
): EvidenceItem {
  const stage = stringField(record, 'stage') ?? 'unknown'
  const status = stringField(record, 'status') ?? ''
  return {
    id: String(record.id ?? `${stage}-${index}`),
    nodeId: stringField(record, 'node_id'),
    nodeLabel,
    stage,
    stageLabel: workflowStageLabel(stage),
    status,
    statusLabel: evidenceStatus(status),
    timeIso:
      stringField(record, 'created_at') ??
      stringField(record, 'updated_at') ??
      stringField(record, 'observed_at'),
    inputCommit: stringField(record, 'input_commit'),
    targetDigest: stringField(record, 'target_digest'),
    headline: headlineOf(record),
    raw: record,
  }
}

function latestValidHeadline(items: readonly EvidenceItem[]): string | null {
  const valid = items
    .filter((item) => item.statusLabel === '有效' && item.headline !== null)
    .sort((a, b) => (b.timeIso ?? '').localeCompare(a.timeIso ?? ''))
  return valid[0]?.headline ?? null
}

export function summarizeEvidence(
  evidence: readonly Record<string, unknown>[],
): EvidenceStageSummary[] {
  const buckets = new Map<string, EvidenceItem[]>()
  for (const [index, record] of evidence.entries()) {
    const item = evidenceItem(record, index, null)
    const bucket = buckets.get(item.stage) ?? []
    bucket.push(item)
    buckets.set(item.stage, bucket)
  }

  const summaries: EvidenceStageSummary[] = []
  for (const [stage, items] of buckets) {
    const valid = items.filter((item) => item.statusLabel === '有效').length
    const invalidated = items.filter((item) => item.statusLabel === '已失效').length
    const latest = items
      .filter((item) => item.inputCommit)
      .sort((a, b) => (b.timeIso ?? '').localeCompare(a.timeIso ?? ''))[0]
    summaries.push({
      nodeId: null,
      nodeLabel: null,
      stage,
      label: workflowStageLabel(stage),
      headline: latestValidHeadline(items),
      valid,
      invalidated,
      total: items.length,
      latestCommit: latest?.inputCommit ?? null,
      items,
    })
  }

  const order = (stage: string) => {
    const idx = STAGE_ORDER.indexOf(stage)
    return idx === -1 ? STAGE_ORDER.length : idx
  }
  return summaries.sort((a, b) => order(a.stage) - order(b.stage))
}

/**
 * 按「节点 + 阶段」汇总证据。节点摘要在表格里必须归属到具体节点，
 * 不能把多个节点的阶段证据混成一行。
 */
export function summarizeEvidenceByNode(
  evidence: readonly Record<string, unknown>[],
  nodes: readonly WorkflowNodeSummary[],
): EvidenceStageSummary[] {
  const nodeById = new Map<string, WorkflowNodeSummary>()
  for (const node of nodes) {
    if (node.id) nodeById.set(node.id, node)
  }

  const buckets = new Map<
    string,
    { nodeId: string | null; nodeLabel: string; items: EvidenceItem[] }
  >()
  for (const [index, record] of evidence.entries()) {
    const nodeId = stringField(record, 'node_id')
    const node = nodeId ? nodeById.get(nodeId) : undefined
    const nodeLabel = node ? nodeRefLabel(node) : nodeId ? shortId(nodeId) : '未绑定节点'
    const stage = stringField(record, 'stage') ?? 'unknown'
    const key = `${nodeId ?? 'none'}:${stage}`
    const bucket = buckets.get(key) ?? { nodeId, nodeLabel, items: [] }
    bucket.items.push(evidenceItem(record, index, nodeLabel))
    buckets.set(key, bucket)
  }

  const summaries: EvidenceStageSummary[] = []
  for (const [key, bucket] of buckets) {
    const stage = key.slice(key.lastIndexOf(':') + 1)
    const items = bucket.items
    const valid = items.filter((item) => item.statusLabel === '有效').length
    const invalidated = items.filter((item) => item.statusLabel === '已失效').length
    const latest = items
      .filter((item) => item.inputCommit)
      .sort((a, b) => (b.timeIso ?? '').localeCompare(a.timeIso ?? ''))[0]
    summaries.push({
      nodeId: bucket.nodeId,
      nodeLabel: bucket.nodeLabel,
      stage,
      label: workflowStageLabel(stage),
      headline: latestValidHeadline(items),
      valid,
      invalidated,
      total: items.length,
      latestCommit: latest?.inputCommit ?? null,
      items,
    })
  }

  const nodeOrder = new Map<string, number>()
  nodes.forEach((node, index) => {
    if (node.id) nodeOrder.set(node.id, index)
  })
  const stageOrder = (stage: string) => {
    const idx = STAGE_ORDER.indexOf(stage)
    return idx === -1 ? STAGE_ORDER.length : idx
  }
  return summaries.sort((a, b) => {
    const aOrder = nodeOrder.get(a.nodeId ?? '') ?? nodes.length
    const bOrder = nodeOrder.get(b.nodeId ?? '') ?? nodes.length
    return aOrder - bOrder || stageOrder(a.stage) - stageOrder(b.stage)
  })
}

/** 节点表用：该节点最近一条 VALID 证据里的一句话摘要；没有则返回 null。 */
export function nodeStageHeadline(
  node: WorkflowNodeSummary,
  evidence: readonly Record<string, unknown>[],
): string | null {
  if (!node.id) return null
  const items = evidence
    .filter((record) => stringField(record, 'node_id') === node.id)
    .map((record, index) => evidenceItem(record, index, nodeRefLabel(node)))
  return latestValidHeadline(items)
}
