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
  readonly stage: string
  readonly stageLabel: string
  readonly status: string
  readonly statusLabel: string
  readonly timeIso: string | null
  readonly inputCommit: string | null
  readonly targetDigest: string | null
  readonly raw: Record<string, unknown>
}

export interface EvidenceStageSummary {
  readonly stage: string
  readonly label: string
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

export function summarizeEvidence(
  evidence: readonly Record<string, unknown>[],
): EvidenceStageSummary[] {
  const buckets = new Map<string, EvidenceItem[]>()
  for (const [index, record] of evidence.entries()) {
    const stage = stringField(record, 'stage') ?? 'unknown'
    const status = stringField(record, 'status') ?? ''
    const item: EvidenceItem = {
      id: String(record.id ?? `${stage}-${index}`),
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
      raw: record,
    }
    const bucket = buckets.get(stage) ?? []
    bucket.push(item)
    buckets.set(stage, bucket)
  }

  const summaries: EvidenceStageSummary[] = []
  for (const [stage, items] of buckets) {
    const valid = items.filter((item) => item.statusLabel === '有效').length
    const invalidated = items.filter((item) => item.statusLabel === '已失效').length
    const latest = items
      .filter((item) => item.inputCommit)
      .sort((a, b) => (b.timeIso ?? '').localeCompare(a.timeIso ?? ''))[0]
    summaries.push({
      stage,
      label: workflowStageLabel(stage),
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
