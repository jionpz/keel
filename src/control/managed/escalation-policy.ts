/**
 * 人工请求结构化归因、有界再评估与非业务故障退出纯策略（#374）。
 *
 * 约束：
 *   - 100% 纯模块：禁止引入 Node I/O、数据库或环境读取；
 *   - 归因严格依据结构化请求元数据、风险等级、已验证事实与统一 DelegationPolicy，
 *     绝不依赖错误文本正则或模型主观信心；
 *   - 绝不覆写已确认的人工裁决、绝不绕过显式暂停/撤销/保护路径/真实业务取舍。
 */

import type {
  DecisionRequest,
  DecisionResolution,
  DelegationPolicyVersion,
  ProjectDecision,
  TianwenProposal,
} from '../../generated/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { objectRecord as asObject } from '../../shared/json-record.js'
import {
  type AutonomyPreset,
  type ElevatedReviewMode,
  effectiveProtectedPaths,
  evaluateMergeGovernance,
  HIGH_AUTONOMY_SENSITIVE_CODE_PATHS,
  matchesProtectedPath,
  type RepoElevatedReviewPolicy,
} from '../../shared/redline-policy.js'
import { resolveAutonomyRuntimeCapabilities } from './autonomy-runtime.js'
import { evaluateApplicableProjectDecisions } from './decision-applicability.js'
import { isManualPauseError } from './liveness-policy.js'

export const MAX_HUMAN_REEVALS_PER_REQUEST = 3
export const MAX_MERGE_MISSING_FACT_RECHECKS = 2
export const MAX_DETERMINISTIC_FACT_RECHECKS_PER_REQUEST = 10
export const MIN_DETERMINISTIC_FACT_RECHECK_INTERVAL_MS = 60_000
export const DEFAULT_NON_BUSINESS_COOLDOWN_MS = 5 * 60 * 1000
export const MAX_NON_BUSINESS_COOLDOWN_RETRIES = 2
export const SCOPE_FOLLOWUP_ERROR_PREFIX = 'SCOPE_FOLLOWUP_WORKFLOW:'

export type EscalationAttributionClass =
  | 'real_business_tradeoff'
  | 'missing_or_denied_authority'
  | 'explicit_operator_pause'
  | 'mechanically_recoverable_fault'
  | 'delegatable_within_policy'
  | 'transient_resource_unavailable'
  | 'no_feasible_path'

export type EscalationRecommendedExit =
  | 'keep_waiting_human'
  | 'fulfill_project_decision'
  | 'reevaluate_with_tianwen'
  | 'requeue_merge_gate'
  | 'reobserve_merge_checks'
  | 'requeue_elevated_review'
  | 'resume_technical_recovery'
  | 'auto_expand_generated_scope'
  | 'refresh_scope_expansion_options'
  | 'propose_repo_scope_followup'
  | 'cooldown_pause'
  | 'terminate_failed'

export interface HumanEscalationReevalState {
  readonly request_id: string
  readonly last_evaluated_revision: number
  readonly repo_config_tag: string
  readonly policy_epoch_tag: string
  readonly fact_epoch_tag: string
  readonly sql_epoch_tag?: string
  readonly reeval_count: number
  readonly last_evaluated_at: string
  readonly recheck_after: string | null
  readonly last_attribution: EscalationAttributionClass
  readonly last_owner_only: boolean
  readonly last_reason: string
  readonly deterministic_recheck_count?: number
  readonly last_deterministic_recheck_at?: string | null
  readonly seen_fact_fingerprints?: readonly string[]
}

export interface NonBusinessExitMetadata {
  readonly attribution: 'transient_resource_unavailable' | 'no_feasible_path'
  readonly code: string
  readonly reason: string
  readonly retry_condition: string
  readonly next_retry_at: string | null
  readonly cooldown_attempts: number
  readonly exited_at: string
  readonly missing_facts?: readonly string[]
  readonly blocked_sql_epoch_tag?: string | null
}

export interface ParallelTaskScope {
  readonly taskId: string
  readonly ticketId: string
  readonly scopePaths: readonly string[]
}

export interface ParallelScopeConflict {
  readonly taskId: string
  readonly ticketId: string
  readonly candidatePath: string
  readonly conflictingScope: string
}

export interface RequestPolicyCoverage {
  readonly hasDeny: boolean
  readonly hasOwnerRequired: boolean
  readonly hasDelegatedCoverage: boolean
  readonly hasLiteralDecisionCoverage: boolean
  readonly hasDeterministicDecisionCoverage: boolean
  readonly hasRevokedPolicy: boolean
  readonly matchedPolicyIds: readonly string[]
  readonly deniedReasons: readonly string[]
  readonly ownerRequiredReasons: readonly string[]
}

export type MergeMissingFactKind =
  | 'repo_binding'
  | 'bound_head_sha'
  | 'worktree_or_diff'
  | 'ready_checks'

export interface MergeGovernanceReevalFacts {
  readonly changedFiles: readonly string[]
  readonly hasReadyChecks: boolean
  readonly hasQualifyingElevatedReview: boolean
  readonly hadTransientElevatedUnavailable: boolean
  readonly hasMergePolicyAuthority: boolean
  readonly factsComplete?: boolean
  readonly missingFacts?: readonly MergeMissingFactKind[]
  readonly canObserveCurrentHeadChecks?: boolean
  readonly missingFactRecheckCount?: number
  readonly headChangedDuringWait?: boolean
}

export interface ScopeExpansionReevalFacts {
  readonly isScopeExpansion: boolean
  readonly requestedPaths: readonly string[]
  readonly workflowScopePaths: readonly string[]
  readonly ownerCeilingPaths?: readonly string[]
  readonly repoDefaultScopePaths: readonly string[] | null
  readonly parallelConflicts: readonly ParallelScopeConflict[]
  readonly hasSiblingNodeScopeConflict?: boolean
}

const DETERMINISTIC_GENERATED_DIR_OR_FILE_RE =
  /(?:^|\/)(?:generated|__generated__|gen)\/|\.(?:gen|generated)\.[A-Za-z0-9]+$|(?:^|\/)openapi(?:\.[A-Za-z0-9_-]+)?\.(?:json|ya?ml)$|(?:^|\/)schema(?:\.[A-Za-z0-9_-]+)?\.(?:graphql|gql|json)$|(?:^|\/)(?:routeTree\.gen\.ts|database\.types\.ts)$/i

const DETERMINISTIC_LOCKFILE_RE =
  /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|Cargo\.lock|go\.sum|uv\.lock|poetry\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|pubspec\.lock|mix\.lock)$/

/**
 * 识别确定性同步生成产物或包管理锁文件（#721-13）：
 * 当并行兄弟票写冲突已清零、路径位于工作流天花板内且未触碰红线/敏感路径时，允许自动解锁扩圈。
 */
export function isDeterministicGeneratedOrLockPath(filePath: string): boolean {
  const clean = filePath
    .trim()
    .replace(/^\.\//, '')
    .replace(/^\/+|\/+$/g, '')
  if (clean === '' || clean === '*') return false
  return DETERMINISTIC_GENERATED_DIR_OR_FILE_RE.test(clean) || DETERMINISTIC_LOCKFILE_RE.test(clean)
}

export interface EscalationAttributionFacts {
  readonly projectId: string
  readonly repoAutonomyPreset: AutonomyPreset
  readonly repoProtectedPaths: readonly string[] | null
  readonly repoMaxAutoMergeFiles: number
  readonly repoElevatedReview: RepoElevatedReviewPolicy
  readonly lastErrorCode: string | null
  readonly lastError: string | null
  readonly hasManualPauseEvent: boolean
  readonly hasHumanConfirmedResolution: boolean
  readonly request: DecisionRequest
  readonly latestResolution: DecisionResolution | null
  readonly latestProposal: TianwenProposal | null
  readonly activePolicies: readonly DelegationPolicyVersion[]
  readonly allPolicies: readonly DelegationPolicyVersion[]
  readonly activeDecisions: readonly ProjectDecision[]
  readonly mergeGovernance: MergeGovernanceReevalFacts | null
  readonly scopeExpansion: ScopeExpansionReevalFacts | null
  readonly authValidForChecks: boolean | null
  readonly headDriftReason: string | null
  readonly nowIso: string
  readonly nonBusinessCooldownAttempts?: number
  readonly executeCheckpoint?: {
    readonly verified: boolean
    readonly commitCount: number
    readonly headCommit: string
    readonly digest: string
  } | null
  readonly gitMergeProofReady?: boolean
  readonly runtimeCapabilityChanged?: boolean
}

export interface EscalationAttributionResult {
  readonly attribution: EscalationAttributionClass
  readonly ownerOnly: boolean
  readonly reevaluatable: boolean
  readonly recommendedExit: EscalationRecommendedExit
  readonly ownerOnlyReason: string
  readonly recheckAfter: string | null
  readonly evidenceSummary: readonly string[]
}

const REVERSIBILITY_RANK = {
  reversible: 0,
  partially_reversible: 1,
  irreversible: 2,
} as const

const SECURITY_HEAD_DRIFT_REASONS = new Set([
  'UNTRUSTED_COMMIT_SOURCE',
  'SCOPE_VIOLATION',
  'PROTECTED_PATH_TOUCHED',
  'EVIL_MERGE',
  'NON_FAST_FORWARD',
  'AUTHORIZATION_CHANGED',
])

const PLATFORM_OR_TECHNICAL_GATE_ERROR_CODES = new Set([
  'STAGE_GATE_FAILED',
  'STALE_EVIDENCE',
  'VERIFICATION_FAILED',
  'VERIFICATION_EVIDENCE_MISSING',
  'REVIEW_EVIDENCE_MISSING',
  'REVIEW_FINDINGS_OPEN',
  'PROTOCOL_ERROR',
  'SCHEMA_VIOLATION',
  'WORKTREE_DRIFT',
  'WORKTREE_DIRTY',
  'WORKSPACE_ERROR',
  'COMMIT_POLICY_VIOLATION',
  'REWORK_LIMIT',
  'CI_REWORK_LIMIT',
  'CHECK_RED',
  'CHECK_TIMEOUT',
  'CHECK_NOT_TRIGGERED',
  'PR_CHECKS_FAILED',
  'PR_READY_STALLED',
  'RUN_TIMEOUT',
  'RUN_STALLED',
  'HARNESS_UNAVAILABLE',
  'ATTEMPT_LIMIT_REACHED',
  'OBLIGATION_UNSATISFIED',
  'UNCOVERED_OBLIGATIONS',
])

/**
 * 确定性判定升级场景是否属于平台阶段门禁、需求义务分派/核验或 CI 检查技术阻塞（非真实业务取舍），
 * 确保跨子票归因与菜单合成一致，不因模型在 `owner_escalation` / `missing_authority` 的措辞差异而漂移。
 */
export function isPlatformGateOrTechnicalFaultContext(input: {
  readonly lastErrorCode?: string | null | undefined
  readonly lastError?: string | null | undefined
  readonly actionCategory?: string | null | undefined
  readonly decisionKey?: string | null | undefined
  readonly reversibility?: string | null | undefined
}): boolean {
  if (input.reversibility === 'irreversible') return false
  const cat = (input.actionCategory ?? '').trim()
  if (
    cat === 'business_tradeoff' ||
    cat === 'merge_pr.redline' ||
    cat === 'merge_pr.elevated_review' ||
    cat === 'merge_pr.review_rework_limit' ||
    cat === 'merge_pr.commit_policy'
  ) {
    return false
  }
  const code = (input.lastErrorCode ?? '').trim().toUpperCase()
  if (
    code === 'MUST_STOP' ||
    code === 'UNAUTHORIZED_ACTION' ||
    code === 'AUTHORIZATION_UNAVAILABLE'
  ) {
    return false
  }
  if (code !== '' && PLATFORM_OR_TECHNICAL_GATE_ERROR_CODES.has(code)) {
    return true
  }
  if (
    cat === 'ticket.gate.technical_recovery' ||
    cat === 'check_reobservation' ||
    cat === 'ci_check_reobservation' ||
    cat.startsWith('ticket.check.') ||
    cat.startsWith('ticket.ci.') ||
    cat.startsWith('ticket.verify.') ||
    cat.startsWith('ticket.worktree.') ||
    cat.startsWith('ticket.gate.')
  ) {
    return true
  }
  const errText = (input.lastError ?? '').trim()
  if (
    errText !== '' &&
    (/(?:^|[\s:;])(?:STAGE_GATE_FAILED|STALE_EVIDENCE|VERIFICATION_FAILED|REVIEW_FINDINGS_OPEN|OBLIGATION_UNSATISFIED|UNCOVERED_OBLIGATIONS|CHECK_RED|CHECK_TIMEOUT|CHECK_NOT_TRIGGERED|PR_CHECKS_FAILED)\b/i.test(
      errText,
    ) ||
      ((cat === 'supervisor_recovery' || cat.startsWith('owner_') || cat === '') &&
        /(?:需求义务|验收义务|未分派.*义务|错派.*义务|交付物缺失|阶段门禁|required\s+checks?)/i.test(
          errText,
        )))
  ) {
    return true
  }
  return false
}

const SCOPE_EXPANSION_CATEGORY_RE = /(?:^|[._:/-])scope[._:/-]?expan/i

function parseMs(value: string | undefined | null): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function isRecordActiveAt(
  validFrom: string,
  validUntil: string | undefined,
  revokedAt: string | undefined,
  supersededBy: string | undefined,
  nowMs: number,
): boolean {
  const from = parseMs(validFrom)
  if (from === null || from > nowMs || revokedAt !== undefined || supersededBy !== undefined) {
    return false
  }
  if (validUntil === undefined) return true
  const until = parseMs(validUntil)
  return until !== null && nowMs < until
}

function fieldMatches(values: readonly string[], target: string): boolean {
  return values.includes('*') || values.includes(target)
}

function selectorMatches(selector: string, resource: string): boolean {
  if (selector === '*') return true
  if (!selector.includes('*')) return selector.length > 0 && selector === resource
  if (selector.endsWith('*') && !selector.slice(0, -1).includes('*')) {
    return resource.startsWith(selector.slice(0, -1))
  }
  return false
}

function resourcesMatch(selectors: readonly string[], resources: readonly string[]): boolean {
  return (
    resources.length > 0 &&
    resources.every((resource) => selectors.some((selector) => selectorMatches(selector, resource)))
  )
}

function policyRuleMatchesRequest(
  rule: DelegationPolicyVersion['rules'][number],
  request: DecisionRequest,
): boolean {
  return (
    fieldMatches(rule.decision_kinds, request.kind) &&
    fieldMatches(rule.actions, request.action_category) &&
    fieldMatches(rule.environments, request.impact.environment) &&
    REVERSIBILITY_RANK[request.impact.reversibility] <= REVERSIBILITY_RANK[rule.reversibility] &&
    resourcesMatch(rule.resource_selectors, request.impact.affected_resources) &&
    rule.impact_limits.environments.includes(request.impact.environment) &&
    rule.impact_limits.reversibilities.includes(request.impact.reversibility) &&
    (rule.impact_limits.max_affected_resources === undefined ||
      request.impact.affected_resources.length <= rule.impact_limits.max_affected_resources)
  )
}

function exactApprovalRule(rule: DelegationPolicyVersion['rules'][number]): boolean {
  const exact = (values: readonly string[]) => values.every((value) => !value.includes('*'))
  return (
    exact(rule.decision_kinds) &&
    exact(rule.actions) &&
    exact(rule.resource_selectors) &&
    exact(rule.environments)
  )
}

function addCooldownIso(nowIso: string, deltaMs: number): string {
  const base = parseMs(nowIso) ?? 0
  return new Date(base + deltaMs).toISOString()
}

export function pureScopeAllows(scope: string, targetPath: string): boolean {
  return scope === '*' || targetPath === scope || targetPath.startsWith(`${scope}/`)
}

export function scopePathsOverlap(left: string, right: string): boolean {
  return pureScopeAllows(left, right) || pureScopeAllows(right, left)
}

export function findParallelScopeConflicts(
  candidatePaths: readonly string[],
  activeOthers: readonly ParallelTaskScope[],
): readonly ParallelScopeConflict[] {
  const conflicts: ParallelScopeConflict[] = []
  const seen = new Set<string>()
  for (const candidatePath of candidatePaths) {
    for (const other of activeOthers) {
      for (const conflictingScope of other.scopePaths) {
        if (scopePathsOverlap(candidatePath, conflictingScope)) {
          const key = `${other.taskId}|${candidatePath}|${conflictingScope}`
          if (!seen.has(key)) {
            seen.add(key)
            conflicts.push({
              taskId: other.taskId,
              ticketId: other.ticketId,
              candidatePath,
              conflictingScope,
            })
          }
        }
      }
    }
  }
  return conflicts
}

export function readHumanReevalState(handoff: unknown): HumanEscalationReevalState | null {
  const root = asObject(handoff)
  const sup = asObject(root?.supervision)
  const raw = asObject(sup?.human_reeval)
  if (raw === null || typeof raw.request_id !== 'string') return null
  const count =
    typeof raw.reeval_count === 'number' && Number.isFinite(raw.reeval_count)
      ? Math.max(0, Math.trunc(raw.reeval_count))
      : 0
  return {
    request_id: raw.request_id,
    last_evaluated_revision:
      typeof raw.last_evaluated_revision === 'number' ? raw.last_evaluated_revision : 1,
    repo_config_tag: typeof raw.repo_config_tag === 'string' ? raw.repo_config_tag : '',
    policy_epoch_tag: typeof raw.policy_epoch_tag === 'string' ? raw.policy_epoch_tag : '',
    fact_epoch_tag: typeof raw.fact_epoch_tag === 'string' ? raw.fact_epoch_tag : '',
    reeval_count: count,
    last_evaluated_at:
      typeof raw.last_evaluated_at === 'string'
        ? raw.last_evaluated_at
        : '1970-01-01T00:00:00.000Z',
    recheck_after: typeof raw.recheck_after === 'string' ? raw.recheck_after : null,
    last_attribution:
      typeof raw.last_attribution === 'string'
        ? (raw.last_attribution as EscalationAttributionClass)
        : 'missing_or_denied_authority',
    last_owner_only: raw.last_owner_only === true,
    last_reason: typeof raw.last_reason === 'string' ? raw.last_reason : '',
    ...(typeof raw.deterministic_recheck_count === 'number' &&
    Number.isFinite(raw.deterministic_recheck_count)
      ? { deterministic_recheck_count: Math.max(0, Math.trunc(raw.deterministic_recheck_count)) }
      : {}),
    ...(typeof raw.last_deterministic_recheck_at === 'string' ||
    raw.last_deterministic_recheck_at === null
      ? { last_deterministic_recheck_at: raw.last_deterministic_recheck_at }
      : {}),
    ...(Array.isArray(raw.seen_fact_fingerprints)
      ? {
          seen_fact_fingerprints: raw.seen_fact_fingerprints.filter(
            (item): item is string => typeof item === 'string',
          ),
        }
      : {}),
  }
}

function isFutureIsoTimestamp(value: unknown, nowMs: number): boolean {
  if (typeof value !== 'string') return false
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && Number.isFinite(nowMs) && parsed > nowMs
}

/** 只读取当前冷却时刻；旧记录缺少其他元数据时也不判为已经到期。 */
export function hasFutureNonBusinessRetry(handoff: unknown, now: string): boolean {
  const sup = asObject(asObject(handoff)?.supervision)
  return isFutureIsoTimestamp(asObject(sup?.non_business_exit)?.next_retry_at, Date.parse(now))
}

/**
 * 统一判定 `PAUSED` 任务是否仍处于未到期的技术退避/冷却窗口（与 `supervisor-scanner.ts` SQL 下推保持同源）：
 * - `supervision.non_business_exit.next_retry_at`：通用非业务退出退避；
 * - `supervision.adaptive_cooldown.next_retry_at`：严格绑定 `ADAPTIVE_RESCUE_COOLDOWN:` 前缀；
 * - `pr_ready_stalled.next_retry_at`：严格绑定 `PR_READY_STALLED:` 前缀；
 * - `merge_sync_recovery.next_check_at`：严格绑定 `MERGE_SYNC_OSCILLATION:` / `MERGE_SYNC_LIMIT:` 前缀。
 *
 * 按当前 `last_error` 前缀绑定可防止历史残留的冷却字段误屏蔽后续其他故障。
 */
export function hasFutureTechnicalPauseCooldown(
  handoff: unknown,
  lastError: string | null | undefined,
  now: string,
): boolean {
  const nowMs = Date.parse(now)
  if (!Number.isFinite(nowMs)) return false
  const root = asObject(handoff)
  if (root === null) return false
  const sup = asObject(root.supervision)
  if (isFutureIsoTimestamp(asObject(sup?.non_business_exit)?.next_retry_at, nowMs)) {
    return true
  }
  if (isFutureIsoTimestamp(asObject(sup?.technical_rejection)?.next_retry_at, nowMs)) {
    return true
  }
  const errText = lastError ?? ''
  if (
    errText.startsWith('ADAPTIVE_RESCUE_COOLDOWN:') &&
    isFutureIsoTimestamp(asObject(sup?.adaptive_cooldown)?.next_retry_at, nowMs)
  ) {
    return true
  }
  if (
    errText.startsWith('PR_READY_STALLED:') &&
    isFutureIsoTimestamp(asObject(root.pr_ready_stalled)?.next_retry_at, nowMs)
  ) {
    return true
  }
  if (
    (errText.startsWith('MERGE_SYNC_OSCILLATION:') || errText.startsWith('MERGE_SYNC_LIMIT:')) &&
    isFutureIsoTimestamp(asObject(root.merge_sync_recovery)?.next_check_at, nowMs)
  ) {
    return true
  }
  return false
}

export function readNonBusinessExitState(handoff: unknown): NonBusinessExitMetadata | null {
  const root = asObject(handoff)
  const sup = asObject(root?.supervision)
  const raw = asObject(sup?.non_business_exit)
  if (raw === null || typeof raw.code !== 'string' || typeof raw.reason !== 'string') return null
  const missingFacts = Array.isArray(raw.missing_facts)
    ? raw.missing_facts.filter((item): item is string => typeof item === 'string')
    : undefined
  const hasBlockedSqlEpochTag =
    'blocked_sql_epoch_tag' in raw &&
    (typeof raw.blocked_sql_epoch_tag === 'string' || raw.blocked_sql_epoch_tag === null)
  return {
    attribution:
      raw.attribution === 'transient_resource_unavailable'
        ? 'transient_resource_unavailable'
        : 'no_feasible_path',
    code: raw.code,
    reason: raw.reason,
    retry_condition: typeof raw.retry_condition === 'string' ? raw.retry_condition : '',
    next_retry_at: typeof raw.next_retry_at === 'string' ? raw.next_retry_at : null,
    cooldown_attempts:
      typeof raw.cooldown_attempts === 'number' && Number.isFinite(raw.cooldown_attempts)
        ? Math.max(0, Math.trunc(raw.cooldown_attempts))
        : 0,
    exited_at: typeof raw.exited_at === 'string' ? raw.exited_at : '',
    ...(missingFacts === undefined ? {} : { missing_facts: missingFacts }),
    ...(hasBlockedSqlEpochTag
      ? { blocked_sql_epoch_tag: raw.blocked_sql_epoch_tag as string | null }
      : {}),
  }
}

export function computeRepoConfigTag(repo: {
  readonly autonomy_preset: AutonomyPreset
  readonly protected_paths: readonly string[] | null
  readonly max_auto_merge_files: number
  readonly elevated_review: ElevatedReviewMode
  readonly elevated_paths: readonly string[] | null
  readonly elevated_review_profile: string | null
  readonly elevated_review_passes: number
  readonly default_scope_paths: readonly string[] | null
}): string {
  return sha256CanonicalJson({
    autonomy_preset: repo.autonomy_preset,
    protected_paths: repo.protected_paths,
    max_auto_merge_files: repo.max_auto_merge_files,
    elevated_review: repo.elevated_review,
    elevated_paths: repo.elevated_paths,
    elevated_review_profile: repo.elevated_review_profile,
    elevated_review_passes: repo.elevated_review_passes,
    default_scope_paths: repo.default_scope_paths,
  })
}

export function computePolicyEpochTag(
  policies: readonly DelegationPolicyVersion[],
  decisions: readonly ProjectDecision[],
): string {
  return sha256CanonicalJson({
    policies: policies
      .map((p) => ({
        id: p.id,
        version: p.version,
        revoked_at: p.revoked_at ?? null,
        superseded_by: p.superseded_by ?? null,
        valid_until: p.valid_until ?? null,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    decisions: decisions
      .map((d) => ({
        id: d.id,
        version: d.version,
        revoked_at: d.revoked_at ?? null,
        superseded_by: d.superseded_by ?? null,
        valid_until: d.valid_until ?? null,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  })
}

export function computeFactEpochTag(facts: {
  readonly controlGeneration: number
  readonly prHeadSha: string | null
  readonly checkTargetStatus: string | null
  /** 仅作调用方兼容保留，不参与实质事实摘要计算（避免无结论变化的轮询时间戳抖动）。 */
  readonly checkUpdatedAt?: string | null
  readonly qualifyingReviewHead: string | null
  readonly elevatedReviewProfile: string | null
  readonly elevatedReviewUnavailable: boolean
  readonly runtimeVersion?: string | null
  readonly gitCapabilityFingerprint?: string | null
  readonly checkpointDigest?: string | null
  readonly checkpointProvenanceStatus?: string | null
  readonly prBaseSha?: string | null
  readonly checkConclusionDigest?: string | null
  /** 并行写冲突摘要（#721-13）：冲突兄弟票完工后签名变化，立即触发 WAITING_HUMAN 扩圈重评。 */
  readonly parallelConflictsSignature?: string | null
}): string {
  return sha256CanonicalJson({
    controlGeneration: facts.controlGeneration,
    prHeadSha: facts.prHeadSha,
    checkTargetStatus: facts.checkTargetStatus,
    qualifyingReviewHead: facts.qualifyingReviewHead,
    elevatedReviewProfile: facts.elevatedReviewProfile,
    elevatedReviewUnavailable: facts.elevatedReviewUnavailable,
    runtimeVersion: facts.runtimeVersion ?? null,
    gitCapabilityFingerprint: facts.gitCapabilityFingerprint ?? null,
    checkpointDigest: facts.checkpointDigest ?? null,
    checkpointProvenanceStatus: facts.checkpointProvenanceStatus ?? null,
    prBaseSha: facts.prBaseSha ?? null,
    checkConclusionDigest: facts.checkConclusionDigest ?? null,
    ...(facts.parallelConflictsSignature === undefined || facts.parallelConflictsSignature === null
      ? {}
      : { parallelConflictsSignature: facts.parallelConflictsSignature }),
  })
}

export function evaluateRequestPolicyCoverage(
  request: DecisionRequest,
  allPolicies: readonly DelegationPolicyVersion[],
  activeDecisions: readonly ProjectDecision[],
  nowIso: string,
): RequestPolicyCoverage {
  const nowMs = parseMs(nowIso) ?? 0
  const activePolicies = allPolicies.filter(
    (p) =>
      p.project_id === request.project_id &&
      p.approved_by_owner.trim() !== '' &&
      isRecordActiveAt(p.valid_from, p.valid_until, p.revoked_at, p.superseded_by, nowMs),
  )
  const hasRevokedPolicy = allPolicies.some(
    (p) => p.project_id === request.project_id && p.revoked_at !== undefined,
  )

  const applicableDecision = evaluateApplicableProjectDecisions(request, activeDecisions, nowMs)
  const matchingLiteralDecision = applicableDecision.status === 'unique_select'

  let hasDeny = false
  let hasOwnerRequired = false
  let hasDelegatedCoverage = false
  const matchedPolicyIds: string[] = []
  const deniedReasons: string[] = []
  const ownerRequiredReasons: string[] = []

  const isApproval = request.kind === 'approval'
  const isScopeExpansion =
    request.constraints.some((c) => c.startsWith('scope_expansion:')) ||
    SCOPE_EXPANSION_CATEGORY_RE.test(request.action_category) ||
    SCOPE_EXPANSION_CATEGORY_RE.test(request.decision_key)

  for (const policy of activePolicies) {
    const matchedRules = policy.rules.filter((rule) => policyRuleMatchesRequest(rule, request))
    if (matchedRules.length === 0) continue
    matchedPolicyIds.push(`${policy.policy_id}@v${policy.version}`)
    for (const rule of matchedRules) {
      if (rule.mode === 'deny') {
        hasDeny = true
        deniedReasons.push(`策略 ${policy.policy_id}@v${policy.version} 规则 ${rule.id} 明确禁止`)
      } else if (rule.mode === 'owner_required') {
        hasOwnerRequired = true
        ownerRequiredReasons.push(
          `策略 ${policy.policy_id}@v${policy.version} 规则 ${rule.id} 要求所有者决定`,
        )
      } else {
        const approvalOk = !isApproval || exactApprovalRule(rule)
        const scopeOk =
          !isScopeExpansion ||
          rule.resource_selectors.every((s) => s.startsWith('scope:') && s.length > 6)
        if (approvalOk && scopeOk) {
          hasDelegatedCoverage = true
        }
      }
    }
  }

  return {
    hasDeny,
    hasOwnerRequired,
    hasDelegatedCoverage: !hasDeny && !hasOwnerRequired && hasDelegatedCoverage,
    hasLiteralDecisionCoverage: matchingLiteralDecision,
    hasDeterministicDecisionCoverage:
      !hasDeny && !hasOwnerRequired && !isApproval && !isScopeExpansion && matchingLiteralDecision,
    hasRevokedPolicy,
    matchedPolicyIds,
    deniedReasons,
    ownerRequiredReasons,
  }
}

/**
 * 判断处于 WAITING_HUMAN 的请求是否具备高自治自动委托策略覆盖（用于 merge_pr.redline / elevated 等评估）。
 */
export function hasActiveDelegatedMergeAuthority(
  policies: readonly DelegationPolicyVersion[],
  projectId: string,
  remoteUrl: string,
  defaultBranch: string,
  nowIso: string,
): boolean {
  const nowMs = parseMs(nowIso) ?? 0
  const active = policies.filter(
    (p) =>
      p.project_id === projectId &&
      p.approved_by_owner.trim() !== '' &&
      isRecordActiveAt(p.valid_from, p.valid_until, p.revoked_at, p.superseded_by, nowMs),
  )
  let hasDenyOrOwner = false
  let hasDelegated = false
  for (const policy of active) {
    for (const rule of policy.rules) {
      const actionMatch = rule.actions.includes('merge_pr')
      const envMatch =
        rule.environments.includes('production') &&
        rule.impact_limits.environments.includes('production')
      const selectorMatch =
        rule.resource_selectors.includes(remoteUrl) &&
        rule.resource_selectors.includes(`base:${defaultBranch}`)
      if (!actionMatch || !envMatch || !selectorMatch) continue
      if (rule.mode === 'deny' || rule.mode === 'owner_required') {
        hasDenyOrOwner = true
      } else if (
        rule.mode === 'delegated' &&
        rule.actions.every((a) => !a.includes('*')) &&
        rule.resource_selectors.every((s) => !s.includes('*')) &&
        rule.environments.every((e) => !e.includes('*')) &&
        rule.decision_kinds.every((k) => !k.includes('*'))
      ) {
        hasDelegated = true
      }
    }
  }
  return !hasDenyOrOwner && hasDelegated
}

/** 校验候选路径列表是否已在有效且未撤销的 `DelegationPolicy` 中获明确 `scope:` 委托授权。 */
export function hasDelegatedScopeExpansionAuthority(
  projectId: string,
  candidatePaths: readonly string[],
  now: string,
  policies: readonly DelegationPolicyVersion[],
): boolean {
  if (candidatePaths.length === 0) return false
  const nowMs = parseMs(now)
  if (nowMs === null) return false
  const resources = candidatePaths.map((path) => `scope:${path}`)

  const activePolicies = policies.filter(
    (policy) =>
      policy.project_id === projectId &&
      policy.approved_by_owner.trim() !== '' &&
      isRecordActiveAt(
        policy.valid_from,
        policy.valid_until,
        policy.revoked_at,
        policy.superseded_by,
        nowMs,
      ),
  )

  // deny > owner_required > delegated：任意一条阻断/人工审批规则命中任一候选路径即一票否决，不受 max_affected_resources 或可逆性门槛削弱
  const hasRestrictiveVeto = activePolicies.some((policy) =>
    policy.rules.some((rule) => {
      if (rule.mode !== 'deny' && rule.mode !== 'owner_required') return false
      const kindMatches =
        rule.decision_kinds.includes('*') ||
        rule.decision_kinds.includes('design') ||
        rule.decision_kinds.includes('recovery') ||
        rule.decision_kinds.includes('clarification') ||
        rule.decision_kinds.includes('preference')
      const actionMatches =
        rule.actions.includes('*') ||
        rule.actions.includes('scope_expansion') ||
        rule.actions.includes('workflow_scope_expansion')
      const envMatches = rule.environments.includes('*') || rule.environments.includes('local')
      const anyResourceMatches = resources.some((resource) =>
        rule.resource_selectors.some((selector) => selectorMatches(selector, resource)),
      )
      return kindMatches && actionMatches && envMatches && anyResourceMatches
    }),
  )
  if (hasRestrictiveVeto) return false

  const matchingDelegated = activePolicies.flatMap((policy) =>
    policy.rules.filter((rule) => {
      if (rule.mode !== 'delegated') return false
      const kindMatches =
        rule.decision_kinds.includes('*') || rule.decision_kinds.includes('design')
      const envMatches =
        (rule.environments.includes('*') || rule.environments.includes('local')) &&
        rule.impact_limits.environments.includes('local')
      const revAllowed =
        REVERSIBILITY_RANK.partially_reversible <= REVERSIBILITY_RANK[rule.reversibility] &&
        rule.impact_limits.reversibilities.includes('partially_reversible')
      const withinResourceLimit =
        rule.impact_limits.max_affected_resources === undefined ||
        resources.length <= rule.impact_limits.max_affected_resources
      const allResourcesMatch = resources.every((resource) =>
        rule.resource_selectors.some((selector) => selectorMatches(selector, resource)),
      )
      return kindMatches && envMatches && revAllowed && withinResourceLimit && allResourcesMatch
    }),
  )

  return matchingDelegated.some((rule) =>
    rule.resource_selectors.every(
      (selector) => selector.startsWith('scope:') && selector.length > 6,
    ),
  )
}

function isPolicyAbsenceMissingAuthorityOnly(
  request: DecisionRequest,
  proposal: TianwenProposal | null,
  policyCoverage: RequestPolicyCoverage,
): boolean {
  if (proposal === null) return false
  if (proposal.unresolved_conflicts.length > 0) return false
  if (request.kind === 'approval' && request.impact.environment === 'production') return false
  if (request.action_category === 'business_tradeoff') return false
  if (proposal.supervision_plan?.fault_class === 'business_or_redline_stop') return false
  // 若旧提案因当时无 DelegationPolicy 而记录了 missing_authority，且当前已经有有效委托规则覆盖（非 deny / owner_required），
  // 但如果 proposal 本身明确涉及业务/产品裁决或缺失关键需求信息，不盲目视为纯策略缺失。
  return (
    proposal.missing_authority.length > 0 &&
    policyCoverage.hasDelegatedCoverage &&
    request.missing_information.length === 0
  )
}

/**
 * 严格基于结构化风险、事实与策略对人工等待进行 7 类归因。
 */
export function attributeEscalation(
  facts: EscalationAttributionFacts,
): EscalationAttributionResult {
  const { request, latestProposal, latestResolution } = facts
  const evidenceSummary: string[] = [
    `action_category=${request.action_category}`,
    `kind=${request.kind}`,
    `environment=${request.impact.environment}`,
    `reversibility=${request.impact.reversibility}`,
    `autonomy_preset=${facts.repoAutonomyPreset}`,
  ]
  if (facts.lastErrorCode !== null) {
    evidenceSummary.push(`last_error_code=${facts.lastErrorCode}`)
  }

  // 1. 已有显式人工裁决（human_confirmed），绝不覆写
  if (facts.hasHumanConfirmedResolution || latestResolution?.disposition === 'human_confirmed') {
    return {
      attribution: 'real_business_tradeoff',
      ownerOnly: true,
      reevaluatable: false,
      recommendedExit: 'keep_waiting_human',
      ownerOnlyReason: '操作员已做出明确人工裁决（human_confirmed），控制面绝不自动覆写。',
      recheckAfter: null,
      evidenceSummary,
    }
  }

  // 2. 操作者显式暂停，绝不越权恢复
  if (isManualPauseError(facts.lastError) || facts.hasManualPauseEvent) {
    return {
      attribution: 'explicit_operator_pause',
      ownerOnly: true,
      reevaluatable: false,
      recommendedExit: 'keep_waiting_human',
      ownerOnlyReason: '任务处于操作者显式暂停状态，须由操作者恢复。',
      recheckAfter: null,
      evidenceSummary,
    }
  }

  // 3. 硬安全红线 / 权限拒绝 / 撤销 / must_stop
  if (
    facts.lastErrorCode === 'MUST_STOP' ||
    facts.lastErrorCode === 'UNAUTHORIZED_ACTION' ||
    facts.lastErrorCode === 'AUTHORIZATION_UNAVAILABLE' ||
    request.constraints.includes('authorization_recheck_failed') ||
    (facts.headDriftReason !== null && SECURITY_HEAD_DRIFT_REASONS.has(facts.headDriftReason))
  ) {
    const detail =
      facts.lastErrorCode === 'MUST_STOP'
        ? '命中固定包声明的硬阻断动作（must_stop）'
        : facts.headDriftReason !== null
          ? `分支头安全门禁拒绝（${facts.headDriftReason}）`
          : '命中未授权高危动作或控制授权已失效'
    return {
      attribution: 'missing_or_denied_authority',
      ownerOnly: true,
      reevaluatable: false,
      recommendedExit: 'keep_waiting_human',
      ownerOnlyReason: `${detail}，属不可委托硬红线，仅项目所有者可决定。`,
      recheckAfter: null,
      evidenceSummary,
    }
  }

  // 4. 请求已过期（留给 liveness deterministic recovery 取消释放，不进入人工重提）
  const expiresMs = parseMs(request.expires_at)
  const nowMs = parseMs(facts.nowIso) ?? 0
  if (expiresMs !== null && expiresMs <= nowMs) {
    return {
      attribution: 'mechanically_recoverable_fault',
      ownerOnly: false,
      reevaluatable: true,
      recommendedExit: 'cooldown_pause',
      ownerOnlyReason: 'DecisionRequest 已超 expires_at，按活性规则释放旧请求。',
      recheckAfter: null,
      evidenceSummary,
    }
  }

  // 4b. 已验证 execute 工作树 checkpoint 或运行期 Git merge-proof 能力修复的技术恢复场景
  const isApprovalOrRedlineOrScope =
    request.kind === 'approval' ||
    request.action_category === 'merge_pr.redline' ||
    facts.scopeExpansion?.isScopeExpansion === true
  if (
    !isApprovalOrRedlineOrScope &&
    !request.action_category.startsWith('merge_pr.') &&
    !request.action_category.startsWith('ticket.delivery.head-drift') &&
    facts.executeCheckpoint?.verified === true &&
    facts.executeCheckpoint.commitCount > 0
  ) {
    return {
      attribution: 'mechanically_recoverable_fault',
      ownerOnly: false,
      reevaluatable: true,
      recommendedExit: 'resume_technical_recovery',
      ownerOnlyReason: `检测到已通过来源与作用域校验的 execute 工作树 checkpoint（${facts.executeCheckpoint.headCommit}，${facts.executeCheckpoint.commitCount} 提交），可直接确定性恢复推进后续验证。`,
      recheckAfter: null,
      evidenceSummary: [
        ...evidenceSummary,
        `execute_checkpoint=${facts.executeCheckpoint.headCommit}`,
      ],
    }
  }
  if (
    !isApprovalOrRedlineOrScope &&
    (request.action_category === 'ticket.delivery.head-drift-rejected' ||
      request.action_category === 'ticket.delivery.head-drift-limit') &&
    facts.gitMergeProofReady === true &&
    facts.runtimeCapabilityChanged === true &&
    (facts.headDriftReason === null || !SECURITY_HEAD_DRIFT_REASONS.has(facts.headDriftReason))
  ) {
    return {
      attribution: 'mechanically_recoverable_fault',
      ownerOnly: false,
      reevaluatable: true,
      recommendedExit: 'resume_technical_recovery',
      ownerOnlyReason:
        '运行时 Git merge-proof 能力已就绪且分支漂移非安全红线拒绝，释放旧等待并确定性恢复重验。',
      recheckAfter: null,
      evidenceSummary: [...evidenceSummary, 'git_merge_proof_ready=true'],
    }
  }

  const coverage = evaluateRequestPolicyCoverage(
    request,
    facts.allPolicies,
    facts.activeDecisions,
    facts.nowIso,
  )
  if (coverage.matchedPolicyIds.length > 0) {
    evidenceSummary.push(`matched_policies=${coverage.matchedPolicyIds.join(',')}`)
  }

  // 5. merge_pr.redline / merge_pr.elevated_review / merge_pr.review_rework_limit / merge_pr.commit_policy
  if (
    request.action_category === 'merge_pr.redline' ||
    request.action_category === 'merge_pr.elevated_review'
  ) {
    if (coverage.hasDeny) {
      return {
        attribution: 'missing_or_denied_authority',
        ownerOnly: true,
        reevaluatable: false,
        recommendedExit: 'keep_waiting_human',
        ownerOnlyReason: `${coverage.deniedReasons.join('；')}，仅项目所有者可处理。`,
        recheckAfter: null,
        evidenceSummary,
      }
    }
    if (coverage.hasOwnerRequired) {
      return {
        attribution: 'missing_or_denied_authority',
        ownerOnly: true,
        reevaluatable: false,
        recommendedExit: 'keep_waiting_human',
        ownerOnlyReason: `${coverage.ownerRequiredReasons.join('；')}，仅项目所有者可处理。`,
        recheckAfter: null,
        evidenceSummary,
      }
    }
    const explicitMergeRuleBlock = facts.activePolicies
      .filter((policy) => policy.project_id === facts.projectId)
      .flatMap((policy) =>
        policy.rules
          .filter(
            (rule) =>
              (rule.mode === 'deny' || rule.mode === 'owner_required') &&
              (rule.actions.includes('merge_pr') || rule.actions.includes('*')) &&
              resourcesMatch(rule.resource_selectors, request.impact.affected_resources),
          )
          .map((rule) => `${policy.policy_id}:${rule.id}=${rule.mode}`),
      )
    if (explicitMergeRuleBlock.length > 0) {
      evidenceSummary.push(`merge_rule_block=${explicitMergeRuleBlock.join(',')}`)
      return {
        attribution: 'missing_or_denied_authority',
        ownerOnly: true,
        reevaluatable: false,
        recommendedExit: 'keep_waiting_human',
        ownerOnlyReason: `当前有效委托策略对 merge_pr 显式要求拒绝或所有者审批（${explicitMergeRuleBlock.join('；')}），仅项目所有者可处理。`,
        recheckAfter: null,
        evidenceSummary,
      }
    }
    const mg = facts.mergeGovernance
    const missingFactResult = (
      missingFacts: readonly MergeMissingFactKind[],
      recheckCount: number,
    ): EscalationAttributionResult => {
      const uniqueMissing = [...new Set(missingFacts)]
      evidenceSummary.push(
        `merge_missing_facts=${uniqueMissing.join(',')}`,
        `merge_missing_rechecks=${recheckCount}`,
      )
      const label = uniqueMissing.join(', ')
      if (recheckCount < MAX_MERGE_MISSING_FACT_RECHECKS) {
        return {
          attribution: 'transient_resource_unavailable',
          ownerOnly: false,
          reevaluatable: true,
          recommendedExit: 'keep_waiting_human',
          ownerOnlyReason: `合并门禁实时证据暂未齐备（缺失：${label}），保持禁止合并并按退避节奏系统补查。`,
          recheckAfter: addCooldownIso(facts.nowIso, MIN_DETERMINISTIC_FACT_RECHECK_INTERVAL_MS),
          evidenceSummary,
        }
      }
      return {
        attribution: 'transient_resource_unavailable',
        ownerOnly: false,
        reevaluatable: true,
        recommendedExit: 'cooldown_pause',
        ownerOnlyReason: `合并门禁实时证据持续缺失（缺失：${label}），转入技术阻塞并保持禁止合并；待工作树差异与绑定 PR 检查事实恢复或 epoch 更新后自动复查。`,
        recheckAfter: null,
        evidenceSummary,
      }
    }
    if (mg !== null && !mg.hasMergePolicyAuthority) {
      evidenceSummary.push('merge_authority=false')
      return {
        attribution: 'missing_or_denied_authority',
        ownerOnly: true,
        reevaluatable: false,
        recommendedExit: 'keep_waiting_human',
        ownerOnlyReason:
          '当前缺少未撤销且精确绑定本仓与基线分支的 merge_pr 委托策略，仅所有者可批准合并。',
        recheckAfter: null,
        evidenceSummary,
      }
    }
    if (mg?.headChangedDuringWait === true) {
      evidenceSummary.push('merge_head_changed=true')
      return {
        attribution: 'missing_or_denied_authority',
        ownerOnly: true,
        reevaluatable: false,
        recommendedExit: 'keep_waiting_human',
        ownerOnlyReason:
          '等待期间分支或远端 PR 提交已改变，旧提交的检查或审批不能放行新提交，须按最新提交重新验证或确认。',
        recheckAfter: null,
        evidenceSummary,
      }
    }
    if (mg === null || mg.factsComplete === false) {
      const missingFacts: readonly MergeMissingFactKind[] =
        mg?.missingFacts && mg.missingFacts.length > 0 ? mg.missingFacts : ['worktree_or_diff']
      return missingFactResult(missingFacts, mg?.missingFactRecheckCount ?? 0)
    }
    const gov = evaluateMergeGovernance({
      changedFiles: mg.changedFiles,
      autonomyPreset: facts.repoAutonomyPreset,
      redline: {
        protectedPaths: facts.repoProtectedPaths,
        maxAutoMergeFiles: facts.repoMaxAutoMergeFiles,
      },
      elevated: facts.repoElevatedReview,
    })
    evidenceSummary.push(`merge_tier=${gov.tier}`, `merge_authority=${mg.hasMergePolicyAuthority}`)
    if (gov.tier === 'redline') {
      return {
        attribution: 'missing_or_denied_authority',
        ownerOnly: true,
        reevaluatable: false,
        recommendedExit: 'keep_waiting_human',
        ownerOnlyReason: `当前改动仍命中合并红线或缺少必要敏感代码加审配置：${gov.redline.reasons.join('；')}，仅所有者可裁决。`,
        recheckAfter: null,
        evidenceSummary,
      }
    }
    if (gov.tier === 'elevated') {
      if (mg.hasQualifyingElevatedReview && mg.hasReadyChecks) {
        return {
          attribution: 'delegatable_within_policy',
          ownerOnly: false,
          reevaluatable: true,
          recommendedExit: 'requeue_merge_gate',
          ownerOnlyReason:
            '敏感代码加审证据与 required checks 已绑定当前提交通过，且高自治合并策略有效，可自动恢复合并门禁。',
          recheckAfter: null,
          evidenceSummary,
        }
      }
      if (mg.hasQualifyingElevatedReview && !mg.hasReadyChecks) {
        if (mg.canObserveCurrentHeadChecks === true) {
          evidenceSummary.push('merge_missing_facts=ready_checks', 'merge_reobserve_checks=true')
          return {
            attribution: 'transient_resource_unavailable',
            ownerOnly: false,
            reevaluatable: true,
            recommendedExit: 'reobserve_merge_checks',
            ownerOnlyReason:
              '当前合并策略有效且敏感代码加审已通过，仅缺当前提交的 READY required checks 证据；转回 CHECKING 由系统继续观测。',
            recheckAfter: null,
            evidenceSummary,
          }
        }
        return missingFactResult(['ready_checks'], mg.missingFactRecheckCount ?? 0)
      }
      if (facts.repoElevatedReview.mode === 'on' && facts.repoElevatedReview.profile !== null) {
        return {
          attribution: mg.hadTransientElevatedUnavailable
            ? 'transient_resource_unavailable'
            : 'delegatable_within_policy',
          ownerOnly: false,
          reevaluatable: true,
          recommendedExit: 'requeue_elevated_review',
          ownerOnlyReason:
            '当前仓库已配置有效的 elevated_review_profile 与策略，旧降级请求可重排执行独立加审而无需人工拍板。',
          recheckAfter: null,
          evidenceSummary,
        }
      }
      return {
        attribution: 'missing_or_denied_authority',
        ownerOnly: true,
        reevaluatable: false,
        recommendedExit: 'keep_waiting_human',
        ownerOnlyReason: '命中敏感路径但缺少可用的 elevated_review_profile，仅所有者可决定合并。',
        recheckAfter: null,
        evidenceSummary,
      }
    }
    if (mg.hasReadyChecks) {
      return {
        attribution: 'delegatable_within_policy',
        ownerOnly: false,
        reevaluatable: true,
        recommendedExit: 'requeue_merge_gate',
        ownerOnlyReason:
          '当前合并策略已授权且未命中任何红线，旧红线等待已失效，可自动放行至 PR_READY 合并门禁。',
        recheckAfter: null,
        evidenceSummary,
      }
    }
    if (mg.canObserveCurrentHeadChecks === true) {
      evidenceSummary.push('merge_missing_facts=ready_checks', 'merge_reobserve_checks=true')
      return {
        attribution: 'transient_resource_unavailable',
        ownerOnly: false,
        reevaluatable: true,
        recommendedExit: 'reobserve_merge_checks',
        ownerOnlyReason:
          '当前合并策略已授权且未命中红线，仅缺当前提交匹配的 READY required checks 证据；转回 CHECKING 由系统继续观测。',
        recheckAfter: null,
        evidenceSummary,
      }
    }
    return missingFactResult(['ready_checks'], mg.missingFactRecheckCount ?? 0)
  }

  if (
    request.action_category === 'merge_pr.review_rework_limit' ||
    request.action_category === 'merge_pr.commit_policy'
  ) {
    return {
      attribution:
        request.action_category === 'merge_pr.review_rework_limit'
          ? 'real_business_tradeoff'
          : 'missing_or_denied_authority',
      ownerOnly: true,
      reevaluatable: false,
      recommendedExit: 'keep_waiting_human',
      ownerOnlyReason:
        request.action_category === 'merge_pr.review_rework_limit'
          ? '受信外部审核方持续要求修改且已达返工上限，须由仓库所有者裁决是否合入或退回。'
          : '合并提交规范/模板校验失败无法由默认配置自动代答，须由所有者处理。',
      recheckAfter: null,
      evidenceSummary,
    }
  }

  // 6. Scope expansion（含工作流内扩圈 vs 工作流外受控技术扩圈子流程）
  const isScopeReq =
    facts.scopeExpansion?.isScopeExpansion === true ||
    request.constraints.some((c) => c.startsWith('scope_expansion:')) ||
    SCOPE_EXPANSION_CATEGORY_RE.test(request.action_category)
  if (isScopeReq) {
    const se = facts.scopeExpansion
    if (se === null || se.requestedPaths.length === 0) {
      return {
        attribution: 'missing_or_denied_authority',
        ownerOnly: true,
        reevaluatable: false,
        recommendedExit: 'keep_waiting_human',
        ownerOnlyReason: '扩圈请求缺少可校验的目标相对路径，禁止自动放行。',
        recheckAfter: null,
        evidenceSummary,
      }
    }
    const effectiveProtected = effectiveProtectedPaths(facts.repoProtectedPaths)
    const protectedHits = se.requestedPaths.filter((p) =>
      effectiveProtected.some((pat) => matchesProtectedPath(p, pat)),
    )
    if (protectedHits.length > 0) {
      return {
        attribution: 'missing_or_denied_authority',
        ownerOnly: true,
        reevaluatable: false,
        recommendedExit: 'keep_waiting_human',
        ownerOnlyReason: `扩圈目标 [${protectedHits.join(', ')}] 命中 repo.protected_paths 红线，仅所有者可批准。`,
        recheckAfter: null,
        evidenceSummary,
      }
    }
    if (se.parallelConflicts.length > 0) {
      const conflictList = se.parallelConflicts
        .slice(0, 4)
        .map((c) => `${c.ticketId}(${c.conflictingScope})`)
        .join(', ')
      return {
        attribution: 'missing_or_denied_authority',
        ownerOnly: true,
        reevaluatable: false,
        recommendedExit: 'keep_waiting_human',
        ownerOnlyReason: `扩圈路径与活跃并行任务写入范围存在冲突 [${conflictList}]，禁止自动扩圈，需人工协调并行边界。`,
        recheckAfter: null,
        evidenceSummary,
      }
    }
    if (coverage.hasDeny) {
      return {
        attribution: 'missing_or_denied_authority',
        ownerOnly: true,
        reevaluatable: false,
        recommendedExit: 'keep_waiting_human',
        ownerOnlyReason: `${coverage.deniedReasons.join('；')}，禁止自动扩圈。`,
        recheckAfter: null,
        evidenceSummary,
      }
    }
    const ceilingPaths =
      se.ownerCeilingPaths !== undefined && se.ownerCeilingPaths.length > 0
        ? se.ownerCeilingPaths
        : se.workflowScopePaths
    const allWithinWorkflow =
      ceilingPaths.length > 0 &&
      se.requestedPaths.every((p) => ceilingPaths.some((wf) => pureScopeAllows(wf, p)))
    if (allWithinWorkflow) {
      const hitsSensitiveForAuto = se.requestedPaths.some((p) =>
        HIGH_AUTONOMY_SENSITIVE_CODE_PATHS.some((pat) => matchesProtectedPath(p, pat)),
      )
      const allDeterministicGenerated =
        !hitsSensitiveForAuto &&
        se.hasSiblingNodeScopeConflict !== true &&
        se.requestedPaths.every((p) => isDeterministicGeneratedOrLockPath(p))
      if (allDeterministicGenerated) {
        return {
          attribution: 'mechanically_recoverable_fault',
          ownerOnly: false,
          reevaluatable: true,
          recommendedExit: 'auto_expand_generated_scope',
          ownerOnlyReason:
            '并行写冲突已清零，目标路径均为工作流授权范围内且非红线的确定性同步生成产物/锁文件，可自动批准扩圈并恢复执行。',
          recheckAfter: null,
          evidenceSummary: [...evidenceSummary, 'auto_expand_generated_scope=true'],
        }
      }
      if (coverage.hasDelegatedCoverage && !coverage.hasOwnerRequired) {
        return {
          attribution: 'delegatable_within_policy',
          ownerOnly: false,
          reevaluatable: true,
          recommendedExit: 'reevaluate_with_tianwen',
          ownerOnlyReason:
            '目标路径位于父工作流总 scope_paths 内且有有效 scope: 委托规则覆盖，可自动重评估扩圈。',
          recheckAfter: null,
          evidenceSummary,
        }
      }
      const hadParallelConflictLock =
        request.constraints.includes('scope_expansion:parallel_write_conflict') ||
        (!request.constraints.includes('scope_expansion:expandable') &&
          !request.options.some(
            (opt) =>
              opt.action_kind === 'expand_scope' ||
              /(?:扩展|扩大|放宽|追加|扩圈)[^\n]{0,32}scope/i.test(opt.text),
          ))
      if (hadParallelConflictLock && se.hasSiblingNodeScopeConflict !== true) {
        return {
          attribution: 'missing_or_denied_authority',
          ownerOnly: true,
          reevaluatable: true,
          recommendedExit: 'refresh_scope_expansion_options',
          ownerOnlyReason:
            '并行写冲突已随兄弟任务完成解除，自动刷新人工决策选项并补回可执行 expand_scope 按钮。',
          recheckAfter: null,
          evidenceSummary: [...evidenceSummary, 'refresh_scope_expansion_options=true'],
        }
      }
      return {
        attribution: 'missing_or_denied_authority',
        ownerOnly: true,
        reevaluatable: false,
        recommendedExit: 'keep_waiting_human',
        ownerOnlyReason:
          '缺少有效的 scope: 委托授权策略（或策略已撤销/要求所有者审批），仅所有者可批准扩圈。',
        recheckAfter: null,
        evidenceSummary,
      }
    }
    // 工作流外技术扩圈：必须在所有者预授权的 repo.default_scope_paths 内、非敏感路径、无目标变更、且策略明确委托
    const repoDefaults = se.repoDefaultScopePaths
    const allWithinRepoDefault =
      repoDefaults !== null &&
      repoDefaults.length > 0 &&
      se.requestedPaths.every((p) => repoDefaults.some((ds) => pureScopeAllows(ds, p)))
    const hitsSensitive = se.requestedPaths.some((p) =>
      HIGH_AUTONOMY_SENSITIVE_CODE_PATHS.some((pat) => matchesProtectedPath(p, pat)),
    )
    const goalUnchanged =
      request.kind !== 'approval' &&
      (request.impact.environment === 'local' || request.impact.environment === 'test')
    let hasScopeDenyOrOwner = coverage.hasDeny || coverage.hasOwnerRequired
    let hasScopeDelegated = false
    for (const policy of facts.activePolicies) {
      if (policy.project_id !== facts.projectId) continue
      for (const rule of policy.rules) {
        if (!rule.decision_kinds.includes('*') && !rule.decision_kinds.includes('design')) {
          continue
        }
        const scopeSelectors = rule.resource_selectors.filter(
          (sel) => sel.startsWith('scope:') && sel.length > 6,
        )
        const matchesAnyRequested =
          scopeSelectors.length > 0 &&
          se.requestedPaths.some((p) =>
            scopeSelectors.some((sel) => selectorMatches(sel, `scope:${p}`)),
          )
        if (!matchesAnyRequested) continue
        if (rule.mode === 'deny' || rule.mode === 'owner_required') {
          hasScopeDenyOrOwner = true
        } else if (
          rule.mode === 'delegated' &&
          se.requestedPaths.every((p) =>
            scopeSelectors.some((sel) => selectorMatches(sel, `scope:${p}`)),
          )
        ) {
          hasScopeDelegated = true
        }
      }
    }
    const hasScopeDelegation = !hasScopeDenyOrOwner && hasScopeDelegated
    if (allWithinRepoDefault && !hitsSensitive && goalUnchanged && hasScopeDelegation) {
      return {
        attribution: 'delegatable_within_policy',
        ownerOnly: false,
        reevaluatable: true,
        recommendedExit: 'propose_repo_scope_followup',
        ownerOnlyReason:
          '技术扩圈路径落入所有者预授权的 repo.default_scope_paths 且无并行写冲突，可在保留已执行工作流图的前提下提出受控后续子工作流。',
        recheckAfter: null,
        evidenceSummary,
      }
    }
    const reasonDetail = !allWithinRepoDefault
      ? '扩圈路径超出所有者预授权的 repo.default_scope_paths'
      : hitsSensitive
        ? '跨工作流扩圈命中敏感代码路径'
        : !hasScopeDelegation
          ? '缺少未撤销的 scope: 委托授权规则'
          : '可能涉及目标/高风险范围变更'
    return {
      attribution: 'missing_or_denied_authority',
      ownerOnly: true,
      reevaluatable: false,
      recommendedExit: 'keep_waiting_human',
      ownerOnlyReason: `${reasonDetail}，仅项目所有者可扩大范围或拍板重排。`,
      recheckAfter: null,
      evidenceSummary,
    }
  }

  // 6.5 唯一有效且作用域精确匹配的 owner_confirmed 项目决定可由控制面确定性兑现（先于通用业务取舍分流）
  if (coverage.hasDeterministicDecisionCoverage) {
    return {
      attribution: 'delegatable_within_policy',
      ownerOnly: false,
      reevaluatable: true,
      recommendedExit: 'fulfill_project_decision',
      ownerOnlyReason:
        '当前存在唯一有效且作用域精确匹配的 owner_confirmed 项目决定，可由控制面确定性兑现（E3）。',
      recheckAfter: null,
      evidenceSummary,
    }
  }

  const isTechnicalOrGateBlock = isPlatformGateOrTechnicalFaultContext({
    lastErrorCode: facts.lastErrorCode,
    lastError: facts.lastError,
    actionCategory: request.action_category,
    decisionKey: request.decision_key,
    reversibility: request.impact.reversibility,
  })

  // 7. 真实业务取舍（结构化类别、irreversible、或非平台技术门禁下的 unresolved_conflicts / 业务 missing_authority）
  if (
    request.action_category === 'business_tradeoff' ||
    request.impact.reversibility === 'irreversible' ||
    (!isTechnicalOrGateBlock &&
      latestProposal !== null &&
      (latestProposal.supervision_plan?.fault_class === 'business_or_redline_stop' ||
        latestProposal.unresolved_conflicts.length > 0 ||
        (latestProposal.missing_authority.length > 0 &&
          !isPolicyAbsenceMissingAuthorityOnly(request, latestProposal, coverage))))
  ) {
    return {
      attribution: 'real_business_tradeoff',
      ownerOnly: true,
      reevaluatable: false,
      recommendedExit: 'keep_waiting_human',
      ownerOnlyReason:
        latestProposal?.operator_summary ??
        '涉及不可逆影响、真实业务取舍或未解决权限冲突，必须由项目所有者拍板。',
      recheckAfter: null,
      evidenceSummary,
    }
  }

  // 8. 非业务技术故障与预算耗尽出口（不再制造无意义的 WAITING_HUMAN）
  if (request.action_category === 'ticket.check.reobserve-exhausted') {
    if (facts.authValidForChecks === false) {
      return {
        attribution: 'missing_or_denied_authority',
        ownerOnly: true,
        reevaluatable: false,
        recommendedExit: 'keep_waiting_human',
        ownerOnlyReason:
          '原 PR 绑定或 DelegationPolicy 授权已失效，无法自动重观测，须由所有者处理。',
        recheckAfter: null,
        evidenceSummary,
      }
    }
    const cooldownCount = facts.nonBusinessCooldownAttempts ?? 0
    if (resolveAutonomyRuntimeCapabilities(facts.repoAutonomyPreset).autoCooldownNonBusiness) {
      const canCooldown = cooldownCount < MAX_NON_BUSINESS_COOLDOWN_RETRIES
      return {
        attribution: 'transient_resource_unavailable',
        ownerOnly: false,
        reevaluatable: true,
        recommendedExit: canCooldown ? 'cooldown_pause' : 'terminate_failed',
        ownerOnlyReason: canCooldown
          ? 'CI 检查多次未触发/超时属暂时外部资源不可用，高自治下进入受控冷却而非阻塞人工。'
          : 'CI 检查冷却次数已耗尽，属非业务技术故障，安全终结为 FAILED（计入自治分母）。',
        recheckAfter: canCooldown
          ? addCooldownIso(facts.nowIso, DEFAULT_NON_BUSINESS_COOLDOWN_MS)
          : null,
        evidenceSummary,
      }
    }
    return {
      attribution: 'transient_resource_unavailable',
      ownerOnly: false,
      reevaluatable: false,
      recommendedExit: 'keep_waiting_human',
      ownerOnlyReason: '保守模式下 checks 重观测耗尽保持 WAITING_HUMAN 等待确认。',
      recheckAfter: null,
      evidenceSummary,
    }
  }

  if (request.action_category === 'ticket.delivery.head-drift-limit') {
    const cooldownCount = facts.nonBusinessCooldownAttempts ?? 0
    if (resolveAutonomyRuntimeCapabilities(facts.repoAutonomyPreset).autoCooldownNonBusiness) {
      const canCooldown = cooldownCount < MAX_NON_BUSINESS_COOLDOWN_RETRIES
      return {
        attribution: 'transient_resource_unavailable',
        ownerOnly: false,
        reevaluatable: true,
        recommendedExit: canCooldown ? 'cooldown_pause' : 'terminate_failed',
        ownerOnlyReason: canCooldown
          ? '远端分支持续更新导致 head drift 预算触顶，进入受控冷却待分支稳定后自动对账。'
          : '远端分支漂移冷却仍未收敛，安全隔离并终结为 FAILED（保留工作树现场）。',
        recheckAfter: canCooldown
          ? addCooldownIso(facts.nowIso, DEFAULT_NON_BUSINESS_COOLDOWN_MS)
          : null,
        evidenceSummary,
      }
    }
    return {
      attribution: 'transient_resource_unavailable',
      ownerOnly: false,
      reevaluatable: false,
      recommendedExit: 'keep_waiting_human',
      ownerOnlyReason: '保守模式下 head drift 超限保持 WAITING_HUMAN 等待人工核对。',
      recheckAfter: null,
      evidenceSummary,
    }
  }

  if (
    request.action_category === 'ticket.ci.rework-limit' ||
    request.decision_key.startsWith('supervisor.rescue.exhausted.')
  ) {
    if (resolveAutonomyRuntimeCapabilities(facts.repoAutonomyPreset).autoCooldownNonBusiness) {
      return {
        attribution: 'no_feasible_path',
        ownerOnly: false,
        reevaluatable: true,
        recommendedExit: 'terminate_failed',
        ownerOnlyReason:
          '技术恢复/CI 返工预算已耗尽，不存在业务取舍，高自治下自动终结为 FAILED 并计入自治分母（独立兄弟任务不受影响）。',
        recheckAfter: null,
        evidenceSummary,
      }
    }
    return {
      attribution: 'no_feasible_path',
      ownerOnly: false,
      reevaluatable: false,
      recommendedExit: 'keep_waiting_human',
      ownerOnlyReason: '保守模式下预算耗尽停在 WAITING_HUMAN 等待操作员处置。',
      recheckAfter: null,
      evidenceSummary,
    }
  }

  // 9. 策略明确拒绝或要求所有者审批
  if (coverage.hasDeny) {
    return {
      attribution: 'missing_or_denied_authority',
      ownerOnly: true,
      reevaluatable: false,
      recommendedExit: 'keep_waiting_human',
      ownerOnlyReason: `${coverage.deniedReasons.join('；')}，仅项目所有者可处理。`,
      recheckAfter: null,
      evidenceSummary,
    }
  }
  if (coverage.hasOwnerRequired) {
    return {
      attribution: 'missing_or_denied_authority',
      ownerOnly: true,
      reevaluatable: false,
      recommendedExit: 'keep_waiting_human',
      ownerOnlyReason: `${coverage.ownerRequiredReasons.join('；')}，仅项目所有者可处理。`,
      recheckAfter: null,
      evidenceSummary,
    }
  }
  if (request.kind === 'approval' && request.impact.environment === 'production') {
    return {
      attribution: 'missing_or_denied_authority',
      ownerOnly: true,
      reevaluatable: false,
      recommendedExit: 'keep_waiting_human',
      ownerOnlyReason: '生产环境显式审批类请求默认仅允许项目所有者裁决。',
      recheckAfter: null,
      evidenceSummary,
    }
  }

  // 10. 若策略现在允许委托代答（例如旧保守策略升级为 high-autonomy 后，旧的技术/设计/恢复请求重评估）
  if (coverage.hasDelegatedCoverage || coverage.hasLiteralDecisionCoverage) {
    return {
      attribution: 'delegatable_within_policy',
      ownerOnly: false,
      reevaluatable: true,
      recommendedExit: 'reevaluate_with_tianwen',
      ownerOnlyReason:
        '当前有效委托策略/项目决定已覆盖本请求风险范围，可由监督流重新评估并自动决策。',
      recheckAfter: null,
      evidenceSummary,
    }
  }

  // 10.5 平台阶段门禁、需求义务分派/核验或 CI 检查技术阻塞（未发生策略显式撤销时统一归为可恢复技术故障，防跨子票分类漂移）
  if (isTechnicalOrGateBlock && !(coverage.hasRevokedPolicy && facts.activePolicies.length === 0)) {
    return {
      attribution: 'mechanically_recoverable_fault',
      ownerOnly: false,
      reevaluatable: false,
      recommendedExit: 'keep_waiting_human',
      ownerOnlyReason:
        '平台阶段门禁、需求义务分派或 CI 检查技术阻塞（非业务取舍），请通过结构化恢复菜单处置或改派义务后重验。',
      recheckAfter: null,
      evidenceSummary: [...evidenceSummary, 'technical_or_gate_block=true'],
    }
  }

  const missingReason = coverage.hasRevokedPolicy
    ? '原委托策略已撤销或失效且当前无有效覆盖策略'
    : '当前缺少覆盖本请求的委托授权策略或明确项目决定'
  return {
    attribution: 'missing_or_denied_authority',
    ownerOnly: true,
    reevaluatable: false,
    recommendedExit: 'keep_waiting_human',
    ownerOnlyReason: `${missingReason}，仅项目所有者可授权或拍板。`,
    recheckAfter: null,
    evidenceSummary,
  }
}

export type HumanReevalTriggerMode = 'none' | 'full_reeval' | 'deterministic_fact_recheck'

export function evaluateHumanReevalTrigger(input: {
  readonly prior: HumanEscalationReevalState | null
  readonly requestId: string
  readonly repoConfigTag: string
  readonly policyEpochTag: string
  readonly factEpochTag: string
  readonly nowIso: string
  readonly maxReevals?: number
  readonly hasHumanConfirmed?: boolean
  readonly maxDeterministicRechecks?: number
  readonly highAutonomy?: boolean
  readonly hasDeterministicDecision?: boolean
  readonly deterministicCooldownMs?: number
}): HumanReevalTriggerMode {
  if (input.hasHumanConfirmed === true) return 'none'
  const maxReevals = input.maxReevals ?? MAX_HUMAN_REEVALS_PER_REQUEST
  const prior = input.prior
  if (prior === null || prior.request_id !== input.requestId) {
    return 'full_reeval'
  }
  if (prior.reeval_count < maxReevals) {
    if (
      prior.repo_config_tag !== input.repoConfigTag ||
      prior.policy_epoch_tag !== input.policyEpochTag ||
      prior.fact_epoch_tag !== input.factEpochTag
    ) {
      return 'full_reeval'
    }
    if (prior.recheck_after !== null) {
      const recheckMs = parseMs(prior.recheck_after)
      const nowMs = parseMs(input.nowIso)
      if (recheckMs !== null && nowMs !== null && nowMs >= recheckMs) {
        return 'full_reeval'
      }
    }
    return 'none'
  }
  // 已有唯一确定性项目决定可立即兑现时，允许突破常规次数与保守冷却直接完整重评
  if (
    input.hasDeterministicDecision === true &&
    (prior.repo_config_tag !== input.repoConfigTag ||
      prior.policy_epoch_tag !== input.policyEpochTag)
  ) {
    return 'full_reeval'
  }
  const deterministicCount = prior.deterministic_recheck_count ?? 0
  const maxDeterministic =
    input.maxDeterministicRechecks ?? MAX_DETERMINISTIC_FACT_RECHECKS_PER_REQUEST
  if (!input.highAutonomy && deterministicCount >= maxDeterministic) {
    return 'none'
  }
  const lastDeterministicMs = parseMs(prior.last_deterministic_recheck_at ?? null)
  const nowMs = parseMs(input.nowIso)
  const cooldownMs = input.deterministicCooldownMs ?? MIN_DETERMINISTIC_FACT_RECHECK_INTERVAL_MS
  if (lastDeterministicMs !== null && nowMs !== null && nowMs - lastDeterministicMs < cooldownMs) {
    return 'none'
  }
  // 新委托需要按新权限重新判定。只有事实变化时仍限于确定性复查。
  if (
    input.highAutonomy &&
    (prior.repo_config_tag !== input.repoConfigTag ||
      prior.policy_epoch_tag !== input.policyEpochTag)
  ) {
    return 'full_reeval'
  }
  if (
    prior.fact_epoch_tag === input.factEpochTag ||
    prior.seen_fact_fingerprints?.includes(input.factEpochTag)
  )
    return 'none'
  return 'deterministic_fact_recheck'
}

export function filterActiveDelegationPolicies(
  allPolicies: readonly DelegationPolicyVersion[],
  nowIso: string,
): readonly DelegationPolicyVersion[] {
  const nowMs = Date.parse(nowIso) || 0
  return allPolicies.filter((policy) => {
    if (policy.approved_by_owner.trim() === '') return false
    return isRecordActiveAt(
      policy.valid_from,
      policy.valid_until,
      policy.revoked_at,
      policy.superseded_by,
      nowMs,
    )
  })
}

export function buildHumanReevalStamp(input: {
  readonly existing: HumanEscalationReevalState | null | undefined
  readonly requestId: string
  readonly revision: number
  readonly now: string
  readonly attribution: EscalationAttributionClass
  readonly lastReason: string
  readonly ownerOnly?: boolean
  readonly recheckAfter?: string | null
  readonly repoConfigTag?: string | undefined
  readonly policyEpochTag?: string | undefined
  readonly factEpochTag?: string | undefined
  readonly sqlEpochTag?: string | undefined
  readonly reevalCount?: number | undefined
  readonly deterministicRecheckCount?: number | undefined
  readonly lastDeterministicRecheckAt?: string | null | undefined
  readonly seenFactFingerprints?: readonly string[] | undefined
}): HumanEscalationReevalState {
  const preserve = input.existing?.request_id === input.requestId
  const prior = preserve ? input.existing : undefined
  const detCount = input.deterministicRecheckCount ?? prior?.deterministic_recheck_count
  const lastDetAt =
    input.lastDeterministicRecheckAt !== undefined
      ? input.lastDeterministicRecheckAt
      : prior?.last_deterministic_recheck_at
  const seenFps = input.seenFactFingerprints ?? prior?.seen_fact_fingerprints
  return {
    request_id: input.requestId,
    last_evaluated_revision: input.revision,
    repo_config_tag: input.repoConfigTag ?? prior?.repo_config_tag ?? '',
    policy_epoch_tag: input.policyEpochTag ?? prior?.policy_epoch_tag ?? '',
    fact_epoch_tag: input.factEpochTag ?? prior?.fact_epoch_tag ?? '',
    ...(input.sqlEpochTag === undefined ? {} : { sql_epoch_tag: input.sqlEpochTag }),
    reeval_count: input.reevalCount ?? prior?.reeval_count ?? 0,
    last_evaluated_at: input.now,
    recheck_after: input.recheckAfter ?? null,
    last_attribution: input.attribution,
    last_owner_only: input.ownerOnly ?? true,
    last_reason: input.lastReason.slice(0, 2000),
    ...(detCount === undefined ? {} : { deterministic_recheck_count: detCount }),
    ...(lastDetAt === undefined ? {} : { last_deterministic_recheck_at: lastDetAt }),
    ...(seenFps === undefined ? {} : { seen_fact_fingerprints: seenFps }),
  }
}

export function shouldTriggerHumanReeval(input: {
  readonly prior: HumanEscalationReevalState | null
  readonly requestId: string
  readonly repoConfigTag: string
  readonly policyEpochTag: string
  readonly factEpochTag: string
  readonly nowIso: string
  readonly maxReevals?: number
}): boolean {
  return evaluateHumanReevalTrigger(input) === 'full_reeval'
}
