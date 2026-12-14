/**
 * #565：GitHub 来源独立对账、持久接入台账、扫描覆盖证明与漏接有界补接。
 *
 * 解决 `repo_issue_intake_status` 仅记录当前未接单临时队列并在接单/删标/关单时 DELETE 导致的审计盲区：
 * 1. 基于 `listIssuesForReconciliation` + 按需 `listIssueLifecycleEvents` 重建每张来源原单的
 *    `first_eligible_at`、`original_due_deadline_at`、授权快照与合规排除依据；
 * 2. 将每张来源原单持久化至 `managed_source_issue_ledger`，将每次扫描覆盖边界持久化至只增表
 *    `managed_source_scan_record`；
 * 3. 在仍处于 `open` + 带目标标签 + 无前置阻塞 + 当前授权有效的前提下，通过正常 `runIssue`
 *    与 `managed_issue_claim` 有界补接历史漏接项，并保留其原始 `first_eligible_at` 与漏接事实；
 * 4. 评测与报告查询严格保持只读，仅查询数据库与可选 `--source-issues` 做交叉核对。
 */

import { asRole } from '../fact/db.js'
import {
  type IssueLifecycleEvent,
  type IssueLifecycleEventList,
  issueUrlFor,
  type ListedIssue,
  type ReconciliationIssueList,
} from '../fact/github-provider.js'
import { parseRemoteUrl } from '../fact/github-remote.js'
import { normalizeRemoteUrl } from '../fact/remote-url.js'
import type { DriveRequest, RepoRow } from '../ingress/poller.js'
import { sha256CanonicalJson } from '../shared/canonical-json.js'
import { redactSecretsInText } from '../shared/redact.js'
import { readRuntimeIdentity } from '../shared/runtime-version.js'

const DEFAULT_DELIVERY_SLO_MS = 24 * 60 * 60 * 1000
const RECONS_MAX_CONTINUATION_WINDOWS = 10
const RECONS_WINDOW_PAGES = 10
const DEFAULT_MAX_BACKFILL_PER_ROUND = 10

export type SourceIssueDisposition =
  | 'ingested'
  | 'backfilled'
  | 'queued_capacity'
  | 'blocked_dependency'
  | 'filtered_out'
  | 'closed_before_eligible'
  | 'revoked_or_unauthorized'
  | 'missed_unrecovered'
  | 'history_unknown'

export interface SourceIssueLedgerRow {
  readonly repo_id: string
  readonly issue_number: number
  readonly canonical_key: string
  readonly transferred_from: string | null
  readonly issue_title: string
  readonly remote_state: 'open' | 'closed'
  readonly has_target_label: boolean
  readonly open_blockers: number | null
  readonly opened_at: string | null
  readonly closed_at: string | null
  readonly first_seen_at: string
  readonly first_eligible_at: string | null
  readonly original_due_deadline_at: string | null
  readonly original_completion_target: 'branch_ready' | 'pr_ready' | 'merged' | null
  readonly authorized_at_first_eligible: boolean | null
  readonly frozen_cohort: Record<string, unknown> | null
  readonly runtime_version: string | null
  readonly runtime_digest: string | null
  readonly disposition: SourceIssueDisposition
  readonly disposition_reason: string
  readonly was_missed: boolean
  readonly missed_detected_at: string | null
  readonly backfilled_at: string | null
  readonly disposed_workflow_id: string | null
  readonly history_reconstructible: boolean
  readonly evidence: Record<string, unknown>
  readonly updated_at: string
}

export interface SourceScanRecordRow {
  readonly seq: number
  readonly repo_id: string
  readonly scan_kind: 'poller_open' | 'window_reconcile' | 'controlled_import'
  readonly window_since: string | null
  readonly window_until: string | null
  readonly started_at: string
  readonly completed_at: string
  readonly pages_scanned: number
  readonly issues_observed: number
  readonly truncated: boolean
  readonly coverage_complete: boolean
  readonly affected_scope: Record<string, unknown>
  readonly error_kind: string | null
  readonly error_detail: string | null
  readonly runtime_version: string
  readonly runtime_digest: string | null
  readonly manifest_digest: string
}

export interface EligibilityTimelineReconstruction {
  readonly openedAt: string | null
  readonly closedAt: string | null
  readonly firstEligibleAt: string | null
  readonly everEligible: boolean
  readonly eligibleIntervals: readonly { readonly start: string; readonly end: string | null }[]
  readonly excludedBeforeEligibleReason: string | null
  readonly closedBeforeEligible: boolean
  readonly historyReconstructible: boolean
  readonly unknownReason: string | null
  readonly transferredFrom: string | null
}

function toIsoNullable(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return null
    const ms = Date.parse(trimmed)
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null
  }
  return null
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** 生成与 `canonicalOriginalIssueIdentity` 一致的规范来源键。 */
export function buildSourceIssueCanonicalKey(
  remoteUrl: string,
  repoId: string,
  issueNumber: number,
): string {
  const parsed = parseRemoteUrl(remoteUrl)
  if (parsed.ok) {
    const host = (parsed.value.authority ?? parsed.value.host).toLowerCase()
    const slug = `${parsed.value.owner}/${parsed.value.repo}`.toLowerCase()
    return `${host}/${slug}#${issueNumber}`
  }
  const normalized = normalizeRemoteUrl(remoteUrl)
  return `local/${normalized !== '' ? normalized : repoId}#${issueNumber}`
}

function isPositiveTs(value: string | null | undefined): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function minIso(a: unknown, b: unknown): string | null {
  const isoA = toIsoNullable(a)
  const isoB = toIsoNullable(b)
  if (isoA === null) return isoB
  if (isoB === null) return isoA
  const ams = Date.parse(isoA)
  const bms = Date.parse(isoB)
  if (!Number.isFinite(ams)) return isoB
  if (!Number.isFinite(bms)) return isoA
  return ams <= bms ? isoA : isoB
}

function normalizeSourceLedgerRow(row: SourceIssueLedgerRow): SourceIssueLedgerRow {
  return {
    ...row,
    issue_number: Number(row.issue_number),
    open_blockers:
      row.open_blockers === null || row.open_blockers === undefined
        ? null
        : Number(row.open_blockers),
    opened_at: toIsoNullable(row.opened_at),
    closed_at: toIsoNullable(row.closed_at),
    first_seen_at: toIsoNullable(row.first_seen_at) ?? new Date(0).toISOString(),
    first_eligible_at: toIsoNullable(row.first_eligible_at),
    original_due_deadline_at: toIsoNullable(row.original_due_deadline_at),
    missed_detected_at: toIsoNullable(row.missed_detected_at),
    backfilled_at: toIsoNullable(row.backfilled_at),
    updated_at: toIsoNullable(row.updated_at) ?? new Date(0).toISOString(),
    evidence: asObject(row.evidence) ?? {},
  }
}

function parseIssueNumberFromUrl(rawUrl: string): string | null {
  const m = /^https?:\/\/([^/]+)\/([^/]+\/[^/]+)\/issues\/([1-9][0-9]*)/i.exec(rawUrl.trim())
  if (m === null) return null
  return `${(m[2] ?? '').toLowerCase()}#${m[3] ?? ''}`
}

/**
 * 纯函数：按 Issue 创建/关闭/重开/标签变更/阻塞解除事件与既有观察记录，
 * 还原「首次同时满足 open + 带目标标签 + 无阻塞」的精确时刻与排除依据。
 */
export function reconstructSourceIssueEligibility(input: {
  readonly issue: ListedIssue
  readonly targetLabel: string
  readonly dependencyCheck: 'on' | 'off'
  readonly now: string
  readonly existingLedger: SourceIssueLedgerRow | null
  readonly lifecycleEvents?:
    | { readonly ok: true; readonly value: IssueLifecycleEventList }
    | { readonly ok: false; readonly errorDetail: string }
    | undefined
}): EligibilityTimelineReconstruction {
  const label = input.targetLabel.trim()
  const currentlyHasLabel = label !== '' && input.issue.labels.includes(label)
  const existing =
    input.existingLedger === null ? null : normalizeSourceLedgerRow(input.existingLedger)

  const openedAt =
    minIso(input.issue.createdAt, existing?.opened_at ?? null) ?? existing?.first_seen_at ?? null
  const closedAt =
    toIsoNullable(input.issue.closedAt) ??
    (input.issue.state === 'closed' ? (existing?.closed_at ?? null) : null)

  if (input.lifecycleEvents !== undefined && !input.lifecycleEvents.ok) {
    return {
      openedAt,
      closedAt,
      firstEligibleAt: existing?.first_eligible_at ?? null,
      everEligible:
        existing?.first_eligible_at !== null && existing?.first_eligible_at !== undefined,
      eligibleIntervals: [],
      excludedBeforeEligibleReason: null,
      closedBeforeEligible: false,
      historyReconstructible: false,
      unknownReason: `读取 Issue 生命周期事件失败：${redactSecretsInText(input.lifecycleEvents.errorDetail)}`,
      transferredFrom: existing?.transferred_from ?? null,
    }
  }
  if (input.lifecycleEvents?.ok === true && input.lifecycleEvents.value.truncated) {
    return {
      openedAt,
      closedAt,
      firstEligibleAt: existing?.first_eligible_at ?? null,
      everEligible:
        existing?.first_eligible_at !== null && existing?.first_eligible_at !== undefined,
      eligibleIntervals: [],
      excludedBeforeEligibleReason: null,
      closedBeforeEligible: false,
      historyReconstructible: false,
      unknownReason: 'Issue 生命周期事件分页截断（truncated），历史资格边界不可确认',
      transferredFrom: existing?.transferred_from ?? null,
    }
  }
  if (!isPositiveTs(openedAt)) {
    return {
      openedAt: null,
      closedAt,
      firstEligibleAt: existing?.first_eligible_at ?? null,
      everEligible:
        existing?.first_eligible_at !== null && existing?.first_eligible_at !== undefined,
      eligibleIntervals: [],
      excludedBeforeEligibleReason: null,
      closedBeforeEligible: false,
      historyReconstructible: false,
      unknownReason: '远端列表缺少 Issue created_at，无法确立起始时间线',
      transferredFrom: existing?.transferred_from ?? null,
    }
  }

  // P1 修复：若本轮未拉取生命周期事件且台账已锁定可重建历史，直接沿用已冻结的时间线（仅允许未阻塞时的首次合成解锁转换）
  const recordedUnblockedAt = toIsoNullable(asObject(existing?.evidence)?.first_unblocked_at)
  const existingEverBlocked =
    existing?.disposition === 'blocked_dependency' ||
    asObject(existing?.evidence)?.ever_blocked === true ||
    recordedUnblockedAt !== null
  const currentlyBlocked =
    input.dependencyCheck === 'on' &&
    typeof input.issue.openBlockers === 'number' &&
    input.issue.openBlockers > 0

  if (
    input.lifecycleEvents === undefined &&
    existing !== null &&
    existing.history_reconstructible &&
    !(
      input.dependencyCheck === 'on' &&
      existingEverBlocked &&
      !currentlyBlocked &&
      existing.first_eligible_at === null
    )
  ) {
    const rawIntervals = asObject(existing.evidence)?.intervals
    const savedIntervals: { readonly start: string; readonly end: string | null }[] = Array.isArray(
      rawIntervals,
    )
      ? rawIntervals
          .map((item) => asObject(item))
          .filter((item): item is Record<string, unknown> => item !== null)
          .flatMap((item) => {
            const start = toIsoNullable(item.start)
            const end = item.end === null ? null : toIsoNullable(item.end)
            return start === null ? [] : [{ start, end }]
          })
      : existing.first_eligible_at === null
        ? []
        : [{ start: existing.first_eligible_at, end: null }]
    const firstEligibleAt = existing.first_eligible_at
    const everEligible = firstEligibleAt !== null
    const closedBeforeEligible = !everEligible && input.issue.state === 'closed'
    let excludedBeforeEligibleReason: string | null = null
    if (!everEligible) {
      if (currentlyBlocked && currentlyHasLabel && input.issue.state === 'open') {
        excludedBeforeEligibleReason = `存在 ${input.issue.openBlockers} 个未关闭前置依赖，阻塞未解除`
      } else if (!currentlyHasLabel && input.issue.state === 'open') {
        excludedBeforeEligibleReason = `当前未携带目标标签 ${label}`
      } else if (closedBeforeEligible) {
        excludedBeforeEligibleReason = `Issue 在合资格接单前已关闭（未携带目标标签 ${label} 或仍受前置阻塞）`
      }
    }
    return {
      openedAt,
      closedAt,
      firstEligibleAt,
      everEligible,
      eligibleIntervals: savedIntervals,
      excludedBeforeEligibleReason,
      closedBeforeEligible,
      historyReconstructible: true,
      unknownReason: null,
      transferredFrom: existing.transferred_from,
    }
  }

  const events: IssueLifecycleEvent[] = [...(input.lifecycleEvents?.value.events ?? [])]
    .filter((ev) => Number.isFinite(Date.parse(ev.createdAt)))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))

  let transferredFrom = existing?.transferred_from ?? null
  for (const ev of events) {
    if (ev.event === 'transferred' && ev.sourceUrl !== undefined && ev.sourceUrl !== null) {
      transferredFrom = parseIssueNumberFromUrl(ev.sourceUrl) ?? transferredFrom
    }
  }

  const labelEvents = events.filter(
    (ev) => (ev.event === 'labeled' || ev.event === 'unlabeled') && ev.labelName === label,
  )
  const firstLabelEv = labelEvents[0]
  let hasLabel = firstLabelEv === undefined ? currentlyHasLabel : firstLabelEv.event === 'unlabeled'

  const stateEvents = events.filter((ev) => ev.event === 'closed' || ev.event === 'reopened')
  let isOpen = true

  const blockerEvents = events.filter(
    (ev) =>
      ev.event === 'blocked' ||
      ev.event === 'unblocked' ||
      ev.event === 'added_dependency' ||
      ev.event === 'removed_dependency' ||
      ev.event === 'blocked_by_added' ||
      ev.event === 'blocked_by_removed',
  )
  const depOn = input.dependencyCheck === 'on'
  const endBlockers = depOn ? Math.max(0, input.issue.openBlockers ?? 0) : 0
  let netBlockerDelta = 0
  let minBlockerPrefix = 0
  for (const ev of blockerEvents) {
    const isUnblock =
      ev.event === 'unblocked' ||
      ev.event === 'removed_dependency' ||
      ev.event === 'blocked_by_removed'
    netBlockerDelta += isUnblock ? -1 : 1
    if (netBlockerDelta < minBlockerPrefix) minBlockerPrefix = netBlockerDelta
  }

  let activeBlockers: number
  if (!depOn) {
    activeBlockers = 0
  } else if (blockerEvents.length > 0) {
    activeBlockers =
      input.issue.openBlockers !== undefined && input.issue.openBlockers !== null
        ? Math.max(0, endBlockers - netBlockerDelta, -minBlockerPrefix)
        : Math.max(0, -minBlockerPrefix)
  } else if (currentlyBlocked) {
    // 此前若已经锁定 first_eligible_at 说明早期未阻塞，只是后续才挂上或仅从首次阻塞起算
    activeBlockers =
      existing?.first_eligible_at === null || existing?.first_eligible_at === undefined
        ? Math.max(1, endBlockers)
        : 0
  } else if (
    existingEverBlocked &&
    (existing?.first_eligible_at === null ||
      existing?.first_eligible_at === undefined ||
      recordedUnblockedAt !== null)
  ) {
    // 台账曾经观测到 blocked_dependency（或已记录首次解除阻塞时刻），防止跨轮重扫回退到 openedAt
    activeBlockers = 1
  } else {
    activeBlockers = 0
  }

  const timeline: {
    readonly atMs: number
    readonly atIso: string
    readonly kind: 'label_on' | 'label_off' | 'close' | 'reopen' | 'block' | 'unblock'
  }[] = []
  for (const ev of labelEvents) {
    const ms = Date.parse(ev.createdAt)
    timeline.push({
      atMs: ms,
      atIso: new Date(ms).toISOString(),
      kind: ev.event === 'labeled' ? 'label_on' : 'label_off',
    })
  }
  for (const ev of stateEvents) {
    const ms = Date.parse(ev.createdAt)
    timeline.push({
      atMs: ms,
      atIso: new Date(ms).toISOString(),
      kind: ev.event === 'closed' ? 'close' : 'reopen',
    })
  }
  if (depOn) {
    for (const ev of blockerEvents) {
      const ms = Date.parse(ev.createdAt)
      const isUnblock =
        ev.event === 'unblocked' ||
        ev.event === 'removed_dependency' ||
        ev.event === 'blocked_by_removed'
      timeline.push({
        atMs: ms,
        atIso: new Date(ms).toISOString(),
        kind: isUnblock ? 'unblock' : 'block',
      })
    }
    if (
      blockerEvents.length === 0 &&
      existingEverBlocked &&
      !currentlyBlocked &&
      (existing?.first_eligible_at === null ||
        existing?.first_eligible_at === undefined ||
        recordedUnblockedAt !== null)
    ) {
      const unblockMs = Date.parse(recordedUnblockedAt ?? existing?.first_eligible_at ?? input.now)
      if (Number.isFinite(unblockMs)) {
        timeline.push({
          atMs: unblockMs,
          atIso: new Date(unblockMs).toISOString(),
          kind: 'unblock',
        })
      }
    }
  }
  // 极罕见兜底：无 closed 事件但当前 state === 'closed' 且有 closedAt
  if (
    stateEvents.length === 0 &&
    input.issue.state === 'closed' &&
    closedAt !== null &&
    Number.isFinite(Date.parse(closedAt))
  ) {
    const ms = Date.parse(closedAt)
    timeline.push({ atMs: ms, atIso: new Date(ms).toISOString(), kind: 'close' })
  }

  timeline.sort((a, b) => a.atMs - b.atMs)

  const intervals: { readonly start: string; readonly end: string | null }[] = []
  let activeStart: string | null = isOpen && hasLabel && activeBlockers === 0 ? openedAt : null

  let idx = 0
  while (idx < timeline.length) {
    const batchMs = timeline[idx]?.atMs ?? 0
    const batchIso = timeline[idx]?.atIso ?? openedAt
    while (idx < timeline.length && (timeline[idx]?.atMs ?? 0) === batchMs) {
      const ev = timeline[idx]
      idx += 1
      if (ev === undefined) continue
      if (ev.kind === 'label_on') hasLabel = true
      else if (ev.kind === 'label_off') hasLabel = false
      else if (ev.kind === 'close') isOpen = false
      else if (ev.kind === 'reopen') isOpen = true
      else if (ev.kind === 'block') activeBlockers += 1
      else if (ev.kind === 'unblock') activeBlockers = Math.max(0, activeBlockers - 1)
    }
    const eligibleNow = isOpen && hasLabel && activeBlockers === 0
    if (activeStart === null && eligibleNow) {
      activeStart = batchIso
    } else if (activeStart !== null && !eligibleNow) {
      intervals.push({ start: activeStart, end: batchIso })
      activeStart = null
    }
  }
  if (activeStart !== null) {
    intervals.push({ start: activeStart, end: null })
  }

  const reconstructedFirst = intervals[0]?.start ?? null
  const firstEligibleAt = minIso(existing?.first_eligible_at ?? null, reconstructedFirst)
  const everEligible = firstEligibleAt !== null
  const closedBeforeEligible = !everEligible && input.issue.state === 'closed'

  let excludedBeforeEligibleReason: string | null = null
  if (!everEligible) {
    if (currentlyBlocked && currentlyHasLabel && input.issue.state === 'open') {
      excludedBeforeEligibleReason = `存在 ${input.issue.openBlockers} 个未关闭前置依赖，阻塞未解除`
    } else if (!currentlyHasLabel && input.issue.state === 'open') {
      excludedBeforeEligibleReason = `当前未携带目标标签 ${label}`
    } else if (closedBeforeEligible) {
      excludedBeforeEligibleReason = `Issue 在合资格接单前已关闭（未携带目标标签 ${label} 或仍受前置阻塞）`
    }
  }

  return {
    openedAt,
    closedAt,
    firstEligibleAt,
    everEligible,
    eligibleIntervals: intervals,
    excludedBeforeEligibleReason,
    closedBeforeEligible,
    historyReconstructible: true,
    unknownReason: null,
    transferredFrom,
  }
}

export interface UpsertSourceIssueLedgerInput {
  readonly repoId: string
  readonly remoteUrl: string
  readonly issueNumber: number
  readonly transferredFrom?: string | null
  readonly issueTitle: string
  readonly remoteState: 'open' | 'closed'
  readonly hasTargetLabel: boolean
  readonly openBlockers: number | null
  readonly openedAt: string | null
  readonly closedAt: string | null
  readonly firstSeenAt: string
  readonly firstEligibleAt: string | null
  readonly originalDueDeadlineAt: string | null
  readonly originalCompletionTarget?: 'branch_ready' | 'pr_ready' | 'merged' | null
  readonly authorizedAtFirstEligible?: boolean | null
  readonly frozenCohort?: Record<string, unknown> | null
  readonly runtimeVersion?: string | null
  readonly runtimeDigest?: string | null
  readonly disposition: SourceIssueDisposition
  readonly dispositionReason: string
  readonly wasMissed: boolean
  readonly missedDetectedAt: string | null
  readonly backfilledAt?: string | null
  readonly disposedWorkflowId?: string | null
  readonly historyReconstructible: boolean
  readonly evidence: Record<string, unknown>
  readonly now: string
}

/** 写入或安全合并更新来源对账台账行，严格不回退/抹除首次合资格时刻、原始截止时间与曾漏接证据。 */
export async function upsertSourceIssueLedgerRow(
  input: UpsertSourceIssueLedgerInput,
): Promise<void> {
  const canonicalKey = buildSourceIssueCanonicalKey(
    input.remoteUrl,
    input.repoId,
    input.issueNumber,
  )
  await asRole('keel_control', async (c) => {
    await c.query(
      `INSERT INTO managed_source_issue_ledger (
         repo_id, issue_number, canonical_key, transferred_from, issue_title,
         remote_state, has_target_label, open_blockers, opened_at, closed_at,
         first_seen_at, first_eligible_at, original_due_deadline_at,
         original_completion_target, authorized_at_first_eligible, frozen_cohort,
         runtime_version, runtime_digest, disposition, disposition_reason,
         was_missed, missed_detected_at, backfilled_at, disposed_workflow_id,
         history_reconstructible, evidence, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8, $9::timestamptz, $10::timestamptz,
         $11::timestamptz, $12::timestamptz, $13::timestamptz,
         $14, $15, $16::jsonb,
         $17, $18, $19, $20,
         $21, $22::timestamptz, $23::timestamptz, $24,
         $25, $26::jsonb, $27::timestamptz
       )
       ON CONFLICT (repo_id, issue_number) DO UPDATE SET
         canonical_key = EXCLUDED.canonical_key,
         transferred_from = COALESCE(EXCLUDED.transferred_from, managed_source_issue_ledger.transferred_from),
         issue_title = EXCLUDED.issue_title,
         remote_state = EXCLUDED.remote_state,
         has_target_label = EXCLUDED.has_target_label,
         open_blockers = COALESCE(EXCLUDED.open_blockers, managed_source_issue_ledger.open_blockers),
         opened_at = COALESCE(managed_source_issue_ledger.opened_at, EXCLUDED.opened_at),
         closed_at = CASE
           WHEN EXCLUDED.remote_state = 'open' THEN NULL
           ELSE COALESCE(EXCLUDED.closed_at, managed_source_issue_ledger.closed_at)
         END,
         first_seen_at = LEAST(managed_source_issue_ledger.first_seen_at, EXCLUDED.first_seen_at),
         first_eligible_at = CASE
           WHEN managed_source_issue_ledger.first_eligible_at IS NULL THEN EXCLUDED.first_eligible_at
           WHEN EXCLUDED.first_eligible_at IS NULL THEN managed_source_issue_ledger.first_eligible_at
           ELSE LEAST(managed_source_issue_ledger.first_eligible_at, EXCLUDED.first_eligible_at)
         END,
         original_due_deadline_at = CASE
           WHEN managed_source_issue_ledger.original_due_deadline_at IS NULL THEN EXCLUDED.original_due_deadline_at
           WHEN EXCLUDED.original_due_deadline_at IS NULL THEN managed_source_issue_ledger.original_due_deadline_at
           ELSE LEAST(managed_source_issue_ledger.original_due_deadline_at, EXCLUDED.original_due_deadline_at)
         END,
         original_completion_target = COALESCE(
           managed_source_issue_ledger.original_completion_target,
           EXCLUDED.original_completion_target
         ),
         authorized_at_first_eligible = COALESCE(
           managed_source_issue_ledger.authorized_at_first_eligible,
           EXCLUDED.authorized_at_first_eligible
         ),
         frozen_cohort = COALESCE(managed_source_issue_ledger.frozen_cohort, EXCLUDED.frozen_cohort),
         runtime_version = COALESCE(managed_source_issue_ledger.runtime_version, EXCLUDED.runtime_version),
         runtime_digest = COALESCE(managed_source_issue_ledger.runtime_digest, EXCLUDED.runtime_digest),
         disposition = CASE
           WHEN managed_source_issue_ledger.disposed_workflow_id IS NOT NULL
             AND EXCLUDED.disposed_workflow_id IS NULL
             AND managed_source_issue_ledger.disposition IN ('ingested', 'backfilled')
           THEN managed_source_issue_ledger.disposition
           ELSE EXCLUDED.disposition
         END,
         disposition_reason = CASE
           WHEN managed_source_issue_ledger.disposed_workflow_id IS NOT NULL
             AND EXCLUDED.disposed_workflow_id IS NULL
             AND managed_source_issue_ledger.disposition IN ('ingested', 'backfilled')
           THEN managed_source_issue_ledger.disposition_reason
           ELSE EXCLUDED.disposition_reason
         END,
         was_missed = managed_source_issue_ledger.was_missed OR EXCLUDED.was_missed,
         missed_detected_at = CASE
           WHEN managed_source_issue_ledger.missed_detected_at IS NULL THEN EXCLUDED.missed_detected_at
           WHEN EXCLUDED.missed_detected_at IS NULL THEN managed_source_issue_ledger.missed_detected_at
           ELSE LEAST(managed_source_issue_ledger.missed_detected_at, EXCLUDED.missed_detected_at)
         END,
         backfilled_at = COALESCE(managed_source_issue_ledger.backfilled_at, EXCLUDED.backfilled_at),
         disposed_workflow_id = COALESCE(
           EXCLUDED.disposed_workflow_id,
           managed_source_issue_ledger.disposed_workflow_id
         ),
         history_reconstructible = EXCLUDED.history_reconstructible,
         evidence = COALESCE(managed_source_issue_ledger.evidence, '{}'::jsonb) || EXCLUDED.evidence,
         updated_at = GREATEST(managed_source_issue_ledger.updated_at, EXCLUDED.updated_at)`,
      [
        input.repoId,
        input.issueNumber,
        canonicalKey,
        input.transferredFrom ?? null,
        input.issueTitle.slice(0, 500),
        input.remoteState,
        input.hasTargetLabel,
        input.openBlockers,
        input.openedAt,
        input.closedAt,
        input.firstSeenAt,
        input.firstEligibleAt,
        input.originalDueDeadlineAt,
        input.originalCompletionTarget ?? null,
        input.authorizedAtFirstEligible ?? null,
        input.frozenCohort === undefined || input.frozenCohort === null
          ? null
          : JSON.stringify(input.frozenCohort),
        input.runtimeVersion ?? null,
        input.runtimeDigest ?? null,
        input.disposition,
        input.dispositionReason.slice(0, 2000),
        input.wasMissed,
        input.missedDetectedAt,
        input.backfilledAt ?? null,
        input.disposedWorkflowId ?? null,
        input.historyReconstructible,
        JSON.stringify(input.evidence),
        input.now,
      ],
    )
  })
}

/** 镜像记录排队/阻塞/过滤可见性变化到持久台账，避免 `repo_issue_intake_status` 清理后丢失历史。 */
export async function recordSourceLedgerFromVisibility(input: {
  readonly repoId: string
  readonly remoteUrl: string
  readonly issueNumber: number
  readonly issueTitle: string
  readonly status: 'queued_capacity' | 'blocked_dependency' | 'filtered_out'
  readonly reason: string
  readonly hasTargetLabel: boolean
  readonly openBlockers?: number | null
  readonly now: string
}): Promise<void> {
  const existing = await asRole('keel_control', async (c) => {
    const r = await c.query<SourceIssueLedgerRow>(
      `SELECT * FROM managed_source_issue_ledger WHERE repo_id = $1 AND issue_number = $2 LIMIT 1`,
      [input.repoId, input.issueNumber],
    )
    return r.rows[0] === undefined ? null : normalizeSourceLedgerRow(r.rows[0])
  })
  const firstEligible =
    input.status === 'queued_capacity' ? (existing?.first_eligible_at ?? input.now) : null
  const dueIso =
    firstEligible !== null && Number.isFinite(Date.parse(firstEligible))
      ? new Date(Date.parse(firstEligible) + DEFAULT_DELIVERY_SLO_MS).toISOString()
      : null
  const effectiveStatus: SourceIssueDisposition =
    existing?.disposition === 'revoked_or_unauthorized' &&
    input.status === 'filtered_out' &&
    input.reason.includes('撤销')
      ? 'revoked_or_unauthorized'
      : input.status
  await upsertSourceIssueLedgerRow({
    repoId: input.repoId,
    remoteUrl: input.remoteUrl,
    issueNumber: input.issueNumber,
    issueTitle: input.issueTitle,
    remoteState: 'open',
    hasTargetLabel: input.hasTargetLabel,
    openBlockers: input.openBlockers ?? null,
    openedAt: existing?.opened_at ?? null,
    closedAt: null,
    firstSeenAt: existing?.first_seen_at ?? input.now,
    firstEligibleAt: existing?.first_eligible_at ?? firstEligible,
    originalDueDeadlineAt: existing?.original_due_deadline_at ?? dueIso,
    disposition: effectiveStatus,
    dispositionReason: input.reason,
    wasMissed: existing?.was_missed ?? false,
    missedDetectedAt: existing?.missed_detected_at ?? null,
    disposedWorkflowId: existing?.disposed_workflow_id ?? null,
    historyReconstructible: true,
    evidence: {
      ...(input.status === 'blocked_dependency'
        ? { ever_blocked: true, last_blocked_reason: input.reason, last_blocked_at: input.now }
        : {}),
      ...(input.status === 'filtered_out'
        ? { ever_filtered: true, exclusion_basis: input.reason, exclusion_observed_at: input.now }
        : {}),
      ...(input.status === 'queued_capacity'
        ? { ever_queued_capacity: true, last_queued_at: input.now }
        : {}),
    },
    now: input.now,
  })
}

/** 工作流绑定/认领成功后关联来源台账与 `disposed_workflow_id`（区分正常实接 vs 漏接补接）。 */
export async function markSourceLedgerWorkflowLinked(input: {
  readonly repoId: string
  readonly remoteUrl: string
  readonly issueNumber: number
  readonly issueTitle: string
  readonly openedAt?: string | null
  readonly workflowId: string
  readonly firstEligibleAt?: string | null
  readonly isBackfill?: boolean
  readonly completionTarget?: 'branch_ready' | 'pr_ready' | 'merged' | null
  readonly cohort?: Record<string, unknown> | null
  readonly now: string
}): Promise<void> {
  const existing = await asRole('keel_control', async (c) => {
    const r = await c.query<SourceIssueLedgerRow>(
      `SELECT * FROM managed_source_issue_ledger WHERE repo_id = $1 AND issue_number = $2 LIMIT 1`,
      [input.repoId, input.issueNumber],
    )
    return r.rows[0] === undefined ? null : normalizeSourceLedgerRow(r.rows[0])
  })
  const wfMeta = await asRole('keel_control', async (c) => {
    const r = await c.query<{
      created_at: Date | string
      completion_target: 'branch_ready' | 'pr_ready' | 'merged'
      cohort: Record<string, unknown> | null
    }>(
      `SELECT w.created_at, w.completion_target, e.payload->'intakeAutonomyCohort' AS cohort
       FROM managed_workflow w
       LEFT JOIN managed_workflow_event e
         ON e.workflow_id = w.id AND e.type = 'ManagedWorkflowBound'
       WHERE w.id = $1
       ORDER BY e.seq ASC
       LIMIT 1`,
      [input.workflowId],
    )
    return r.rows[0]
  })
  const boundCohort = asObject(input.cohort ?? wfMeta?.cohort)
  const effectiveEligible =
    minIso(
      existing?.first_eligible_at ?? null,
      toIsoNullable(input.firstEligibleAt) ??
        toIsoNullable(boundCohort?.first_eligible_at) ??
        toIsoNullable(wfMeta?.created_at) ??
        input.now,
    ) ?? input.now
  const sloMs =
    typeof boundCohort?.delivery_slo_ms === 'number' && Number.isFinite(boundCohort.delivery_slo_ms)
      ? boundCohort.delivery_slo_ms
      : DEFAULT_DELIVERY_SLO_MS
  const dueIso =
    minIso(
      existing?.original_due_deadline_at ?? null,
      toIsoNullable(boundCohort?.maturity_deadline_at) ??
        new Date(Date.parse(effectiveEligible) + sloMs).toISOString(),
    ) ?? new Date(Date.parse(effectiveEligible) + sloMs).toISOString()
  const wasMissed = existing?.was_missed === true || input.isBackfill === true
  const disposition: SourceIssueDisposition = wasMissed ? 'backfilled' : 'ingested'
  const rt = readRuntimeIdentity()
  await upsertSourceIssueLedgerRow({
    repoId: input.repoId,
    remoteUrl: input.remoteUrl,
    issueNumber: input.issueNumber,
    issueTitle: input.issueTitle,
    remoteState: 'open',
    hasTargetLabel: true,
    openBlockers: 0,
    openedAt: existing?.opened_at ?? toIsoNullable(input.openedAt) ?? null,
    closedAt: null,
    firstSeenAt: minIso(existing?.first_seen_at ?? null, effectiveEligible) ?? input.now,
    firstEligibleAt: effectiveEligible,
    originalDueDeadlineAt: dueIso,
    originalCompletionTarget:
      input.completionTarget ??
      wfMeta?.completion_target ??
      existing?.original_completion_target ??
      null,
    authorizedAtFirstEligible:
      typeof boundCohort?.auto_delivery_eligible === 'boolean'
        ? boundCohort.auto_delivery_eligible
        : (existing?.authorized_at_first_eligible ?? null),
    frozenCohort: boundCohort,
    runtimeVersion:
      typeof boundCohort?.runtime_version === 'string' ? boundCohort.runtime_version : rt.version,
    runtimeDigest:
      typeof boundCohort?.runtime_digest === 'string'
        ? boundCohort.runtime_digest
        : rt.runtimeDigest,
    disposition,
    dispositionReason: wasMissed
      ? '漏扫恢复后自动补接并关联既有工作流'
      : '正常扫描接单并创建工作流',
    wasMissed,
    missedDetectedAt: wasMissed ? (existing?.missed_detected_at ?? input.now) : null,
    backfilledAt: wasMissed ? (existing?.backfilled_at ?? input.now) : null,
    disposedWorkflowId: input.workflowId,
    historyReconstructible: true,
    evidence: {
      linked_workflow_id: input.workflowId,
      linked_at: input.now,
      backfill: wasMissed,
    },
    now: input.now,
  })
}

export interface AppendSourceScanRecordInput {
  readonly repoId: string
  readonly scanKind: 'poller_open' | 'window_reconcile' | 'controlled_import'
  readonly windowSince?: string | null
  readonly windowUntil?: string | null
  readonly startedAt: string
  readonly completedAt: string
  readonly pagesScanned: number
  readonly issuesObserved: number
  readonly truncated: boolean
  readonly coverageComplete: boolean
  readonly affectedScope?: Record<string, unknown>
  readonly errorKind?: string | null
  readonly errorDetail?: string | null
  readonly manifestDigest: string
}

/** 向只增表 `managed_source_scan_record` 追加一条扫描覆盖记录。 */
export async function appendSourceScanRecord(input: AppendSourceScanRecordInput): Promise<void> {
  const rt = readRuntimeIdentity()
  await asRole('keel_control', async (c) => {
    await c.query(
      `INSERT INTO managed_source_scan_record (
         repo_id, scan_kind, window_since, window_until,
         started_at, completed_at, pages_scanned, issues_observed,
         truncated, coverage_complete, affected_scope,
         error_kind, error_detail, runtime_version, runtime_digest, manifest_digest
       ) VALUES (
         $1, $2, $3::timestamptz, $4::timestamptz,
         $5::timestamptz, $6::timestamptz, $7, $8,
         $9, $10, $11::jsonb,
         $12, $13, $14, $15, $16
       )`,
      [
        input.repoId,
        input.scanKind,
        input.windowSince ?? null,
        input.windowUntil ?? null,
        input.startedAt,
        input.completedAt,
        Math.max(0, Math.trunc(input.pagesScanned)),
        Math.max(0, Math.trunc(input.issuesObserved)),
        input.truncated,
        input.coverageComplete,
        JSON.stringify(input.affectedScope ?? {}),
        input.errorKind ?? null,
        input.errorDetail === undefined || input.errorDetail === null
          ? null
          : redactSecretsInText(input.errorDetail).slice(0, 2000),
        rt.version,
        rt.runtimeDigest,
        input.manifestDigest,
      ],
    )
  })
}

interface PolicyRowForRevocation {
  readonly id: string
  readonly policy_id: string
  readonly version: number
  readonly valid_from: Date | string
  readonly valid_until: Date | string | null
  readonly revoked_at: Date | string | null
  readonly superseded_by: string | null
  readonly rules: unknown
}

function isPolicyActiveAtTime(
  p: PolicyRowForRevocation,
  atMs: number,
  supersededAtMap: ReadonlyMap<string, number>,
): boolean {
  const validFromMs = Date.parse(toIsoNullable(p.valid_from) ?? '')
  if (!Number.isFinite(validFromMs) || atMs < validFromMs) return false
  const validUntilMs = Date.parse(toIsoNullable(p.valid_until) ?? '')
  if (Number.isFinite(validUntilMs) && atMs > validUntilMs) return false
  const revokedMs = Date.parse(toIsoNullable(p.revoked_at) ?? '')
  if (Number.isFinite(revokedMs) && atMs >= revokedMs) return false
  if (p.superseded_by !== null) {
    const supMs = supersededAtMap.get(p.superseded_by)
    if (supMs !== undefined && atMs >= supMs) return false
  }
  return true
}

function evaluateRepoAuthorizationState(
  repoMeta: {
    readonly autonomy_preset: string
    readonly remote_url: string
    readonly default_branch: string
  },
  policies: readonly PolicyRowForRevocation[],
  atIso: string,
): {
  readonly revokedNow: boolean
  readonly authorizedAtTime: boolean
  readonly reason: string
  readonly cohort: Record<string, unknown>
} {
  const atMs = Date.parse(atIso)
  const supersededAtMap = new Map<string, number>()
  for (const p of policies) {
    const ms = Date.parse(toIsoNullable(p.valid_from) ?? '')
    if (Number.isFinite(ms)) supersededAtMap.set(p.id, ms)
  }
  const activePolicies = Number.isFinite(atMs)
    ? policies.filter((p) => isPolicyActiveAtTime(p, atMs, supersededAtMap))
    : []
  const hasRevokedHistory = policies.some((p) => toIsoNullable(p.revoked_at) !== null)
  const revokedNow =
    policies.length > 0 &&
    activePolicies.length === 0 &&
    (hasRevokedHistory || repoMeta.autonomy_preset === 'high_autonomy')
  const primary = activePolicies[0] ?? null
  const authorizedAtTime =
    repoMeta.autonomy_preset === 'high_autonomy' && activePolicies.length > 0 && !revokedNow
  const reason = revokedNow
    ? '仓库委托授权策略已撤销，当前禁止自动补接与执行'
    : authorizedAtTime
      ? '符合接单授权策略'
      : repoMeta.autonomy_preset === 'high_autonomy'
        ? '缺少有效委托授权策略'
        : '处于 conservative 保守预设'
  const rt = readRuntimeIdentity()
  const cohort: Record<string, unknown> = {
    stamped_at: atIso,
    first_eligible_at: atIso,
    cohort_source: 'reconstructed_at_intake',
    task_kind: 'managed_workflow',
    autonomy_preset:
      repoMeta.autonomy_preset === 'high_autonomy' ? 'high_autonomy' : 'conservative',
    auto_delivery_eligible: authorizedAtTime,
    active_policy_uuid: primary?.id ?? null,
    active_policy_id: primary?.policy_id ?? null,
    active_policy_version: primary?.version ?? null,
    runtime_version: rt.version,
    ...(rt.runtimeDigest === null ? {} : { runtime_digest: rt.runtimeDigest }),
    delivery_slo_ms: DEFAULT_DELIVERY_SLO_MS,
    maturity_deadline_at: Number.isFinite(atMs)
      ? new Date(atMs + DEFAULT_DELIVERY_SLO_MS).toISOString()
      : atIso,
  }
  return { revokedNow, authorizedAtTime, reason, cohort }
}

/** 校验指定仓库当前是否因委托策略被撤销而禁止自动接单/补接。 */
export async function isRepoAuthorizationRevoked(
  repoId: string,
  now: string,
): Promise<{ readonly revoked: boolean; readonly reason: string }> {
  const { repoMeta, policies } = await asRole('keel_control', async (c) => {
    const r = await c.query<{
      autonomy_preset: string
      remote_url: string
      default_branch: string
    }>('SELECT autonomy_preset, remote_url, default_branch FROM repo WHERE id = $1 LIMIT 1', [
      repoId,
    ])
    const p = await c.query<PolicyRowForRevocation>(
      `SELECT id, policy_id, version, greatest(valid_from, approved_at, created_at) AS valid_from,
              valid_until, revoked_at, superseded_by, rules
       FROM managed_delegation_policy
       WHERE project_id = $1
       ORDER BY version DESC`,
      [repoId],
    )
    return {
      repoMeta: r.rows[0] ?? {
        autonomy_preset: 'conservative',
        remote_url: '',
        default_branch: 'main',
      },
      policies: p.rows,
    }
  })
  const state = evaluateRepoAuthorizationState(repoMeta, policies, now)
  return { revoked: state.revokedNow, reason: state.reason }
}

function needsLifecycleFetch(
  issue: ListedIssue,
  existing: SourceIssueLedgerRow | null,
  targetLabel: string,
  depCheck: 'on' | 'off',
): boolean {
  const hasLabel = targetLabel.trim() !== '' && issue.labels.includes(targetLabel.trim())
  if (existing === null) return true
  if (!existing.history_reconstructible) return true
  if (existing.remote_state !== issue.state) return true
  if (existing.has_target_label !== hasLabel) return true
  if (depCheck === 'on' && (existing.open_blockers ?? 0) !== (issue.openBlockers ?? 0)) return true
  const remoteUpdated = toIsoNullable(issue.updatedAt)
  const prevUpdated = toIsoNullable(asObject(existing.evidence)?.last_remote_updated_at)
  if (remoteUpdated !== null && remoteUpdated !== prevUpdated) return true
  if (existing.first_eligible_at === null && (issue.state === 'closed' || hasLabel)) return true
  return false
}

export interface ManagedReconciliationConfig {
  readonly routePackagePath: string
  readonly scopePaths: readonly string[]
  readonly worktreeRoot?: string
}

export interface ReconcileRepoSourceOptions {
  readonly repo: RepoRow
  readonly managedConfig: ManagedReconciliationConfig | null
  readonly listIssuesForReconciliation: (
    remoteUrl: string,
    opts?: {
      readonly state?: 'all' | 'open' | 'closed'
      readonly sort?: 'created' | 'updated'
      readonly direction?: 'asc' | 'desc'
      readonly since?: string
      readonly startPage?: number
      readonly maxPages?: number
    },
  ) => Promise<
    | { readonly ok: true; readonly value: ReconciliationIssueList }
    | { readonly ok: false; readonly error: { readonly kind: string; readonly detail: string } }
  >
  readonly listIssueLifecycleEvents?: (
    remoteUrl: string,
    issueNumber: number,
  ) => Promise<
    | { readonly ok: true; readonly value: IssueLifecycleEventList }
    | { readonly ok: false; readonly error: { readonly kind: string; readonly detail: string } }
  >
  readonly plannedDriveUrls: ReadonlySet<string>
  readonly scannedOpenRefs: ReadonlySet<string>
  readonly maxBackfillPerRound?: number
  readonly shouldStop?: () => boolean
  readonly now: () => string
}

export interface ReconcileRepoSourceResult {
  readonly repoId: string
  readonly coverageComplete: boolean
  readonly pagesScanned: number
  readonly issuesObserved: number
  readonly truncated: boolean
  readonly missedDetectedCount: number
  readonly backfillDrives: readonly DriveRequest[]
  readonly blockedDriveUrls: readonly string[]
  readonly enrichByIssueUrl: ReadonlyMap<
    string,
    { readonly firstEligibleAt: string; readonly backfill: boolean }
  >
}

/**
 * 面向单个 GitHub 仓库执行来源端（open + closed）全量独立对账、更新持久台账、
 * 记录扫描覆盖边界并挑选有界自动补接候选。
 */
export async function reconcileRepoSourceIssues(
  input: ReconcileRepoSourceOptions,
): Promise<ReconcileRepoSourceResult> {
  const startedAt = input.now()
  const parsed = parseRemoteUrl(input.repo.remote_url)
  const slug = parsed.ok ? `${parsed.value.owner}/${parsed.value.repo}` : input.repo.remote_url
  const maxBackfill = Math.max(0, input.maxBackfillPerRound ?? DEFAULT_MAX_BACKFILL_PER_ROUND)
  const shouldStop = input.shouldStop ?? (() => false)
  const enrichByIssueUrl = new Map<
    string,
    { readonly firstEligibleAt: string; readonly backfill: boolean }
  >()
  const blockedDriveUrls: string[] = []
  const backfillDrives: DriveRequest[] = []

  // 1. 拉取来源全态列表（跨窗口续扫至上限）
  const collected: ListedIssue[] = []
  const seenNumbers = new Set<number>()
  let pagesScanned = 0
  let truncated = false
  let listErrorKind: string | null = null
  let listErrorDetail: string | null = null

  for (
    let windowIdx = 0;
    windowIdx <= RECONS_MAX_CONTINUATION_WINDOWS && !shouldStop();
    windowIdx += 1
  ) {
    const startPage = 1 + windowIdx * RECONS_WINDOW_PAGES
    const listed = await input.listIssuesForReconciliation(input.repo.remote_url, {
      state: 'all',
      sort: 'created',
      direction: 'asc',
      startPage,
      maxPages: RECONS_WINDOW_PAGES,
    })
    if (!listed.ok) {
      listErrorKind = listed.error.kind
      listErrorDetail = redactSecretsInText(listed.error.detail)
      truncated = true
      break
    }
    pagesScanned += listed.value.pagesScanned
    for (const item of listed.value.issues) {
      if (seenNumbers.has(item.number)) continue
      seenNumbers.add(item.number)
      collected.push(item)
    }
    truncated = listed.value.truncated
    if (!truncated) break
  }

  if (shouldStop()) truncated = true
  if (listErrorKind !== null) {
    await appendSourceScanRecord({
      repoId: input.repo.id,
      scanKind: 'window_reconcile',
      startedAt,
      completedAt: input.now(),
      pagesScanned,
      issuesObserved: collected.length,
      truncated: true,
      coverageComplete: false,
      affectedScope: {
        repo_canonical: buildSourceIssueCanonicalKey(
          input.repo.remote_url,
          input.repo.id,
          1,
        ).replace(/#1$/, ''),
        failed_at_page: pagesScanned + 1,
        partial_issue_numbers: collected.map((i) => i.number),
      },
      errorKind: listErrorKind,
      errorDetail: listErrorDetail,
      manifestDigest: sha256CanonicalJson({
        repo_id: input.repo.id,
        error: listErrorKind,
        partial: collected.map((i) => i.number),
      }),
    })
    return {
      repoId: input.repo.id,
      coverageComplete: false,
      pagesScanned,
      issuesObserved: collected.length,
      truncated: true,
      missedDetectedCount: 0,
      backfillDrives: [],
      blockedDriveUrls: [],
      enrichByIssueUrl,
    }
  }

  // 2. 读取本地已有工作流、claim、临时排队状态、授权策略与持久台账
  const local = await asRole('keel_control', async (c) => {
    const wfRes = await c.query<{
      id: string
      external_issue: string | null
      created_at: Date | string
      completion_target: 'branch_ready' | 'pr_ready' | 'merged'
    }>(
      `SELECT id, external_issue, created_at, completion_target
       FROM managed_workflow
       WHERE repo_id = $1 AND external_issue IS NOT NULL
       ORDER BY created_at ASC, id ASC`,
      [input.repo.id],
    )
    const claimRes = await c.query<{ issue_ref: string; owner_id: string }>(
      `SELECT issue_ref, owner_id FROM managed_issue_claim WHERE repo_id = $1 AND status = 'ACTIVE'`,
      [input.repo.id],
    )
    const intakeRes = await c.query<{
      issue_number: number
      status: string
      reason: string
      first_seen_at: Date | string
    }>(
      `SELECT issue_number, status, reason, first_seen_at FROM repo_issue_intake_status WHERE repo_id = $1`,
      [input.repo.id],
    )
    const ledgerRes = await c.query<SourceIssueLedgerRow>(
      `SELECT * FROM managed_source_issue_ledger WHERE repo_id = $1 ORDER BY issue_number ASC`,
      [input.repo.id],
    )
    const policyRes = await c.query<PolicyRowForRevocation>(
      `SELECT id, policy_id, version, greatest(valid_from, approved_at, created_at) AS valid_from,
              valid_until, revoked_at, superseded_by, rules
       FROM managed_delegation_policy
       WHERE project_id = $1
       ORDER BY version DESC`,
      [input.repo.id],
    )
    const repoRes = await c.query<{
      autonomy_preset: string
      remote_url: string
      default_branch: string
    }>(`SELECT autonomy_preset, remote_url, default_branch FROM repo WHERE id = $1 LIMIT 1`, [
      input.repo.id,
    ])
    const scanRes = await c.query<{ completed_at: Date | string; coverage_complete: boolean }>(
      `SELECT completed_at, coverage_complete FROM managed_source_scan_record
       WHERE repo_id = $1 ORDER BY completed_at DESC, seq DESC LIMIT 5`,
      [input.repo.id],
    )
    return {
      workflows: wfRes.rows,
      claims: claimRes.rows,
      intakes: intakeRes.rows,
      ledger: ledgerRes.rows,
      policies: policyRes.rows,
      repoMeta: repoRes.rows[0] ?? {
        autonomy_preset: 'conservative',
        remote_url: input.repo.remote_url,
        default_branch: input.repo.default_branch,
      },
      priorScans: scanRes.rows,
    }
  })

  const wfByIssueNumber = new Map<
    number,
    {
      readonly id: string
      readonly createdAt: string
      readonly completionTarget: 'branch_ready' | 'pr_ready' | 'merged'
    }
  >()
  for (const wf of local.workflows) {
    const ext = wf.external_issue ?? ''
    const m = /#([1-9][0-9]*)$/.exec(ext)
    if (m?.[1] !== undefined) {
      const n = Number(m[1])
      if (!wfByIssueNumber.has(n)) {
        wfByIssueNumber.set(n, {
          id: wf.id,
          createdAt: toIsoNullable(wf.created_at) ?? startedAt,
          completionTarget: wf.completion_target,
        })
      }
    }
  }
  const claimByIssueNumber = new Map<number, string>()
  for (const cl of local.claims) {
    const m = /#([1-9][0-9]*)$/.exec(cl.issue_ref)
    if (m?.[1] !== undefined) claimByIssueNumber.set(Number(m[1]), cl.owner_id)
  }
  const intakeByIssueNumber = new Map<
    number,
    { readonly status: string; readonly reason: string; readonly firstSeenAt: string }
  >()
  for (const it of local.intakes) {
    intakeByIssueNumber.set(Number(it.issue_number), {
      status: it.status,
      reason: it.reason,
      firstSeenAt: toIsoNullable(it.first_seen_at) ?? startedAt,
    })
  }
  const ledgerByIssueNumber = new Map<number, SourceIssueLedgerRow>()
  for (const row of local.ledger) {
    const normalized = normalizeSourceLedgerRow(row)
    ledgerByIssueNumber.set(normalized.issue_number, normalized)
  }
  const priorCompletedScanMs = local.priorScans
    .filter((s) => s.coverage_complete)
    .map((s) => Date.parse(toIsoNullable(s.completed_at) ?? ''))
    .filter((ms) => Number.isFinite(ms))
  const earliestPriorScanAfterMs = (tsMs: number): boolean =>
    priorCompletedScanMs.some((scanMs) => scanMs > tsMs)

  const roundNow = input.now()
  const roundNowMs = Date.parse(roundNow)
  const authNow = evaluateRepoAuthorizationState(local.repoMeta, local.policies, roundNow)
  const targetLabel = input.repo.issue_label.trim()
  const depCheck = input.repo.issue_dependency_check ?? 'on'

  let missedDetectedCount = 0
  let historyUnknownIssues = 0
  const manifestSummaryItems: {
    readonly issue_number: number
    readonly disposition: SourceIssueDisposition
    readonly first_eligible_at: string | null
    readonly was_missed: boolean
  }[] = []

  for (const issue of collected) {
    if (shouldStop()) break
    const existing = ledgerByIssueNumber.get(issue.number) ?? null
    const existingWf = wfByIssueNumber.get(issue.number)
    const activeClaimOwner = claimByIssueNumber.get(issue.number)
    const intakeRow = intakeByIssueNumber.get(issue.number)
    const externalRef = `${slug}#${issue.number}`
    const issueUrl = parsed.ok
      ? issueUrlFor(parsed.value, issue.number)
      : `${input.repo.remote_url.replace(/\/+$/, '')}/issues/${issue.number}`
    const hasTargetLabel = targetLabel !== '' && issue.labels.includes(targetLabel)
    const openBlockers = issue.openBlockers ?? null
    const currentlyBlocked = depCheck === 'on' && openBlockers !== null && openBlockers > 0

    let lifecycleRes:
      | { readonly ok: true; readonly value: IssueLifecycleEventList }
      | { readonly ok: false; readonly errorDetail: string }
      | undefined
    if (
      input.listIssueLifecycleEvents !== undefined &&
      needsLifecycleFetch(issue, existing, targetLabel, depCheck)
    ) {
      const evRes = await input.listIssueLifecycleEvents(input.repo.remote_url, issue.number)
      lifecycleRes = evRes.ok
        ? { ok: true, value: evRes.value }
        : { ok: false, errorDetail: evRes.error.detail }
    }

    const recon = reconstructSourceIssueEligibility({
      issue,
      targetLabel,
      dependencyCheck: depCheck,
      now: roundNow,
      existingLedger: existing,
      lifecycleEvents: lifecycleRes,
    })

    const firstSeenAt = minIso(existing?.first_seen_at ?? null, recon.openedAt) ?? roundNow
    const firstEligibleAt = recon.firstEligibleAt
    const firstEligibleMs = firstEligibleAt === null ? Number.NaN : Date.parse(firstEligibleAt)

    const authAtEligible =
      firstEligibleAt !== null
        ? evaluateRepoAuthorizationState(local.repoMeta, local.policies, firstEligibleAt)
        : authNow
    const dueIso =
      existing?.original_due_deadline_at ??
      (Number.isFinite(firstEligibleMs)
        ? new Date(firstEligibleMs + DEFAULT_DELIVERY_SLO_MS).toISOString()
        : null)
    const dueMs = dueIso === null ? Number.NaN : Date.parse(dueIso)

    let disposition: SourceIssueDisposition
    let dispositionReason: string
    let wasMissed = existing?.was_missed === true
    let missedDetectedAt = existing?.missed_detected_at ?? null
    let historyReconstructible = recon.historyReconstructible

    if (!recon.historyReconstructible) {
      historyReconstructible = false
      historyUnknownIssues += 1
      disposition = 'history_unknown'
      dispositionReason = recon.unknownReason ?? '来源生命周期事件不可读取或被截断'
    } else if (existingWf !== undefined || activeClaimOwner !== undefined) {
      if (
        !wasMissed &&
        existingWf !== undefined &&
        Number.isFinite(dueMs) &&
        Date.parse(existingWf.createdAt) > dueMs
      ) {
        wasMissed = true
        missedDetectedAt = missedDetectedAt ?? existingWf.createdAt
      }
      disposition = wasMissed ? 'backfilled' : 'ingested'
      dispositionReason = wasMissed
        ? '历史漏接原单已自动补接并绑定工作流'
        : '已在正常流程接单并绑定工作流'
    } else if (!recon.everEligible) {
      if (authNow.revokedNow && hasTargetLabel && issue.state === 'open') {
        disposition = 'revoked_or_unauthorized'
        dispositionReason = authNow.reason
      } else if (issue.state === 'closed') {
        disposition = 'closed_before_eligible'
        dispositionReason = recon.excludedBeforeEligibleReason ?? '合资格前已在远端关闭'
      } else if (currentlyBlocked && hasTargetLabel) {
        disposition = 'blocked_dependency'
        dispositionReason = `存在 ${openBlockers} 个未关闭前置依赖`
      } else {
        disposition = 'filtered_out'
        dispositionReason = recon.excludedBeforeEligibleReason ?? `未携带目标标签 ${targetLabel}`
      }
    } else {
      // 曾具备接单资格，但本地既无 workflow 也无 active claim
      const plannedForNormalDrive = input.plannedDriveUrls.has(issueUrl)
      const currentlyExecutable = issue.state === 'open' && hasTargetLabel && !currentlyBlocked
      const isQueuedFresh = intakeRow?.status === 'queued_capacity'
      const duePassed = Number.isFinite(dueMs) && Number.isFinite(roundNowMs) && dueMs <= roundNowMs
      const missedPriorScan =
        Number.isFinite(firstEligibleMs) && earliestPriorScanAfterMs(firstEligibleMs)
      const skippedByNormalPoller = !plannedForNormalDrive

      if (
        wasMissed ||
        (currentlyExecutable &&
          !isQueuedFresh &&
          (skippedByNormalPoller || missedPriorScan || duePassed)) ||
        (!currentlyExecutable && existingWf === undefined)
      ) {
        wasMissed = true
        missedDetectedAt = missedDetectedAt ?? roundNow
        missedDetectedCount += 1
      }

      if (authNow.revokedNow) {
        disposition = 'revoked_or_unauthorized'
        dispositionReason = authNow.reason
        if (plannedForNormalDrive) blockedDriveUrls.push(issueUrl)
      } else if (!currentlyExecutable) {
        if (issue.state === 'closed') {
          disposition = 'missed_unrecovered'
          dispositionReason = `原单曾在 ${firstEligibleAt} 合资格但已在远端关闭，仅保留漏接记录不误建单`
        } else if (!hasTargetLabel) {
          disposition = 'missed_unrecovered'
          dispositionReason = `原单曾在 ${firstEligibleAt} 合资格但目标标签 ${targetLabel} 已移除，仅保留历史记录不误执行`
        } else {
          disposition = 'blocked_dependency'
          dispositionReason = `原单曾在 ${firstEligibleAt} 合资格但当前受 ${openBlockers} 个前置依赖阻塞`
        }
        if (plannedForNormalDrive) blockedDriveUrls.push(issueUrl)
      } else if (isQueuedFresh && !wasMissed) {
        disposition = 'queued_capacity'
        dispositionReason = intakeRow.reason
      } else {
        // 当前开放、带标签、无阻塞、未撤权且需要补接或待接
        disposition = isQueuedFresh
          ? 'queued_capacity'
          : wasMissed
            ? 'missed_unrecovered'
            : 'queued_capacity'
        dispositionReason = wasMissed
          ? `检测到漏接（首次合资格 ${firstEligibleAt}），进入有界补接队列`
          : '进入本轮接单队列'

        if (firstEligibleAt !== null && plannedForNormalDrive) {
          enrichByIssueUrl.set(issueUrl, { firstEligibleAt, backfill: wasMissed })
        } else if (!plannedForNormalDrive && input.managedConfig !== null) {
          if (backfillDrives.length < maxBackfill) {
            backfillDrives.push({
              externalRef,
              priority: 'work',
              input: {
                issueUrl,
                repoId: input.repo.id,
                label: targetLabel,
                managed: {
                  externalRef,
                  issueNumber: issue.number,
                  remoteUrl: input.repo.remote_url,
                  routePackagePath: input.managedConfig.routePackagePath,
                  scopePaths: input.managedConfig.scopePaths,
                  ...(input.managedConfig.worktreeRoot === undefined
                    ? {}
                    : { worktreeRoot: input.managedConfig.worktreeRoot }),
                  ...(firstEligibleAt === null ? {} : { firstEligibleAt }),
                  ...(wasMissed ? { backfill: true } : {}),
                },
              },
            })
            dispositionReason = `检测到本地缺失合资格原单（首次合资格 ${firstEligibleAt}），本轮已安排有界自动补接`
          } else {
            disposition = 'queued_capacity'
            dispositionReason = `本轮有界补接配额（${maxBackfill}）已满，保留原始漏接与时限等待下轮补接`
          }
        }
      }
    }

    const remoteUpdatedIso = toIsoNullable(issue.updatedAt)
    const wasPreviouslyBlocked =
      existing?.disposition === 'blocked_dependency' ||
      asObject(existing?.evidence)?.ever_blocked === true
    const existingUnblockedAt = toIsoNullable(asObject(existing?.evidence)?.first_unblocked_at)
    const evidencePatch: Record<string, unknown> = {
      source_observed_at: roundNow,
      ...(remoteUpdatedIso === null ? {} : { last_remote_updated_at: remoteUpdatedIso }),
      intervals: recon.eligibleIntervals,
      ...(currentlyBlocked
        ? { ever_blocked: true, last_blocked_at: roundNow }
        : wasPreviouslyBlocked
          ? { ever_blocked: true, first_unblocked_at: existingUnblockedAt ?? roundNow }
          : {}),
      ...(disposition === 'filtered_out' ||
      disposition === 'closed_before_eligible' ||
      disposition === 'revoked_or_unauthorized'
        ? { exclusion_basis: dispositionReason, exclusion_observed_at: roundNow }
        : {}),
      ...(recon.unknownReason === null ? {} : { unknown_reason: recon.unknownReason }),
    }

    await upsertSourceIssueLedgerRow({
      repoId: input.repo.id,
      remoteUrl: input.repo.remote_url,
      issueNumber: issue.number,
      transferredFrom: recon.transferredFrom,
      issueTitle: issue.title,
      remoteState: issue.state,
      hasTargetLabel,
      openBlockers,
      openedAt: recon.openedAt,
      closedAt: recon.closedAt,
      firstSeenAt,
      firstEligibleAt,
      originalDueDeadlineAt: dueIso,
      originalCompletionTarget:
        existingWf?.completionTarget ?? existing?.original_completion_target ?? null,
      authorizedAtFirstEligible:
        existing?.authorized_at_first_eligible ??
        (firstEligibleAt !== null ? authAtEligible.authorizedAtTime : null),
      frozenCohort:
        existing?.frozen_cohort ?? (firstEligibleAt !== null ? authAtEligible.cohort : null),
      disposition,
      dispositionReason,
      wasMissed,
      missedDetectedAt,
      disposedWorkflowId:
        existingWf?.id ?? activeClaimOwner ?? existing?.disposed_workflow_id ?? null,
      historyReconstructible,
      evidence: evidencePatch,
      now: roundNow,
    })

    manifestSummaryItems.push({
      issue_number: issue.number,
      disposition,
      first_eligible_at: firstEligibleAt,
      was_missed: wasMissed,
    })
  }

  const coverageComplete = !truncated && !shouldStop() && historyUnknownIssues === 0
  await appendSourceScanRecord({
    repoId: input.repo.id,
    scanKind: 'window_reconcile',
    startedAt,
    completedAt: input.now(),
    pagesScanned,
    issuesObserved: collected.length,
    truncated,
    coverageComplete,
    affectedScope: {
      repo_canonical: buildSourceIssueCanonicalKey(input.repo.remote_url, input.repo.id, 1).replace(
        /#1$/,
        '',
      ),
      history_unknown_issues: historyUnknownIssues,
      truncated,
    },
    ...(historyUnknownIssues > 0
      ? {
          errorKind: 'HISTORY_UNKNOWN',
          errorDetail: `${historyUnknownIssues} 条来源原单生命周期事件不完整，历史资格无法确定`,
        }
      : truncated
        ? {
            errorKind: 'PAGINATION_TRUNCATED',
            errorDetail: `来源分页到达续扫上限 (${pagesScanned} 页)，覆盖未闭合`,
          }
        : {}),
    manifestDigest: sha256CanonicalJson({
      repo_id: input.repo.id,
      items: manifestSummaryItems,
      coverage_complete: coverageComplete,
    }),
  })

  return {
    repoId: input.repo.id,
    coverageComplete,
    pagesScanned,
    issuesObserved: collected.length,
    truncated,
    missedDetectedCount,
    backfillDrives,
    blockedDriveUrls,
    enrichByIssueUrl,
  }
}
