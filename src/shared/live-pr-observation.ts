import { objectRecord } from './json-record.js'

const VALID_SHA = /^[a-f0-9]{40}$/

export type LivePrChecksStatus = 'green' | 'pending' | 'failed' | 'unknown'

/**
 * 在 WAITING_HUMAN 等人工等待态下，后台轮询或人工核对观测到的远端 PR 最新状态快照。
 * 仅作只读事实呈现与「采纳当前 PR head 继续」入口绑定；不替代任何本地验收或合并证据。
 */
export interface LivePrObservationSnapshot {
  readonly pr_number: number
  readonly pr_url: string
  readonly bound_head_sha: string
  readonly observed_head_sha: string | null
  readonly head_changed: boolean
  readonly state: 'open' | 'closed'
  readonly merged: boolean
  readonly merge_sha: string | null
  readonly checks_status: LivePrChecksStatus
  readonly checks_summary: string | null
  readonly auto_adopt_blocked_reason: string | null
  readonly observed_at: string
}

function readOptionalSha(value: unknown): string | null {
  return typeof value === 'string' && VALID_SHA.test(value) ? value : null
}

function readOptionalText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function readChecksStatus(value: unknown): LivePrChecksStatus {
  if (value === 'green' || value === 'pending' || value === 'failed' || value === 'unknown') {
    return value
  }
  return 'unknown'
}

export function readLivePrObservation(handoff: unknown): LivePrObservationSnapshot | null {
  const root = objectRecord(handoff)
  const raw = objectRecord(root?.live_pr_observation)
  if (raw === null) return null
  const prNumber =
    typeof raw.pr_number === 'number' && Number.isSafeInteger(raw.pr_number) ? raw.pr_number : null
  const boundHeadSha = readOptionalSha(raw.bound_head_sha)
  const observedAt = readOptionalText(raw.observed_at)
  const state = raw.state === 'open' || raw.state === 'closed' ? raw.state : null
  if (
    prNumber === null ||
    prNumber < 1 ||
    boundHeadSha === null ||
    observedAt === null ||
    state === null
  ) {
    return null
  }
  const observedHeadSha = readOptionalSha(raw.observed_head_sha)
  const merged = raw.merged === true
  const headChanged =
    raw.head_changed === true &&
    state === 'open' &&
    !merged &&
    observedHeadSha !== null &&
    observedHeadSha !== boundHeadSha
  return {
    pr_number: prNumber,
    pr_url: typeof raw.pr_url === 'string' ? raw.pr_url : '',
    bound_head_sha: boundHeadSha,
    observed_head_sha: observedHeadSha,
    head_changed: headChanged,
    state,
    merged,
    merge_sha: readOptionalSha(raw.merge_sha),
    checks_status: readChecksStatus(raw.checks_status),
    checks_summary: readOptionalText(raw.checks_summary),
    auto_adopt_blocked_reason: readOptionalText(raw.auto_adopt_blocked_reason),
    observed_at: observedAt,
  }
}

export function describeLivePrChecksStatus(status: LivePrChecksStatus): string {
  switch (status) {
    case 'green':
      return '必需检查全绿'
    case 'pending':
      return '必需检查运行中'
    case 'failed':
      return '必需检查存在失败'
    case 'unknown':
      return '检查状态未确认'
  }
}
