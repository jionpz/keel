import type {
  RepeatedProbe,
  TurnCommandCategory,
  TurnObservation,
  TurnReadRange,
} from '../../contracts/harness-adapter.js'
import type { ManagedExecutionProvenance, ManagedTicketStageName } from '../../contracts/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { redactSecretsInText } from '../../shared/redact.js'

const MAX_HANDOFF_READ_FILES = 64
const MAX_ASSISTANT_EXCERPT_CHARS = 600
const MAX_ERROR_DETAIL_CHARS = 1500

export type NormalizedWorkTurnFailureClass =
  | 'slice_exhausted'
  | 'protocol_or_schema'
  | 'lease_expired'
  | string

export interface WorkTurnHandoffRecord {
  readonly stage: ManagedTicketStageName
  readonly role: string
  readonly attempt: number
  readonly worktree_path: string
  readonly input_commit: string
  readonly head_commit: string
  readonly clean: boolean
  readonly effective_diff_digest: string | null
  readonly error_kind: string
  readonly failure_class: NormalizedWorkTurnFailureClass
  readonly error_detail: string
  readonly repeated_probe: RepeatedProbe | null
  readonly read_files: readonly TurnReadRange[]
  readonly newly_read_files: readonly TurnReadRange[]
  readonly cumulative_read_files: readonly TurnReadRange[]
  readonly command_categories: readonly TurnCommandCategory[]
  readonly tool_call_count: number
  readonly edit_or_write_count: number
  readonly last_assistant_text: string | null
  readonly native_session_ref: string | null
  readonly session_refs_observed: readonly string[]
  readonly session_ref_changed: boolean
  readonly harness_id: string | null
  readonly model: string | null
  readonly checkpoint_digest: string | null
  readonly made_progress: boolean
  readonly failure_fingerprint: string
  readonly consecutive_same_fingerprint: number
  readonly repeated_failure: boolean
  readonly should_resume_session: boolean
}

export interface RepeatedFailureMarker {
  readonly stage: ManagedTicketStageName
  readonly failure_fingerprint: string
  readonly failure_class: NormalizedWorkTurnFailureClass
  readonly consecutive_count: number
  readonly detected_at_attempt: number
  readonly detected_at_generation: number
  readonly error_kind: string
  readonly input_commit: string
  readonly head_commit: string
}

const SLICE_EXHAUSTION_ERRORS = new Set(['RUN_TIMEOUT', 'RUN_TURN_LIMIT', 'RUN_STALLED'])

/** 归一化执行切片与协议失败大类，避免错误码在 TIMEOUT 与 TURN_LIMIT 间切换时被误判为新故障。 */
export function isSliceExhaustionErrorKind(errorKind: string): boolean {
  return SLICE_EXHAUSTION_ERRORS.has(errorKind)
}

export function normalizeWorkTurnFailureClass(errorKind: string): NormalizedWorkTurnFailureClass {
  if (SLICE_EXHAUSTION_ERRORS.has(errorKind)) return 'slice_exhausted'
  if (errorKind === 'PROTOCOL_ERROR' || errorKind === 'SCHEMA_VIOLATION') {
    return 'protocol_or_schema'
  }
  if (errorKind === 'owner lease expired') return 'lease_expired'
  return errorKind.toLowerCase()
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sanitizeWorktreeRelativePath(rawPath: string, worktreePath: string): string {
  const normalized = redactSecretsInText(rawPath).replaceAll('\\', '/').trim()
  if (normalized === '') return ''
  const base = worktreePath.replaceAll('\\', '/').replace(/\/+$/, '')
  if (base !== '' && normalized === base) return '.'
  if (base !== '' && normalized.startsWith(`${base}/`)) {
    return normalized.slice(base.length + 1)
  }
  return normalized
}

function normalizeReadRanges(
  items: readonly TurnReadRange[] | undefined,
  worktreePath: string,
): TurnReadRange[] {
  if (items === undefined || items.length === 0) return []
  const seen = new Set<string>()
  const out: TurnReadRange[] = []
  for (const item of items) {
    const cleanPath = sanitizeWorktreeRelativePath(item.path, worktreePath)
    if (cleanPath === '') continue
    const cleanRange =
      typeof item.range === 'string' && item.range.trim() !== ''
        ? redactSecretsInText(item.range.trim()).slice(0, 120)
        : undefined
    const key = `${cleanPath}\0${cleanRange ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      path: cleanPath,
      ...(cleanRange === undefined ? {} : { range: cleanRange }),
    })
    if (out.length >= MAX_HANDOFF_READ_FILES) break
  }
  return out
}

function readRangeKey(item: TurnReadRange): string {
  return item.range === undefined ? item.path : `${item.path}#${item.range}`
}

function sanitizeTextBlock(
  raw: string | null | undefined,
  worktreePath: string,
  maxChars: number,
): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '') return null
  const base = worktreePath.replace(/\/+$/, '')
  const stripped = base !== '' ? trimmed.split(`${base}/`).join('') : trimmed
  const redacted = redactSecretsInText(stripped)
  return redacted.length <= maxChars ? redacted : redacted.slice(redacted.length - maxChars)
}

function parseReadRangesArray(raw: unknown): TurnReadRange[] {
  if (!Array.isArray(raw)) return []
  const out: TurnReadRange[] = []
  for (const entry of raw) {
    if (!isPlainRecord(entry) || typeof entry.path !== 'string') continue
    out.push({
      path: entry.path,
      ...(typeof entry.range === 'string' && entry.range !== '' ? { range: entry.range } : {}),
    })
  }
  return out
}

/** 从 `managed_ticket_task.handoff` 读取活跃的工作轮次交接事实；结构不完整则返回 null。 */
export function readWorkTurnHandoffFromHandoff(handoff: unknown): WorkTurnHandoffRecord | null {
  if (!isPlainRecord(handoff)) return null
  const raw = handoff.work_turn_handoff
  if (!isPlainRecord(raw)) return null
  if (
    typeof raw.stage !== 'string' ||
    typeof raw.role !== 'string' ||
    typeof raw.attempt !== 'number' ||
    typeof raw.worktree_path !== 'string' ||
    typeof raw.input_commit !== 'string' ||
    typeof raw.head_commit !== 'string' ||
    typeof raw.clean !== 'boolean' ||
    typeof raw.error_kind !== 'string' ||
    typeof raw.failure_class !== 'string' ||
    typeof raw.error_detail !== 'string' ||
    typeof raw.failure_fingerprint !== 'string' ||
    typeof raw.consecutive_same_fingerprint !== 'number'
  ) {
    return null
  }
  return {
    stage: raw.stage as ManagedTicketStageName,
    role: raw.role,
    attempt: raw.attempt,
    worktree_path: raw.worktree_path,
    input_commit: raw.input_commit,
    head_commit: raw.head_commit,
    clean: raw.clean,
    effective_diff_digest:
      typeof raw.effective_diff_digest === 'string' ? raw.effective_diff_digest : null,
    error_kind: raw.error_kind,
    failure_class: raw.failure_class,
    error_detail: raw.error_detail,
    repeated_probe:
      isPlainRecord(raw.repeated_probe) &&
      (raw.repeated_probe.kind === 'workspace_query' ||
        raw.repeated_probe.kind === 'same_read_range') &&
      typeof raw.repeated_probe.turns === 'number'
        ? {
            kind: raw.repeated_probe.kind,
            turns: raw.repeated_probe.turns,
            ...(typeof raw.repeated_probe.elapsed_ms === 'number' &&
            Number.isFinite(raw.repeated_probe.elapsed_ms) &&
            raw.repeated_probe.elapsed_ms >= 0
              ? { elapsed_ms: raw.repeated_probe.elapsed_ms }
              : {}),
          }
        : null,
    read_files: parseReadRangesArray(raw.read_files),
    newly_read_files: parseReadRangesArray(raw.newly_read_files),
    cumulative_read_files: parseReadRangesArray(raw.cumulative_read_files),
    command_categories: Array.isArray(raw.command_categories)
      ? (raw.command_categories.filter((c) => typeof c === 'string') as TurnCommandCategory[])
      : [],
    tool_call_count: typeof raw.tool_call_count === 'number' ? raw.tool_call_count : 0,
    edit_or_write_count: typeof raw.edit_or_write_count === 'number' ? raw.edit_or_write_count : 0,
    last_assistant_text:
      typeof raw.last_assistant_text === 'string' ? raw.last_assistant_text : null,
    native_session_ref: typeof raw.native_session_ref === 'string' ? raw.native_session_ref : null,
    session_refs_observed: Array.isArray(raw.session_refs_observed)
      ? raw.session_refs_observed.filter((s): s is string => typeof s === 'string')
      : [],
    session_ref_changed: raw.session_ref_changed === true,
    harness_id: typeof raw.harness_id === 'string' ? raw.harness_id : null,
    model: typeof raw.model === 'string' ? raw.model : null,
    checkpoint_digest: typeof raw.checkpoint_digest === 'string' ? raw.checkpoint_digest : null,
    made_progress: raw.made_progress === true,
    failure_fingerprint: raw.failure_fingerprint,
    consecutive_same_fingerprint: raw.consecutive_same_fingerprint,
    repeated_failure: raw.repeated_failure === true,
    should_resume_session: raw.should_resume_session === true,
  }
}

export function readRepeatedFailureMarkerFromHandoff(
  handoff: unknown,
): RepeatedFailureMarker | null {
  if (!isPlainRecord(handoff)) return null
  const raw = handoff.repeated_failure
  if (!isPlainRecord(raw)) return null
  if (
    typeof raw.stage !== 'string' ||
    typeof raw.failure_fingerprint !== 'string' ||
    typeof raw.failure_class !== 'string' ||
    typeof raw.consecutive_count !== 'number' ||
    typeof raw.detected_at_attempt !== 'number' ||
    typeof raw.detected_at_generation !== 'number' ||
    typeof raw.error_kind !== 'string' ||
    typeof raw.input_commit !== 'string' ||
    typeof raw.head_commit !== 'string'
  ) {
    return null
  }
  return {
    stage: raw.stage as ManagedTicketStageName,
    failure_fingerprint: raw.failure_fingerprint,
    failure_class: raw.failure_class,
    consecutive_count: raw.consecutive_count,
    detected_at_attempt: raw.detected_at_attempt,
    detected_at_generation: raw.detected_at_generation,
    error_kind: raw.error_kind,
    input_commit: raw.input_commit,
    head_commit: raw.head_commit,
  }
}

export interface BuildWorkTurnHandoffInput {
  readonly prior: WorkTurnHandoffRecord | null
  readonly stage: ManagedTicketStageName
  readonly role: string
  readonly attempt: number
  readonly worktreePath: string
  readonly inputCommit: string
  readonly headCommit: string
  readonly clean: boolean
  readonly effectiveDiffDigest: string | null
  readonly errorKind: string
  readonly errorDetail: string
  readonly provenance?: ManagedExecutionProvenance
  readonly checkpointDigest?: string | null
  readonly fallbackRepeatedProbe?: RepeatedProbe | null
}

/**
 * 构建脱离绝对路径与凭据的阶段交接记录、进展判定、跨错误码稳定故障指纹与会话续用决策。
 */
export function buildWorkTurnHandoff(input: BuildWorkTurnHandoffInput): WorkTurnHandoffRecord {
  const obs: TurnObservation | undefined = input.provenance?.turn_observation
  const repeatedProbe = obs?.repeated_probe ?? input.fallbackRepeatedProbe ?? null
  const readFiles = normalizeReadRanges(obs?.read_files, input.worktreePath)

  const sameBaselinePrior =
    input.prior !== null &&
    input.prior.stage === input.stage &&
    input.prior.input_commit === input.inputCommit
      ? input.prior
      : null

  const priorReadKeys = new Set((sameBaselinePrior?.cumulative_read_files ?? []).map(readRangeKey))
  const newlyReadFiles: TurnReadRange[] = []
  const cumulativeReadFiles: TurnReadRange[] = [...(sameBaselinePrior?.cumulative_read_files ?? [])]
  for (const item of readFiles) {
    const key = readRangeKey(item)
    if (!priorReadKeys.has(key)) {
      priorReadKeys.add(key)
      newlyReadFiles.push(item)
      if (cumulativeReadFiles.length < MAX_HANDOFF_READ_FILES) {
        cumulativeReadFiles.push(item)
      }
    }
  }

  const cumulativeReadKeysSorted = cumulativeReadFiles.map(readRangeKey).sort()
  const cumulativeReadSetDigest = sha256CanonicalJson(cumulativeReadKeysSorted)
  const failureClass = normalizeWorkTurnFailureClass(input.errorKind)

  const gitChanged =
    input.headCommit !== input.inputCommit ||
    (!input.clean && input.effectiveDiffDigest !== sameBaselinePrior?.effective_diff_digest)
  const hasEditActivity = (obs?.edit_or_write_count ?? 0) > 0
  const ranVerificationCommands =
    (obs?.command_categories ?? []).includes('test') ||
    (obs?.command_categories ?? []).includes('build')
  const madeProgress =
    repeatedProbe === null &&
    (gitChanged ||
      newlyReadFiles.length > 0 ||
      hasEditActivity ||
      (sameBaselinePrior === null && ranVerificationCommands))

  // 若已明确命中所谓连续重复探测，不再用额外附带读取掩盖同类空转指纹
  const fingerprintReadDigest = repeatedProbe === null ? cumulativeReadSetDigest : null
  const failureFingerprint = sha256CanonicalJson({
    stage: input.stage,
    failure_class: failureClass,
    input_commit: input.inputCommit,
    head_commit: input.headCommit,
    clean: input.clean,
    effective_diff_digest: input.effectiveDiffDigest,
    cumulative_read_set_digest: fingerprintReadDigest,
    repeated_probe_kind: repeatedProbe?.kind ?? null,
  })

  const consecutiveSameFingerprint =
    sameBaselinePrior !== null &&
    sameBaselinePrior.failure_fingerprint === failureFingerprint &&
    input.headCommit === input.inputCommit
      ? sameBaselinePrior.consecutive_same_fingerprint + 1
      : 1
  const repeatedFailure = consecutiveSameFingerprint >= 2

  const nativeSessionRef = input.provenance?.native_session_ref?.trim() || null
  const shouldResumeSession =
    failureClass === 'slice_exhausted' &&
    madeProgress &&
    !repeatedFailure &&
    repeatedProbe === null &&
    nativeSessionRef !== null

  return {
    stage: input.stage,
    role: input.role,
    attempt: input.attempt,
    worktree_path: input.worktreePath,
    input_commit: input.inputCommit,
    head_commit: input.headCommit,
    clean: input.clean,
    effective_diff_digest: input.effectiveDiffDigest,
    error_kind: input.errorKind,
    failure_class: failureClass,
    error_detail:
      sanitizeTextBlock(input.errorDetail, input.worktreePath, MAX_ERROR_DETAIL_CHARS) ??
      input.errorKind,
    repeated_probe: repeatedProbe,
    read_files: readFiles,
    newly_read_files: newlyReadFiles,
    cumulative_read_files: cumulativeReadFiles,
    command_categories: obs?.command_categories ?? [],
    tool_call_count: obs?.tool_call_count ?? 0,
    edit_or_write_count: obs?.edit_or_write_count ?? 0,
    last_assistant_text: sanitizeTextBlock(
      obs?.last_assistant_text,
      input.worktreePath,
      MAX_ASSISTANT_EXCERPT_CHARS,
    ),
    native_session_ref: nativeSessionRef,
    session_refs_observed: input.provenance?.session_refs_observed ?? [],
    session_ref_changed: input.provenance?.session_ref_changed ?? false,
    harness_id: input.provenance?.harness_id ?? null,
    model: input.provenance?.model ?? null,
    checkpoint_digest: input.checkpointDigest ?? null,
    made_progress: madeProgress,
    failure_fingerprint: failureFingerprint,
    consecutive_same_fingerprint: consecutiveSameFingerprint,
    repeated_failure: repeatedFailure,
    should_resume_session: shouldResumeSession,
  }
}

/**
 * 严格隔离不同阶段与角色的交接上下文：
 * - `verify` 从不接收作者或其它阶段的交接上下文；
 * - `review` 只接收同一输入提交上的同阶段失败交接（且不跨加审独立遍数）；
 * - `execute` 只接收 `execute` 自身的交接。
 */
export function selectScopedWorkTurnHandoff(params: {
  readonly handoff: unknown
  readonly stage: ManagedTicketStageName
  readonly role: string
  readonly worktreePath: string
  readonly inputCommit: string
  readonly elevatedReviewPass?: number
}): WorkTurnHandoffRecord | null {
  if (params.stage !== 'execute' && params.stage !== 'review') return null
  if (params.elevatedReviewPass !== undefined && params.elevatedReviewPass > 1) return null
  const record = readWorkTurnHandoffFromHandoff(params.handoff)
  if (record === null) return null
  if (record.stage !== params.stage) return null
  if (record.role !== params.role) return null
  if (record.worktree_path !== params.worktreePath) return null
  if (params.stage === 'review' && record.input_commit !== params.inputCommit) return null
  return record
}

export function selectSessionRefForResume(params: {
  readonly handoff: unknown
  readonly stage: ManagedTicketStageName
  readonly role: string
  readonly worktreePath: string
  readonly inputCommit: string
  readonly harnessId?: string
  readonly elevatedReviewPass?: number
}): string | undefined {
  const scoped = selectScopedWorkTurnHandoff(params)
  if (scoped === null || !scoped.should_resume_session || scoped.native_session_ref === null) {
    return undefined
  }
  if (
    params.harnessId !== undefined &&
    scoped.harness_id !== null &&
    scoped.harness_id !== params.harnessId
  ) {
    return undefined
  }
  return scoped.native_session_ref
}
