import type { TicketStageRecord } from '../types.js'
import { fmtDurationMs, shortSha } from './format.js'
import { humanizeStatusPrefix } from './statusText.js'

export type StageReceiptTone = 'success' | 'warning' | 'danger' | 'neutral'

export interface StageReceiptFact {
  readonly label: string
  readonly value: string
  readonly mono?: boolean
}

export interface StageReceipt {
  readonly stage: string
  readonly stageLabel: string
  readonly attempt: number
  readonly status: TicketStageRecord['status']
  readonly title: string
  readonly claim: string | null
  readonly facts: readonly StageReceiptFact[]
  readonly next: string | null
  readonly tone: StageReceiptTone
}

const STAGE_LABELS: Readonly<Record<string, string>> = {
  plan: '计划',
  execute: '开发',
  verify: '验证',
  review: '评审',
  land: '交付',
  archive: '归档',
}

const STATUS_LABELS: Readonly<Record<TicketStageRecord['status'], string>> = {
  RUNNING: '执行中',
  SUCCEEDED: '已完成',
  REUSED: '已复用',
  REWORK: '需返工',
  FAILED: '未通过',
  MUST_STOP: '已停下',
}

const NEXT_BY_STAGE: Readonly<Record<string, string>> = {
  execute: '进入验证',
  verify: '进入评审',
  review: '进入交付',
  land: '等待最终归档',
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function textOf(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/** 旧数据可能仍有 headline；只读回退，不回填、不改写历史。 */
export function claimFromResult(result: Record<string, unknown> | null | undefined): string | null {
  const record = recordOf(result)
  if (!record) return null
  const raw = textOf(record.claim) ?? textOf(record.headline)
  if (raw === null) return null
  const text = raw.replace(/\s+/g, ' ')
  return text.length > 160 ? `${text.slice(0, 157)}…` : text
}

export function openFindingsCount(result: Record<string, unknown> | null | undefined): number {
  const review = recordOf(recordOf(result)?.review)
  const findings = review?.findings
  if (!Array.isArray(findings)) return 0
  return findings.filter((finding) => recordOf(finding)?.disposition === 'open').length
}

function checkFacts(
  result: Record<string, unknown> | null,
  evidence: Record<string, unknown> | null,
): StageReceiptFact[] {
  const pv = recordOf(evidence?.project_verification)
  const remoteChecks = Array.isArray(pv?.remote) ? pv.remote : []
  const rawChecks = Array.isArray(result?.checks) ? result.checks : []
  const checks = rawChecks
    .map((check) => recordOf(check))
    .filter((check): check is Record<string, unknown> => check !== null)
  if (checks.length === 0) {
    if (pv?.status === 'executed' && remoteChecks.length > 0) {
      return [{ label: '检查', value: `0 条本地 · 待远端核验（${remoteChecks.length} 条）` }]
    }
    return []
  }
  const passed = checks.filter((check) => check.passed === true && check.exit_code === 0).length
  const failed = checks.length - passed
  return [
    {
      label: '检查',
      value:
        failed > 0
          ? `${passed}/${checks.length} 通过 · ${failed} 失败`
          : `${passed}/${checks.length} 通过`,
    },
  ]
}

function reviewFacts(result: Record<string, unknown> | null): StageReceiptFact[] {
  const review = recordOf(result?.review)
  if (!review) return []
  const open = openFindingsCount(result)
  const facts: StageReceiptFact[] = [
    { label: '评审', value: open === 0 ? '无未决问题' : `${open} 条待处理意见` },
  ]
  const commit = textOf(review.reviewed_commit)
  if (commit) facts.push({ label: '评审提交', value: shortSha(commit), mono: true })
  return facts
}

function landFacts(result: Record<string, unknown> | null): StageReceiptFact[] {
  const land = recordOf(result?.land)
  if (!land) return []
  const facts: StageReceiptFact[] = []
  const branch = textOf(land.branch)
  if (branch) facts.push({ label: '分支', value: branch, mono: true })
  const commit = textOf(land.commit)
  if (commit) facts.push({ label: '提交', value: shortSha(commit), mono: true })
  return facts
}

function executeFacts(
  result: Record<string, unknown> | null,
  record: TicketStageRecord,
): StageReceiptFact[] {
  const facts: StageReceiptFact[] = []
  const commit = textOf(result?.commit) ?? record.output_commit
  if (commit) facts.push({ label: '提交', value: shortSha(commit), mono: true })
  if (recordOf(record.evidence)?.adopted_commit !== undefined) {
    facts.push({ label: '来源', value: '采纳已有提交' })
  }
  return facts
}

function durationFact(record: TicketStageRecord): StageReceiptFact[] {
  if (!record.started_at || !record.ended_at) return []
  const started = Date.parse(record.started_at)
  const ended = Date.parse(record.ended_at)
  if (!Number.isFinite(started) || !Number.isFinite(ended) || ended <= started) return []
  return [{ label: '耗时', value: fmtDurationMs(ended - started) }]
}

function errorFact(record: TicketStageRecord): StageReceiptFact[] {
  if (record.status !== 'FAILED' && record.status !== 'MUST_STOP') return []
  const rawError =
    record.error ?? (typeof record.result?.reason === 'string' ? record.result.reason : null)
  if (!rawError) return []
  const human = humanizeStatusPrefix(rawError)
  return [
    {
      label: '错误',
      value: human.length > 80 ? `${human.slice(0, 77)}…` : human,
    },
  ]
}

/** 读取阶段证据中由控制面记录的恢复动作（例如 reverify / retry_stage / rework）。 */
export function stageRecoveryAction(record: TicketStageRecord | null | undefined): string | null {
  return textOf(recordOf(recordOf(recordOf(record?.evidence)?.recovery)?.selection)?.action)
}

function nextFor(
  stage: string,
  status: TicketStageRecord['status'],
  recoveryAction: string | null,
): string | null {
  if (status === 'RUNNING') return null
  if (status === 'REWORK') return '回到开发'
  if (status === 'FAILED') {
    if (recoveryAction === 'reverify') return '等待系统自动重验'
    if (recoveryAction === 'retry_stage') return '等待系统自动重试'
    if (recoveryAction === 'rework') return '回到开发'
    return '等待人工处理'
  }
  if (status === 'MUST_STOP') return '等待人工处理'
  return NEXT_BY_STAGE[stage] ?? null
}

function toneFor(status: TicketStageRecord['status']): StageReceiptTone {
  if (status === 'FAILED' || status === 'MUST_STOP') return 'danger'
  if (status === 'REWORK') return 'warning'
  if (status === 'RUNNING') return 'neutral'
  return 'success'
}

export function receiptFromStage(record: TicketStageRecord): StageReceipt {
  const stageLabel = STAGE_LABELS[record.stage] ?? record.stage
  const statusLabel = STATUS_LABELS[record.status] ?? record.status
  const result = recordOf(record.result)
  const evidence = recordOf(record.evidence)
  let facts: StageReceiptFact[] = []
  if (record.status !== 'RUNNING') {
    if (record.stage === 'execute') facts = executeFacts(result, record)
    if (record.stage === 'verify') facts = checkFacts(result, evidence)
    if (record.stage === 'review') facts = reviewFacts(result)
    if (record.stage === 'land') facts = landFacts(result)
    const errFacts = errorFact(record)
    const core = [...facts, ...durationFact(record)]
    facts =
      errFacts.length > 0
        ? [...core.slice(0, Math.max(0, 4 - errFacts.length)), ...errFacts]
        : core.slice(0, 4)
  }
  return {
    stage: record.stage,
    stageLabel,
    attempt: record.attempt,
    status: record.status,
    title: `${stageLabel} · ${statusLabel}（第 ${record.attempt} 次尝试）`,
    claim: record.status === 'RUNNING' ? null : claimFromResult(result),
    facts,
    next: nextFor(record.stage, record.status, stageRecoveryAction(record)),
    tone: toneFor(record.status),
  }
}

/**
 * 工作流证据行也能消费同一份收据。证据的 VALID/INVALIDATED 只说明证据是否仍有效，
 * 阶段结果里的 status 才是阶段结论；缺失时按证据有效性保守回退。
 */
export function receiptFromEvidence(record: Record<string, unknown>): StageReceipt {
  const result = recordOf(record.result)
  const stage = textOf(record.stage) ?? 'execute'
  const resultStatus = textOf(result?.status)
  const evidenceValid = record.status === 'VALID' || record.status === '有效'
  const status: TicketStageRecord['status'] =
    resultStatus === 'rework'
      ? 'REWORK'
      : resultStatus === 'blocked' || resultStatus === 'must_stop'
        ? 'MUST_STOP'
        : resultStatus === 'completed'
          ? 'SUCCEEDED'
          : evidenceValid
            ? 'SUCCEEDED'
            : 'FAILED'
  const rawAttempt = record.attempt
  const attempt =
    typeof rawAttempt === 'number' && Number.isFinite(rawAttempt)
      ? rawAttempt
      : typeof rawAttempt === 'string' && Number.isFinite(Number(rawAttempt))
        ? Number(rawAttempt)
        : 1
  const at = textOf(record.created_at) ?? textOf(record.observed_at) ?? textOf(record.updated_at)
  return receiptFromStage({
    id: String(record.id ?? `${stage}-${attempt}`),
    task_id: String(record.task_id ?? ''),
    stage: stage as TicketStageRecord['stage'],
    attempt,
    status,
    baseline_commit: textOf(record.baseline_commit) ?? '',
    input_commit: textOf(record.input_commit) ?? '',
    output_commit: textOf(record.output_commit) ?? textOf(record.input_commit),
    result,
    evidence: recordOf(record.evidence),
    usage: recordOf(record.usage),
    error: textOf(record.error) ?? textOf(result?.reason),
    started_at: at ?? '',
    ended_at: at ?? null,
  })
}
