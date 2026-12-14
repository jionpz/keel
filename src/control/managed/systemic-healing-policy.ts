/**
 * 跨项目系统级自愈纯策略模块（#376）。
 *
 * 设计与安全约束：
 *   - 100% 纯模块：禁止 Node I/O、数据库、环境读取或隐式时钟，供控制面持久化与测试复用；
 *   - 可信故障归属（6 类）+ 组件版本指纹；未知归属进入调查态，绝不向任意仓库写入；
 *   - 修复 Issue 仅按所有者显式配置并通过注册校验的目标仓库路由；
 *   - 仅当前仍有效、非正常推进、非人工暂停且控制代次一致的任务可纳入系统性聚合；
 *   - 恢复条件必须绑定修复 PR/commit、必要 CI、兼容已加载运行版本/能力证据与定向探针，
 *     Issue 关闭只是信号，绝不凭取消/重复关闭、未部署合并或未知版本误判已修复。
 */

import type { Result } from '../../contracts/errors.js'
import { err, makeError, ok } from '../../contracts/errors.js'
import type { IssueBodySnapshot, IssueLinkedPullRequestRef } from '../../contracts/issue-gateway.js'
import type { ManagedTicketStatus } from '../../contracts/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import {
  type AppliedUpgradeReceiptEvidence,
  type ComponentDeploymentProvenance,
  verifyLoadedComponentDeployment,
} from './runtime-upgrade-policy.js'

export const SYSTEMIC_FIX_LABEL = 'keel-systemic-fix'
export const SYSTEMIC_ISSUE_WAIT_PREFIX = 'SYSTEMIC_ISSUE_WAIT:#'
export const SYSTEMIC_EXTERNAL_WAIT_PREFIX = 'SYSTEMIC_EXTERNAL_WAIT:'
export const SYSTEMIC_ISOLATED_PREFIX = 'SYSTEMIC_ISOLATED:'

export const DEFAULT_MAX_OPEN_SYSTEMIC_ISSUES_PER_TARGET_REPO = 3
export const DEFAULT_SYSTEMIC_MIN_AFFECTED_TASKS = 2
export const DEFAULT_SYSTEMIC_MAX_RECOVERY_FAILURES = 3
export const DEFAULT_SYSTEMIC_MAX_WAIT_MS = 7 * 24 * 60 * 60 * 1000
export const DEFAULT_EXTERNAL_DEPENDENCY_COOLDOWN_MS = 15 * 60 * 1000
export const DEFAULT_MAX_DIAGNOSIS_AGE_MS = 24 * 60 * 60 * 1000
export const DEFAULT_SYSTEMIC_PROBE_BACKOFF_BASE_MS = 5 * 60 * 1000
export const DEFAULT_SYSTEMIC_PROBE_BACKOFF_MAX_MS = 60 * 60 * 1000
export const DEFAULT_MAX_SYSTEMIC_INCIDENT_EPOCHS_PER_FINGERPRINT = 2

export type SystemicFaultAttribution =
  | 'business_project'
  | 'keel'
  | 'jstack'
  | 'jspace'
  | 'external_dependency'
  | 'unknown'

export type SystemicCodeRepoAttribution = 'keel' | 'jstack' | 'jspace'

export type SystemicIncidentStatus =
  | 'INVESTIGATING'
  | 'PENDING_ISSUE'
  | 'UNCERTAIN_ISSUE'
  | 'OPEN'
  | 'FIX_MERGED_PENDING_DEPLOY'
  | 'EXTERNAL_WAIT'
  | 'VERIFIED_RECOVERED'
  | 'ISOLATED'
  | 'CLOSED_UNFIXED'

export interface ComponentVersionSnapshot {
  readonly keel?: string | null
  readonly keelCommit?: string | null
  readonly keelDigest?: string | null
  readonly keelSourceRepo?: string | null
  readonly keelIncludedMergeShas?: readonly string[] | null
  readonly keelManifestStatus?: 'verified' | 'dev_source' | 'tampered' | 'missing' | null
  readonly keelInstalledDigest?: string | null
  readonly jstack?: string | null
  readonly jstackCommit?: string | null
  readonly jstackPackageDigest?: string | null
  readonly jstackSourceRepo?: string | null
  readonly jstackIncludedMergeShas?: readonly string[] | null
  readonly jstackManifestStatus?: 'verified' | 'dev_source' | 'tampered' | 'missing' | null
  readonly jspace?: string | null
  readonly jspaceCommit?: string | null
  readonly jspaceDigest?: string | null
  readonly jspaceSourceRepo?: string | null
  readonly jspaceIncludedMergeShas?: readonly string[] | null
  readonly jspaceManifestStatus?: 'verified' | 'dev_source' | 'tampered' | 'missing' | null
  readonly harness?: string | null
  readonly capabilities?: Readonly<Record<string, boolean>>
  readonly observedAt?: string
}

export interface SystemicTargetRepoRoute {
  readonly repoId?: string
  readonly remoteUrl?: string
  readonly labels?: readonly string[]
  readonly enabled?: boolean
}

export type SystemicTargetRepoMap = Partial<
  Record<SystemicCodeRepoAttribution, SystemicTargetRepoRoute>
>

export interface SystemicHealingConfig {
  readonly targetRepos?: SystemicTargetRepoMap
  /** 是否允许同仓业务缺陷在 originRepo 自身建修复单，默认 true。 */
  readonly allowSameRepoBusinessFix?: boolean
  readonly maxOpenIssuesPerTargetRepo?: number
  readonly minAffectedTasks?: number
  readonly maxRecoveryFailures?: number
  readonly maxWaitMs?: number
  readonly externalDependencyRetryCooldownMs?: number
  readonly maxDiagnosisAgeMs?: number
  readonly probeBackoffBaseMs?: number
  readonly probeBackoffMaxMs?: number
  /** 同一 fingerprint 允许连续建单升级的最大轮次（含复发 `e2`，默认 2）。 */
  readonly maxIncidentEpochsPerFingerprint?: number
}

export interface ActiveSystemicFaultSnapshot {
  readonly attribution: SystemicFaultAttribution
  readonly root_cause_code: string
  readonly fingerprint: string
  readonly control_generation: number
  readonly diagnosed_event_seq: number
  readonly stage: string
  readonly fault_error_digest: string
  readonly component_fingerprint: ComponentVersionSnapshot
  readonly compatible_fix_hint?: string
  readonly fix_probe_hint?: string
  readonly diagnosed_at: string
}

export interface SystemicWaitMetadata {
  readonly incident_id?: string
  readonly attribution?: SystemicFaultAttribution
  readonly issue_number?: number
  readonly issue_title?: string
  readonly target_repo_id?: string
  readonly target_remote_url?: string
  readonly fingerprint: string
  readonly root_cause_code: string
  readonly compatible_runtime_version?: string
  readonly required_component?: SystemicFaultAttribution
  readonly required_version?: string | null
  readonly required_capability?: string | null
  readonly fix_probe_hint?: string | null
  readonly baseline_commit?: string
  readonly wait_deadline_at?: string | null
  readonly next_probe_at?: string | null
  readonly linked_at: string
}

export interface SystemicRecurrenceLineage {
  readonly previousIncidentId: string
  readonly priorEpochs: number
  readonly previousStatus: SystemicIncidentStatus
  readonly previousFixMergeSha: string | null
}

export interface SystemicFixRequirement {
  readonly component: SystemicFaultAttribution
  readonly requiredVersion: string | null
  readonly requiredCapability: string | null
  readonly observedBrokenVersion: string | null
  readonly fixProbeHint: string | null
  readonly recurrence_lineage?: SystemicRecurrenceLineage
}

export interface PriorSystemicIncidentSnapshot {
  readonly id: string
  readonly status: SystemicIncidentStatus
  readonly component_fingerprint: ComponentVersionSnapshot
  readonly attribution: SystemicFaultAttribution
  readonly fix_merge_sha?: string | null
}

export type SystemicRecurrenceVerdict =
  | {
      readonly allowed: true
      readonly nextEpoch: number
      readonly lineage: SystemicRecurrenceLineage | null
    }
  | {
      readonly allowed: false
      readonly reasonCode: 'recurrence_budget_exhausted' | 'unchanged_isolated_component'
      readonly detail: string
    }

export interface SystemicFaultProbeInput {
  readonly incidentId: string
  readonly attribution: SystemicFaultAttribution
  readonly rootCauseCode: string
  readonly fingerprint: string
  readonly targetRepoId: string | null
  readonly targetRemoteUrl: string | null
  readonly issueNumber: number | null
  readonly fixPrNumber: number | null
  readonly fixMergeSha: string | null
  readonly componentVersions: ComponentVersionSnapshot
  readonly requiredSpec: SystemicFixRequirement
  readonly affectedTaskIds: readonly string[]
  readonly now: string
}

export interface SystemicFaultProbeResult {
  readonly passed: boolean
  readonly probeKind?: 'targeted' | 'baseline_workspace_and_sha' | 'not_configured'
  readonly faultEliminationVerified?: boolean
  readonly provenFacts?: readonly string[]
  readonly summary: string
  readonly detail?: string
  readonly checkedAt: string
}

export type SystemicFaultProbe = (
  input: SystemicFaultProbeInput,
) => Promise<SystemicFaultProbeResult>

export interface SystemicUpgradeRequest {
  readonly idempotencyKey?: string
  readonly incidentId: string
  readonly component: SystemicCodeRepoAttribution
  readonly targetRepoId?: string | null
  readonly targetRemoteUrl?: string | null
  readonly rootCauseCode: string
  readonly requiredVersion: string | null
  readonly requiredCapability: string | null
  readonly mergeSha: string
  readonly fixPrNumber: number
  readonly currentVersion: string | null
  readonly currentCommit?: string | null
  readonly currentDigest?: string | null
  readonly now: string
}

export interface SystemicUpgradeOutcome {
  readonly status: 'applied' | 'deferred' | 'rolled_back' | 'rejected'
  readonly channelId: string
  readonly upgradeId?: string
  readonly newVersion?: string | null
  readonly appliedCommit?: string | null
  readonly appliedDigest?: string | null
  readonly artifactSha256?: string | null
  readonly rollbackRef?: string | null
  readonly rollbackVerified?: boolean
  readonly auditRef: string
  readonly detail: string
}

export interface SystemicUpgradeChannel {
  readonly channelId: string
  readonly requestUpgrade: (input: SystemicUpgradeRequest) => Promise<SystemicUpgradeOutcome>
}

export interface SystemicFixEvidence {
  readonly issueNumber: number | null
  readonly issueState: 'open' | 'closed' | 'external'
  readonly stateReason: string | null
  readonly fixPrNumber: number | null
  readonly fixPrUrl: string | null
  readonly mergeSha: string | null
  readonly checksVerified: boolean
  readonly passedChecks: readonly string[]
  readonly component: SystemicFaultAttribution
  readonly loadedVersion: string | null
  readonly loadedCommit?: string | null
  readonly loadedDigest?: string | null
  readonly upgradeRunId?: string | null
  readonly upgradeAuditRef?: string | null
  readonly requiredVersion: string | null
  readonly capabilityVerified: boolean
  readonly probePassed: boolean
  readonly probeSummary: string
  readonly verifiedAt: string
}

export interface RegisteredRepoSnapshot {
  readonly id: string
  readonly remote_url: string
  readonly default_branch: string
  readonly issue_label: string
}

export type TargetRepoResolution =
  | {
      readonly kind: 'authorized_repo'
      readonly targetRepo: RegisteredRepoSnapshot
      readonly targetLabels: readonly string[]
      readonly isCrossRepo: boolean
    }
  | {
      readonly kind: 'external_wait'
      readonly reason: string
    }
  | {
      readonly kind: 'hold_investigate'
      readonly reason: string
    }
  | {
      readonly kind: 'rejected_unauthorized'
      readonly reason: string
    }

const NON_SYSTEMIC_FORWARD_STATUSES: ReadonlySet<ManagedTicketStatus> = new Set([
  'WAITING_GATEWAY',
  'PR_OPENED',
  'CHECKING',
  'PR_READY',
  'MERGING',
])

const TERMINAL_STATUSES: ReadonlySet<ManagedTicketStatus> = new Set(['DONE', 'FAILED', 'CANCELLED'])

const CANCEL_OR_DUPLICATE_LABELS = new Set([
  'duplicate',
  'wontfix',
  "won't fix",
  'invalid',
  'cancelled',
  'canceled',
  'not_planned',
  'not planned',
])

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SHA40_RE = /^[a-f0-9]{40}$/i

export function parseSystemicExternalWaitIncidentId(lastError: string | null): string | null {
  if (lastError === null || !lastError.startsWith(SYSTEMIC_EXTERNAL_WAIT_PREFIX)) return null
  const raw = lastError.slice(SYSTEMIC_EXTERNAL_WAIT_PREFIX.length).trim()
  const head = raw.split(/\s+/)[0] ?? ''
  return UUID_RE.test(head) ? head : null
}

export function parseSystemicIsolatedReason(lastError: string | null): string | null {
  if (lastError === null || !lastError.startsWith(SYSTEMIC_ISOLATED_PREFIX)) return null
  return lastError.slice(SYSTEMIC_ISOLATED_PREFIX.length).trim()
}

export function isVersionKnown(version: string | null | undefined): version is string {
  if (typeof version !== 'string') return false
  const trimmed = version.trim()
  if (trimmed === '') return false
  return trimmed.toLowerCase() !== 'unknown' && trimmed.toLowerCase() !== 'null'
}

interface ParsedSemver {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly string[]
}

function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^v/i, '').split('+')[0] ?? ''
  if (cleaned === '') return null
  const [core, pre] = cleaned.split('-', 2)
  if (core === undefined || core === '') return null
  const parts = core.split('.')
  if (parts.length < 2 || parts.length > 3) return null
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : Number.NaN))
  if (nums.some((n) => !Number.isSafeInteger(n) || n < 0)) return null
  return {
    major: nums[0] ?? 0,
    minor: nums[1] ?? 0,
    patch: nums[2] ?? 0,
    prerelease: pre !== undefined && pre !== '' ? pre.split('.') : [],
  }
}

/** 比较两个语义化版本：a < b 返回 -1，a == b 返回 0，a > b 返回 1，任一非法返回 null。 */
export function compareSemver(a: string, b: string): number | null {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (pa === null || pb === null) return null
  for (const [va, vb] of [
    [pa.major, pb.major],
    [pa.minor, pb.minor],
    [pa.patch, pb.patch],
  ] as const) {
    if (va < vb) return -1
    if (va > vb) return 1
  }
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0
  if (pa.prerelease.length === 0) return 1
  if (pb.prerelease.length === 0) return -1
  const len = Math.max(pa.prerelease.length, pb.prerelease.length)
  for (let i = 0; i < len; i++) {
    const sa = pa.prerelease[i]
    const sb = pb.prerelease[i]
    if (sa === undefined) return -1
    if (sb === undefined) return 1
    const na = /^\d+$/.test(sa) ? Number(sa) : null
    const nb = /^\d+$/.test(sb) ? Number(sb) : null
    if (na !== null && nb !== null) {
      if (na < nb) return -1
      if (na > nb) return 1
    } else if (na !== null) {
      return -1
    } else if (nb !== null) {
      return 1
    } else if (sa !== sb) {
      return sa < sb ? -1 : 1
    }
  }
  return 0
}

function namespaceForRootCauseCode(rootCauseCode: string): SystemicFaultAttribution | null {
  const normalized = rootCauseCode.trim().toLowerCase()
  if (normalized.startsWith('keel.')) return 'keel'
  if (normalized.startsWith('jstack.')) return 'jstack'
  if (normalized.startsWith('jspace.')) return 'jspace'
  if (
    normalized.startsWith('business.') ||
    normalized.startsWith('project.') ||
    normalized.startsWith('repo.')
  ) {
    return 'business_project'
  }
  if (
    normalized.startsWith('external.') ||
    normalized.startsWith('upstream.') ||
    normalized.startsWith('dependency.')
  ) {
    return 'external_dependency'
  }
  if (normalized.startsWith('unknown.')) return 'unknown'
  return null
}

/**
 * 可信故障归属判定：交叉核验 root_cause_code 命名空间、fault_class、候选归属与受影响仓库范围；
 * 任一冲突、未经佐证或含混信号一律降级为 `unknown`，避免错误派单到无关仓库。
 */
export function attributeSystemicFault(input: {
  readonly rootCauseCode: string
  readonly faultClass: string
  readonly proposedAttribution?: SystemicFaultAttribution
  readonly affectedRepoIds?: readonly string[]
}): {
  readonly attribution: SystemicFaultAttribution
  readonly reason: string
} {
  const ns = namespaceForRootCauseCode(input.rootCauseCode)
  const proposed = input.proposedAttribution

  if (proposed === 'unknown' || ns === 'unknown') {
    return { attribution: 'unknown', reason: '诊断或根因前缀显式归类为未知归属，需先调查定位' }
  }

  if (ns !== null && proposed !== undefined && ns !== proposed) {
    return {
      attribution: 'unknown',
      reason: `候选归属 ${proposed} 与根因命名空间 ${ns} 冲突，降级为 unknown 调查`,
    }
  }

  let candidate: SystemicFaultAttribution | null = ns ?? proposed ?? null
  if (candidate === null) {
    candidate = input.faultClass === 'systemic_keel_defect' ? 'keel' : 'unknown'
  }

  const distinctRepos = new Set(
    (input.affectedRepoIds ?? []).map((r) => r.trim()).filter((r) => r !== ''),
  )
  if (candidate === 'business_project' && distinctRepos.size > 1) {
    return {
      attribution: 'unknown',
      reason: '声称为单仓 business_project 但实测命中多个仓库，信号冲突降级为 unknown',
    }
  }

  if (
    candidate === 'business_project' &&
    input.faultClass === 'systemic_keel_defect' &&
    ns !== 'business_project'
  ) {
    return {
      attribution: 'unknown',
      reason: 'fault_class=systemic_keel_defect 与 business_project 归属冲突，降级为 unknown',
    }
  }

  return {
    attribution: candidate,
    reason: `已按 ${ns !== null ? 'root_cause_code 命名空间' : '受控故障分类'}确认为 ${candidate}`,
  }
}

export function computeSystemicFingerprint(input: {
  readonly attribution: SystemicFaultAttribution
  readonly rootCauseCode: string
  readonly originRepoId: string
}): string {
  // keel / jstack / jspace / external_dependency 跨所有业务仓库共享根因指纹；
  // business_project 与 unknown 按来源仓库隔离，绝不跨无关仓库混淆。
  if (
    input.attribution === 'keel' ||
    input.attribution === 'jstack' ||
    input.attribution === 'jspace' ||
    input.attribution === 'external_dependency'
  ) {
    return sha256CanonicalJson({
      attribution: input.attribution,
      root_cause_code: input.rootCauseCode.trim(),
    })
  }
  return sha256CanonicalJson({
    attribution: input.attribution,
    repo_id: input.originRepoId,
    root_cause_code: input.rootCauseCode.trim(),
  })
}

export function buildSystemicIdempotencyKey(input: {
  readonly fingerprint: string
  readonly epoch: number
}): string {
  return `sys:${input.fingerprint}:e${Math.max(1, Math.trunc(input.epoch))}`
}

export function buildSystemicIssueMarker(idempotencyKey: string, fingerprint: string): string {
  return `<!-- keel:systemic-root-cause:v2 idempotency=${idempotencyKey} fingerprint=${fingerprint} -->`
}

export function extractComponentVersionFor(
  component: SystemicFaultAttribution,
  snapshot: ComponentVersionSnapshot | undefined,
): string | null {
  if (snapshot === undefined) return null
  if (component === 'keel') return isVersionKnown(snapshot.keel) ? snapshot.keel.trim() : null
  if (component === 'jstack') return isVersionKnown(snapshot.jstack) ? snapshot.jstack.trim() : null
  if (component === 'jspace') return isVersionKnown(snapshot.jspace) ? snapshot.jspace.trim() : null
  return isVersionKnown(snapshot.keel) ? snapshot.keel.trim() : null
}

export function parseRequiredFixSpec(
  attribution: SystemicFaultAttribution,
  compatibleFixHint: string | undefined,
  observedComponents: ComponentVersionSnapshot | undefined,
  fixProbeHint?: string,
): SystemicFixRequirement {
  const hint = compatibleFixHint?.trim() ?? ''
  let requiredVersion: string | null = null
  let requiredCapability: string | null = null

  if (hint !== '') {
    const normalizedHint = hint.replace(/:\s*(?:>=\s*)?/g, ':')
    for (const rawToken of normalizedHint.split(/[\s,;]+/)) {
      const token = rawToken.trim()
      if (token === '') continue
      const colonIdx = token.indexOf(':')
      if (colonIdx <= 0) continue
      const prefix = token.slice(0, colonIdx).trim().toLowerCase()
      const value = token.slice(colonIdx + 1).trim()
      if (prefix === 'capability' && value !== '') {
        requiredCapability = value
      } else if (
        ['runtime', 'keel', 'jstack', 'jspace', 'version'].includes(prefix) &&
        value !== ''
      ) {
        requiredVersion = value.replace(/^>=\s*/, '').trim()
      }
    }
  }

  return {
    component: attribution,
    requiredVersion: isVersionKnown(requiredVersion) ? requiredVersion : null,
    requiredCapability,
    observedBrokenVersion: extractComponentVersionFor(attribution, observedComponents),
    fixProbeHint: fixProbeHint?.trim() || null,
  }
}

function normalizeRemoteUrlKey(url: string): string {
  return url
    .trim()
    .toLowerCase()
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '')
}

function findMatchingRegisteredRepo(
  route: SystemicTargetRepoRoute,
  registeredRepos: readonly RegisteredRepoSnapshot[],
): { readonly repo: RegisteredRepoSnapshot | null; readonly reason?: string } {
  const wantId = route.repoId?.trim()
  const wantUrl = route.remoteUrl?.trim()
  if ((wantId === undefined || wantId === '') && (wantUrl === undefined || wantUrl === '')) {
    return { repo: null, reason: '所有者目标仓库映射未填写 repoId 或 remoteUrl' }
  }
  const byId = wantId ? registeredRepos.find((r) => r.id === wantId) : undefined
  const byUrl = wantUrl
    ? registeredRepos.find(
        (r) => normalizeRemoteUrlKey(r.remote_url) === normalizeRemoteUrlKey(wantUrl),
      )
    : undefined
  if (wantId && byId === undefined) {
    return { repo: null, reason: `配置的 target repoId=${wantId} 未注册` }
  }
  if (wantUrl && byUrl === undefined) {
    return { repo: null, reason: `配置的 target remoteUrl 未注册` }
  }
  if (byId !== undefined && byUrl !== undefined && byId.id !== byUrl.id) {
    return { repo: null, reason: '配置的 target repoId 与 remoteUrl 指向不同仓库，拒绝写入' }
  }
  const resolved = byId ?? byUrl ?? null
  return resolved === null ? { repo: null, reason: '目标仓库未注册' } : { repo: resolved }
}

export function resolveAuthorizedTargetRepo(input: {
  readonly attribution: SystemicFaultAttribution
  readonly originRepoId: string
  readonly affectedRepoIds: readonly string[]
  readonly registeredRepos: readonly RegisteredRepoSnapshot[]
  readonly config?: SystemicHealingConfig
}): TargetRepoResolution {
  if (input.attribution === 'unknown') {
    return {
      kind: 'hold_investigate',
      reason: '故障归属为 unknown，按安全策略先调查定位，禁止向任意仓库写修复单',
    }
  }
  if (input.attribution === 'external_dependency') {
    return {
      kind: 'external_wait',
      reason: '故障归属为外部依赖不可用，进入有界退避探针等待而不向代码仓伪造修复单',
    }
  }

  const originRepo = input.registeredRepos.find((r) => r.id === input.originRepoId)
  if (input.attribution === 'business_project') {
    if (input.config?.allowSameRepoBusinessFix === false) {
      return {
        kind: 'rejected_unauthorized',
        reason: '配置明确禁用了同仓业务修复单自动建单',
      }
    }
    const distinctRepos = new Set(input.affectedRepoIds)
    if (
      distinctRepos.size > 1 ||
      (distinctRepos.size === 1 && !distinctRepos.has(input.originRepoId))
    ) {
      return {
        kind: 'rejected_unauthorized',
        reason: 'business_project 故障不允许跨越到其他来源仓库聚合',
      }
    }
    if (originRepo === undefined) {
      return {
        kind: 'rejected_unauthorized',
        reason: `来源仓库 ${input.originRepoId} 未注册，拒绝写入`,
      }
    }
    const labels = Array.from(
      new Set([
        SYSTEMIC_FIX_LABEL,
        ...(originRepo.issue_label.trim() !== '' ? [originRepo.issue_label.trim()] : []),
      ]),
    )
    return {
      kind: 'authorized_repo',
      targetRepo: originRepo,
      targetLabels: labels,
      isCrossRepo: false,
    }
  }

  const route = input.config?.targetRepos?.[input.attribution]
  if (route === undefined) {
    return {
      kind: 'rejected_unauthorized',
      reason: `未配置所有者显式授权的 ${input.attribution} 系统修复目标仓库映射，拒绝向业务仓误路由`,
    }
  }
  if (route.enabled === false) {
    return {
      kind: 'rejected_unauthorized',
      reason: `${input.attribution} 系统修复目标仓库路由已被显式禁用`,
    }
  }
  const matched = findMatchingRegisteredRepo(route, input.registeredRepos)
  if (matched.repo === null) {
    return {
      kind: 'rejected_unauthorized',
      reason: matched.reason ?? `${input.attribution} 目标仓库未注册或映射不合法`,
    }
  }

  const routeLabels = (route.labels ?? []).map((l) => l.trim()).filter((l) => l !== '')
  const fallbackIngressLabel = matched.repo.issue_label.trim()
  const labels = Array.from(
    new Set([
      SYSTEMIC_FIX_LABEL,
      ...(routeLabels.length > 0
        ? routeLabels
        : fallbackIngressLabel !== ''
          ? [fallbackIngressLabel]
          : []),
    ]),
  )

  return {
    kind: 'authorized_repo',
    targetRepo: matched.repo,
    targetLabels: labels,
    isCrossRepo: matched.repo.id !== input.originRepoId,
  }
}

export function isManualPauseError(lastError: string | null | undefined): boolean {
  if (typeof lastError !== 'string' || lastError.length === 0) return false
  return (
    lastError.startsWith('PAUSED:') ||
    lastError.startsWith('PAUSED_BY_USER') ||
    lastError.startsWith('MANUALLY_PAUSED')
  )
}

export interface CandidateSystemicTaskCheckInput {
  readonly status: ManagedTicketStatus
  readonly lastError: string | null
  readonly leaseToken: string | null
  readonly leaseUntilMs: number | null
  readonly controlGeneration: number
  readonly activeFault: ActiveSystemicFaultSnapshot | null
  readonly expectedFingerprint: string
  readonly hasManualPauseEvent: boolean
  readonly latestProgressSeq: number
  readonly nowMs: number
  readonly maxDiagnosisAgeMs?: number
}

/**
 * 严格判定任务是否仍处于可被当前系统故障挂起的活跃故障状态：
 * 绝不挂起已恢复、正在健康推进、显式人工暂停、控制代次已变化或诊断已过期的任务。
 */
export function isCandidateTaskEligibleForSystemicLink(input: CandidateSystemicTaskCheckInput): {
  readonly eligible: boolean
  readonly reason?: string
} {
  if (TERMINAL_STATUSES.has(input.status) || input.status === 'MERGED') {
    return { eligible: false, reason: `任务已处于状态 ${input.status}` }
  }
  if (NON_SYSTEMIC_FORWARD_STATUSES.has(input.status)) {
    return { eligible: false, reason: `任务正在正常交付状态 ${input.status} 推进` }
  }
  if (input.status === 'RUNNING' && input.leaseToken !== null) {
    if (input.leaseUntilMs === null || input.leaseUntilMs > input.nowMs) {
      return { eligible: false, reason: '任务持有活跃租约正在健康执行' }
    }
  }
  if (input.leaseToken !== null && input.status !== 'PAUSED' && input.status !== 'WAITING_HUMAN') {
    return { eligible: false, reason: '任务存在未释放执行租约' }
  }
  if (isManualPauseError(input.lastError) || input.hasManualPauseEvent) {
    return { eligible: false, reason: '任务为显式人工暂停，严禁自动接管或挂起' }
  }
  if (input.lastError?.startsWith(SYSTEMIC_ISSUE_WAIT_PREFIX) === true) {
    return { eligible: false, reason: '任务已挂载系统修复单等待' }
  }
  if (input.lastError?.startsWith(SYSTEMIC_EXTERNAL_WAIT_PREFIX) === true) {
    return { eligible: false, reason: '任务已在外部依赖退避等待中' }
  }
  if (input.lastError?.startsWith(SYSTEMIC_ISOLATED_PREFIX) === true) {
    return { eligible: false, reason: '任务已被隔离退出' }
  }
  if (input.activeFault === null) {
    return { eligible: false, reason: '缺少当前有效系统故障诊断快照' }
  }
  if (input.activeFault.fingerprint !== input.expectedFingerprint) {
    return { eligible: false, reason: '故障指纹不匹配' }
  }
  if (input.activeFault.control_generation !== input.controlGeneration) {
    return { eligible: false, reason: '任务控制代次已变化，旧诊断失效' }
  }
  if (input.latestProgressSeq > input.activeFault.diagnosed_event_seq) {
    return { eligible: false, reason: '任务在诊断后已有新恢复/推进事件，旧诊断已过期' }
  }
  const maxAgeMs = input.maxDiagnosisAgeMs ?? DEFAULT_MAX_DIAGNOSIS_AGE_MS
  const diagnosedMs = Date.parse(input.activeFault.diagnosed_at)
  if (!Number.isFinite(diagnosedMs) || input.nowMs - diagnosedMs > maxAgeMs) {
    return { eligible: false, reason: '系统故障诊断超过有效期' }
  }
  return { eligible: true }
}

export interface SystemicRecoveryEvidenceInput {
  readonly attribution: SystemicFaultAttribution
  readonly issue: IssueBodySnapshot | null
  readonly linkedPullRequests: readonly IssueLinkedPullRequestRef[]
  readonly requiredSpec: SystemicFixRequirement
  readonly currentComponents: ComponentVersionSnapshot
  readonly targetRemoteUrl?: string | null
  readonly checksVerified: boolean
  readonly passedChecks: readonly string[]
  readonly failedChecks: readonly string[]
  readonly fixMergedToTargetBranch: boolean
  readonly probeResult: SystemicFaultProbeResult | null
  readonly appliedUpgradeReceipt?: AppliedUpgradeReceiptEvidence | null
  readonly now: string
}

export type SystemicRecoveryVerdict =
  | 'verified_ready'
  | 'pending_open'
  | 'pending_deploy'
  | 'blocked_closed_unfixed'
  | 'blocked_ci_unverified'
  | 'blocked_unknown_version'
  | 'blocked_probe_failed'

export interface SystemicRecoveryDecision {
  readonly verdict: SystemicRecoveryVerdict
  readonly reason: string
  readonly fixPrNumber: number | null
  readonly fixPrUrl: string | null
  readonly mergeSha: string | null
  readonly loadedVersion: string | null
  readonly evidence?: SystemicFixEvidence
}

export function selectMergedFixPr(
  prs: readonly IssueLinkedPullRequestRef[],
): IssueLinkedPullRequestRef | null {
  const merged = prs.filter(
    (pr) =>
      pr.merged === true &&
      typeof pr.mergeCommitSha === 'string' &&
      SHA40_RE.test(pr.mergeCommitSha),
  )
  if (merged.length === 0) return null
  return merged[merged.length - 1] ?? null
}

function hasNegativeCloseReasonOrLabel(issue: IssueBodySnapshot): boolean {
  if (issue.state !== 'closed') return false
  if (issue.stateReason === 'not_planned' || issue.stateReason === 'duplicate') {
    return true
  }
  const labels = issue.labels ?? []
  return labels.some((label) => CANCEL_OR_DUPLICATE_LABELS.has(label.trim().toLowerCase()))
}

/**
 * 证据驱动恢复 4 道门禁判定：
 *   1. 非取消/重复关闭，且必须存在已合并（mergeCommitSha 为 40 位 SHA）的关联修复 PR；
 *   2. 修复 PR 必须有经核验的 required CI 全绿证据；
 *   3. 对应组件已实际加载兼容版本或已核验能力（绝不因版本号缺失而跳过，也不把已合并未部署当已修复）；
 *   4. 原故障定向探针/回放必须实测通过。
 */
export function evaluateSystemicRecoveryEvidence(
  input: SystemicRecoveryEvidenceInput,
): SystemicRecoveryDecision {
  if (input.attribution === 'external_dependency') {
    if (input.probeResult?.passed) {
      return {
        verdict: 'verified_ready',
        reason: '外部依赖定向健康探针实测通过，允许恢复原任务',
        fixPrNumber: null,
        fixPrUrl: null,
        mergeSha: null,
        loadedVersion: null,
        evidence: {
          issueNumber: null,
          issueState: 'external',
          stateReason: null,
          fixPrNumber: null,
          fixPrUrl: null,
          mergeSha: null,
          checksVerified: true,
          passedChecks: [],
          component: 'external_dependency',
          loadedVersion: null,
          requiredVersion: null,
          capabilityVerified: true,
          probePassed: true,
          probeSummary: input.probeResult.summary,
          verifiedAt: input.now,
        },
      }
    }
    return {
      verdict: 'blocked_probe_failed',
      reason:
        input.probeResult?.detail ??
        input.probeResult?.summary ??
        '外部依赖定向健康探针未通过，维持退避等待',
      fixPrNumber: null,
      fixPrUrl: null,
      mergeSha: null,
      loadedVersion: null,
    }
  }

  if (input.issue === null) {
    return {
      verdict: 'pending_open',
      reason: '尚未查询到远端系统修复单快照',
      fixPrNumber: null,
      fixPrUrl: null,
      mergeSha: null,
      loadedVersion: null,
    }
  }

  if (hasNegativeCloseReasonOrLabel(input.issue)) {
    return {
      verdict: 'blocked_closed_unfixed',
      reason: `系统修复单 #${input.issue.number} 被关闭为 ${input.issue.stateReason ?? 'cancelled/duplicate'}，严禁当作已修复恢复任务`,
      fixPrNumber: null,
      fixPrUrl: null,
      mergeSha: null,
      loadedVersion: null,
    }
  }

  const allPrs = [...(input.issue.linkedPullRequests ?? []), ...input.linkedPullRequests]
  const mergedPr = selectMergedFixPr(allPrs)
  if (mergedPr === null || !input.fixMergedToTargetBranch) {
    if (input.issue.state === 'closed') {
      return {
        verdict: 'blocked_closed_unfixed',
        reason: `系统修复单 #${input.issue.number} 已关闭，但缺少已合并修复 PR/commit 证据，拒绝直接恢复`,
        fixPrNumber: allPrs[0]?.number ?? null,
        fixPrUrl: allPrs[0]?.url ?? null,
        mergeSha: null,
        loadedVersion: null,
      }
    }
    return {
      verdict: 'pending_open',
      reason: `系统修复单 #${input.issue.number} 尚未合入修复 PR`,
      fixPrNumber: allPrs[0]?.number ?? null,
      fixPrUrl: allPrs[0]?.url ?? null,
      mergeSha: null,
      loadedVersion: null,
    }
  }

  const mergeSha = mergedPr.mergeCommitSha ?? null
  const fixPrNumber = mergedPr.number
  const fixPrUrl = mergedPr.url ?? null

  if (!input.checksVerified || input.failedChecks.length > 0) {
    return {
      verdict: 'blocked_ci_unverified',
      reason:
        input.failedChecks.length > 0
          ? `修复 PR #${fixPrNumber} 存在未通过检查（${input.failedChecks.join(', ')}）`
          : `修复 PR #${fixPrNumber} 缺少已核验的 required CI 通过证据`,
      fixPrNumber,
      fixPrUrl,
      mergeSha,
      loadedVersion: null,
    }
  }

  const loadedVersion = extractComponentVersionFor(input.attribution, input.currentComponents)
  const reqVer = input.requiredSpec.requiredVersion
  const reqCap = input.requiredSpec.requiredCapability
  const capOk = reqCap === null ? true : input.currentComponents.capabilities?.[reqCap] === true

  if (
    input.attribution === 'keel' ||
    input.attribution === 'jstack' ||
    input.attribution === 'jspace'
  ) {
    if (!isVersionKnown(loadedVersion)) {
      return {
        verdict: 'blocked_unknown_version',
        reason: `${input.attribution} 当前已加载版本缺失或为 unknown，无法证明修复已部署生效`,
        fixPrNumber,
        fixPrUrl,
        mergeSha,
        loadedVersion: null,
      }
    }
    if (reqVer !== null) {
      const cmp = compareSemver(loadedVersion, reqVer)
      if (cmp !== null ? cmp < 0 : loadedVersion !== reqVer) {
        return {
          verdict: 'pending_deploy',
          reason: `修复 PR #${fixPrNumber} 已合并（${mergeSha?.slice(0, 8)}），但当前 ${input.attribution} 运行版本仍为 ${loadedVersion}（要求 >= ${reqVer}）`,
          fixPrNumber,
          fixPrUrl,
          mergeSha,
          loadedVersion,
        }
      }
    }
    if (!capOk) {
      return {
        verdict: 'pending_deploy',
        reason: `修复 PR #${fixPrNumber} 已合并，但所需能力指纹 ${reqCap} 尚未在当前运行时生效`,
        fixPrNumber,
        fixPrUrl,
        mergeSha,
        loadedVersion,
      }
    }
    const provenance: ComponentDeploymentProvenance =
      input.attribution === 'keel'
        ? {
            component: 'keel',
            loadedVersion,
            loadedCommit: input.currentComponents.keelCommit ?? null,
            loadedDigest: input.currentComponents.keelDigest ?? null,
            manifestStatus: input.currentComponents.keelManifestStatus ?? null,
            sourceRepoAuthority: input.currentComponents.keelSourceRepo ?? null,
            includedMergeShas: input.currentComponents.keelIncludedMergeShas ?? null,
            installedOnDiskDigest: input.currentComponents.keelInstalledDigest ?? null,
          }
        : input.attribution === 'jstack'
          ? {
              component: 'jstack',
              loadedVersion,
              loadedCommit: input.currentComponents.jstackCommit ?? null,
              loadedDigest: input.currentComponents.jstackPackageDigest ?? null,
              manifestStatus: input.currentComponents.jstackManifestStatus ?? null,
              sourceRepoAuthority: input.currentComponents.jstackSourceRepo ?? null,
              includedMergeShas: input.currentComponents.jstackIncludedMergeShas ?? null,
            }
          : {
              component: 'jspace',
              loadedVersion,
              loadedCommit: input.currentComponents.jspaceCommit ?? null,
              loadedDigest: input.currentComponents.jspaceDigest ?? null,
              manifestStatus: input.currentComponents.jspaceManifestStatus ?? null,
              sourceRepoAuthority: input.currentComponents.jspaceSourceRepo ?? null,
              includedMergeShas: input.currentComponents.jspaceIncludedMergeShas ?? null,
            }

    const deployVerification = verifyLoadedComponentDeployment({
      expectedTargetAuthority: input.targetRemoteUrl ?? null,
      fixMergeSha: mergeSha,
      requiredVersion: reqVer,
      observedBrokenVersion: input.requiredSpec.observedBrokenVersion,
      provenance,
      appliedUpgradeReceipt: input.appliedUpgradeReceipt ?? null,
    })
    if (!deployVerification.verified) {
      return {
        verdict: 'pending_deploy',
        reason: `修复 PR #${fixPrNumber}（${mergeSha?.slice(0, 8)}）已合并，但部署溯源未通过（${deployVerification.code}）：${deployVerification.reason}`,
        fixPrNumber,
        fixPrUrl,
        mergeSha,
        loadedVersion,
      }
    }
  } else {
    if (reqVer !== null) {
      if (!isVersionKnown(loadedVersion)) {
        return {
          verdict: 'blocked_unknown_version',
          reason: `已声明兼容版本要求 ${reqVer}，但当前运行版本未知`,
          fixPrNumber,
          fixPrUrl,
          mergeSha,
          loadedVersion: null,
        }
      }
      const cmp = compareSemver(loadedVersion, reqVer)
      if (cmp !== null ? cmp < 0 : loadedVersion !== reqVer) {
        return {
          verdict: 'pending_deploy',
          reason: `兼容运行版本尚未达到要求 ${reqVer}（当前 ${loadedVersion}）`,
          fixPrNumber,
          fixPrUrl,
          mergeSha,
          loadedVersion,
        }
      }
    }
    if (!capOk) {
      return {
        verdict: 'pending_deploy',
        reason: `修复 PR #${fixPrNumber} 已合并，但所需能力指纹 ${reqCap} 尚未在当前运行时生效`,
        fixPrNumber,
        fixPrUrl,
        mergeSha,
        loadedVersion,
      }
    }
  }

  if (input.probeResult === null || !input.probeResult.passed) {
    return {
      verdict: 'blocked_probe_failed',
      reason:
        input.probeResult?.detail ??
        input.probeResult?.summary ??
        `原故障定向探针未通过或缺失，拒绝仅凭关闭/合并恢复原任务`,
      fixPrNumber,
      fixPrUrl,
      mergeSha,
      loadedVersion,
    }
  }

  const evidenceCommit =
    input.attribution === 'keel'
      ? (input.currentComponents.keelCommit ?? null)
      : input.attribution === 'jstack'
        ? (input.currentComponents.jstackCommit ?? null)
        : input.attribution === 'jspace'
          ? (input.currentComponents.jspaceCommit ?? null)
          : null
  const evidenceDigest =
    input.attribution === 'keel'
      ? (input.currentComponents.keelDigest ?? null)
      : input.attribution === 'jstack'
        ? (input.currentComponents.jstackPackageDigest ?? null)
        : input.attribution === 'jspace'
          ? (input.currentComponents.jspaceDigest ?? null)
          : null

  return {
    verdict: 'verified_ready',
    reason: `修复 PR #${fixPrNumber}（${mergeSha?.slice(0, 8)}）已合并、CI 全绿、兼容版本已生效且定向探针通过`,
    fixPrNumber,
    fixPrUrl,
    mergeSha,
    loadedVersion,
    evidence: {
      issueNumber: input.issue.number,
      issueState: input.issue.state,
      stateReason: input.issue.stateReason ?? null,
      fixPrNumber,
      fixPrUrl,
      mergeSha,
      checksVerified: true,
      passedChecks: [...input.passedChecks],
      component: input.attribution,
      loadedVersion,
      ...(evidenceCommit === null ? {} : { loadedCommit: evidenceCommit }),
      ...(evidenceDigest === null ? {} : { loadedDigest: evidenceDigest }),
      ...(input.appliedUpgradeReceipt === undefined || input.appliedUpgradeReceipt === null
        ? {}
        : { upgradeRunId: input.appliedUpgradeReceipt.upgradeId }),
      requiredVersion: reqVer,
      capabilityVerified: capOk,
      probePassed: true,
      ...(input.probeResult.probeKind === undefined
        ? {}
        : { probeKind: input.probeResult.probeKind }),
      ...(input.probeResult.faultEliminationVerified === undefined
        ? {}
        : { faultEliminationVerified: input.probeResult.faultEliminationVerified }),
      ...(input.probeResult.provenFacts === undefined
        ? {}
        : { provenFacts: [...input.probeResult.provenFacts] }),
      probeSummary: input.probeResult.summary,
      verifiedAt: input.now,
    },
  }
}

export function computeNextSystemicBackoffIso(
  failures: number,
  nowMs: number,
  baseMs = DEFAULT_SYSTEMIC_PROBE_BACKOFF_BASE_MS,
  maxMs = DEFAULT_SYSTEMIC_PROBE_BACKOFF_MAX_MS,
): string {
  const exponent = Math.max(0, Math.min(8, Math.trunc(failures) - 1))
  const delay = Math.min(maxMs, baseMs * 2 ** exponent)
  return new Date(nowMs + delay).toISOString()
}

export function shouldIsolateSystemicIncident(input: {
  readonly recoveryFailures: number
  readonly maxRecoveryFailures: number
  readonly nowMs: number
  readonly waitDeadlineAt: string | null
}): boolean {
  if (input.recoveryFailures >= Math.max(1, input.maxRecoveryFailures)) {
    return true
  }
  if (input.waitDeadlineAt !== null) {
    const deadlineMs = Date.parse(input.waitDeadlineAt)
    if (Number.isFinite(deadlineMs) && input.nowMs >= deadlineMs) {
      return true
    }
  }
  return false
}

function componentSignatureForRecurrence(
  attribution: SystemicFaultAttribution,
  snap: ComponentVersionSnapshot,
): string {
  if (attribution === 'keel') {
    return `${snap.keel ?? ''}|${snap.keelCommit ?? ''}|${snap.keelDigest ?? ''}`
  }
  if (attribution === 'jstack') {
    return `${snap.jstack ?? ''}|${snap.jstackCommit ?? ''}|${snap.jstackPackageDigest ?? ''}`
  }
  if (attribution === 'jspace') {
    return `${snap.jspace ?? ''}|${snap.jspaceCommit ?? ''}|${snap.jspaceDigest ?? ''}`
  }
  return [
    snap.keel ?? '',
    snap.keelCommit ?? '',
    snap.jstack ?? '',
    snap.jstackCommit ?? '',
    snap.jspace ?? '',
    snap.jspaceCommit ?? '',
  ].join('|')
}

/** 评估同一系统故障 fingerprint 在终态历史后是否允许进入下一轮修复（如 `e1 -> e2`）及血缘信息。 */
export function evaluateSystemicRecurrenceEligibility(input: {
  readonly priors: readonly PriorSystemicIncidentSnapshot[]
  readonly currentComponents: ComponentVersionSnapshot
  readonly config?: SystemicHealingConfig
}): SystemicRecurrenceVerdict {
  const { priors } = input
  if (priors.length === 0) {
    return { allowed: true, nextEpoch: 1, lineage: null }
  }
  const maxEpochs = Math.max(
    1,
    input.config?.maxIncidentEpochsPerFingerprint ??
      DEFAULT_MAX_SYSTEMIC_INCIDENT_EPOCHS_PER_FINGERPRINT,
  )
  const last = priors[priors.length - 1]
  if (priors.length >= maxEpochs || last === undefined) {
    return {
      allowed: false,
      reasonCode: 'recurrence_budget_exhausted',
      detail: `同指纹系统故障已达最大修复轮次上限（${priors.length}/${maxEpochs}），禁止无限重复建单`,
    }
  }
  const lineage: SystemicRecurrenceLineage = {
    previousIncidentId: last.id,
    priorEpochs: priors.length,
    previousStatus: last.status,
    previousFixMergeSha: last.fix_merge_sha ?? null,
  }
  if (last.status === 'ISOLATED' || last.status === 'CLOSED_UNFIXED') {
    const prevSig = componentSignatureForRecurrence(last.attribution, last.component_fingerprint)
    const currSig = componentSignatureForRecurrence(last.attribution, input.currentComponents)
    if (prevSig === currSig) {
      return {
        allowed: false,
        reasonCode: 'unchanged_isolated_component',
        detail: `上一轮系统故障台账（${last.status}）至今组件版本与构建指纹未变化，拒绝无效复发建单`,
      }
    }
  }
  return {
    allowed: true,
    nextEpoch: priors.length + 1,
    lineage,
  }
}

const CODE_ATTRIBUTION_KEYS: readonly SystemicCodeRepoAttribution[] = ['keel', 'jstack', 'jspace']

/** 严格解析所有者配置的系统修复目标仓库映射（非法 JSON 或字段类型错误一律 fail-closed）。 */
export function parseSystemicTargetReposJson(raw: string): Result<SystemicTargetRepoMap> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return err(
      makeError(
        'CONFIG_INVALID',
        `系统修复目标仓库映射不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
      ),
    )
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return err(makeError('CONFIG_INVALID', '系统修复目标仓库映射顶层必须是 JSON 对象'))
  }
  const obj = parsed as Record<string, unknown>
  const out: Record<string, SystemicTargetRepoRoute> = {}
  for (const [key, val] of Object.entries(obj)) {
    if (!CODE_ATTRIBUTION_KEYS.includes(key as SystemicCodeRepoAttribution)) {
      return err(
        makeError(
          'CONFIG_INVALID',
          `系统修复目标仓库映射不支持的组件键 "${key}"（仅允许 keel / jstack / jspace）`,
        ),
      )
    }
    if (val === null || typeof val !== 'object' || Array.isArray(val)) {
      return err(makeError('CONFIG_INVALID', `目标仓库映射 ${key} 必须是对象`))
    }
    const route = val as Record<string, unknown>
    const repoId =
      typeof route.repoId === 'string' && route.repoId.trim() !== ''
        ? route.repoId.trim()
        : undefined
    const remoteUrl =
      typeof route.remoteUrl === 'string' && route.remoteUrl.trim() !== ''
        ? route.remoteUrl.trim()
        : undefined
    if (route.repoId !== undefined && repoId === undefined) {
      return err(makeError('CONFIG_INVALID', `目标仓库映射 ${key}.repoId 必须是非空字符串`))
    }
    if (repoId !== undefined && !UUID_RE.test(repoId)) {
      return err(makeError('CONFIG_INVALID', `目标仓库映射 ${key}.repoId 不是合法 UUID`))
    }
    if (route.remoteUrl !== undefined && remoteUrl === undefined) {
      return err(makeError('CONFIG_INVALID', `目标仓库映射 ${key}.remoteUrl 必须是非空字符串`))
    }
    if (repoId === undefined && remoteUrl === undefined) {
      return err(
        makeError('CONFIG_INVALID', `目标仓库映射 ${key} 必须至少指定 repoId 或 remoteUrl`),
      )
    }
    if (route.enabled !== undefined && typeof route.enabled !== 'boolean') {
      return err(makeError('CONFIG_INVALID', `目标仓库映射 ${key}.enabled 必须是布尔值`))
    }
    let labels: readonly string[] | undefined
    if (route.labels !== undefined) {
      if (
        !Array.isArray(route.labels) ||
        !route.labels.every((item) => typeof item === 'string' && item.trim() !== '')
      ) {
        return err(makeError('CONFIG_INVALID', `目标仓库映射 ${key}.labels 必须是非空字符串数组`))
      }
      labels = route.labels.map((s) => s.trim())
    }
    out[key] = {
      ...(repoId === undefined ? {} : { repoId }),
      ...(remoteUrl === undefined ? {} : { remoteUrl }),
      ...(labels === undefined ? {} : { labels }),
      ...(route.enabled === undefined ? {} : { enabled: route.enabled }),
    }
  }
  return ok(out as SystemicTargetRepoMap)
}
