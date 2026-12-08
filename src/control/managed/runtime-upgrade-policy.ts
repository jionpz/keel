/**
 * 预授权运行时升级策略、不可变制品溯源与回滚安全预检纯函数模块（#388）。
 *
 * 硬约束：
 * - 纯函数、无 DB/FS/网络/时间副作用；
 * - 严禁仅凭版本号变化（如 `liveAfter !== observedBrokenVersion`）或通道自报 `applied` 推断修复已生效；
 * - 必须同时证明：可信发布清单 + 目标仓 authority 匹配 + `fixMergeSha` 真实包含关系 + 实载进程 digest 一致 + 非降级 + 可回滚迁移。
 */

import { Ajv2020 } from 'ajv/dist/2020.js'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import {
  MANAGED_SCHEMAS,
  type ReleaseManifest,
  type RuntimeUpgradePolicy,
} from '../../generated/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { isMajorV1OrAboveTag } from '../../shared/release-manifest.js'

const ajv = new Ajv2020({ allErrors: true })
const validatePolicySchema = ajv.compile<RuntimeUpgradePolicy>(
  MANAGED_SCHEMAS.runtime_upgrade_policy,
)

const SHA40_RE = /^[a-f0-9]{40}$/
const SHA64_RE = /^[a-f0-9]{64}$/
const DIGEST_RE = /^sha256:[a-f0-9]{64}$/

export type RuntimeUpgradeStatus =
  | 'REQUESTED'
  | 'PREFLIGHT'
  | 'DRAINING'
  | 'APPLYING'
  | 'MIGRATING'
  | 'VERIFYING'
  | 'APPLIED'
  | 'ROLLING_BACK'
  | 'ROLLED_BACK'
  | 'FAILED'
  | 'UNCERTAIN'
  | 'REJECTED'

export const ACTIVE_RUNTIME_UPGRADE_STATUSES: readonly RuntimeUpgradeStatus[] = [
  'REQUESTED',
  'PREFLIGHT',
  'DRAINING',
  'APPLYING',
  'MIGRATING',
  'VERIFYING',
  'ROLLING_BACK',
  'UNCERTAIN',
] as const

export const TERMINAL_RUNTIME_UPGRADE_STATUSES: readonly RuntimeUpgradeStatus[] = [
  'APPLIED',
  'ROLLED_BACK',
  'FAILED',
  'REJECTED',
] as const

export interface ParsedRuntimeUpgradePolicy {
  readonly policy: RuntimeUpgradePolicy
  readonly policyDigest: string
}

/** 校验并规范化所有者预授权升级策略（C1 JSON Schema + 0.x 冻结门禁）。 */
export function parseRuntimeUpgradePolicyJson(raw: string): Result<ParsedRuntimeUpgradePolicy> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `升级策略 JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`,
      ),
    )
  }
  if (!validatePolicySchema(parsed)) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `升级策略 schema 校验失败: ${ajv.errorsText(validatePolicySchema.errors ?? undefined)}`,
      ),
    )
  }
  return ok({
    policy: parsed,
    policyDigest: sha256CanonicalJson(parsed),
  })
}

export function normalizeRepoAuthority(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw
    .trim()
    .toLowerCase()
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '')
  if (trimmed === '') return null
  // 支持 `https://host/owner/repo`、`ssh://git@host/owner/repo`、`git@host:owner/repo` 与 `host/owner/repo`
  const scp = /^[^@/\s]+@([^:/\s]+):(.+)$/.exec(trimmed)
  if (scp !== null) {
    return `${scp[1]}/${(scp[2] ?? '').replace(/^\/+/, '')}`
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed)
      return `${u.host.toLowerCase()}/${u.pathname.replace(/^\/+/, '')}`
    } catch {
      return null
    }
  }
  return trimmed.includes('/') ? trimmed : null
}

function compareSemverBasic(left: string, right: string): number | null {
  const re = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
  const ml = re.exec(left.trim())
  const mr = re.exec(right.trim())
  if (ml === null || mr === null) return null
  for (let i = 1; i <= 3; i++) {
    const a = Number(ml[i])
    const b = Number(mr[i])
    if (a !== b) return a < b ? -1 : 1
  }
  const pl = ml[4]
  const pr = mr[4]
  if (pl === undefined && pr === undefined) return 0
  if (pl === undefined) return 1
  if (pr === undefined) return -1
  return pl === pr ? 0 : pl < pr ? -1 : 1
}

export type DeploymentVerificationCode =
  | 'VERIFIED'
  | 'UNTRUSTED_MANIFEST'
  | 'SOURCE_REPO_MISMATCH'
  | 'FIX_SHA_NOT_CONTAINED'
  | 'ARTIFACT_NOT_LOADED'
  | 'DIGEST_MISMATCH'
  | 'DOWNGRADE_BLOCKED'

export interface ComponentDeploymentProvenance {
  readonly component: 'keel' | 'jstack' | 'jspace'
  readonly loadedVersion: string | null
  readonly loadedCommit: string | null
  readonly loadedDigest: string | null
  readonly manifestStatus?: 'verified' | 'dev_source' | 'tampered' | 'missing' | null
  readonly sourceRepoAuthority?: string | null
  readonly includedMergeShas?: readonly string[] | null
  readonly installedOnDiskDigest?: string | null
  readonly ancestryVerified?: boolean
}

export interface AppliedUpgradeReceiptEvidence {
  readonly upgradeId: string
  readonly component: 'keel' | 'jstack' | 'jspace'
  readonly targetRepoAuthority: string
  readonly fixMergeSha: string
  readonly toVersion: string
  readonly toCommit: string
  readonly toDigest: string
  readonly status: RuntimeUpgradeStatus
}

export interface DeploymentVerificationResult {
  readonly verified: boolean
  readonly code: DeploymentVerificationCode
  readonly reason: string
}

/**
 * 验证目标组件当前实际运行进程是否真正包含并加载了 `fixMergeSha` 的可信发布制品（#388）。
 *
 * 严格阻断：
 * 1) A -> 无关版本 B（版本号变化但 `fixMergeSha` 不在 `includedMergeShas` / 祖先证明 / 已验证升级台账中）
 * 2) 同版本号不同制品 digest（`loadedDigest` 与升级/清单 digest 不一致，或 `manifestStatus !== 'verified'`）
 * 3) 仅安装未加载（磁盘 `installedOnDiskDigest` 已变，但运行进程 `loadedDigest` 仍为旧值）
 * 4) 错仓/错 host 同 SHA 标签（`sourceRepoAuthority` 与目标仓库 authority 不匹配）
 * 5) 降级版本（`loadedVersion < observedBrokenVersion` 或 `< requiredVersion`）
 */
export function verifyLoadedComponentDeployment(input: {
  readonly expectedTargetAuthority: string | null
  readonly fixMergeSha: string | null
  readonly requiredVersion: string | null
  readonly observedBrokenVersion: string | null
  readonly provenance: ComponentDeploymentProvenance
  readonly appliedUpgradeReceipt?: AppliedUpgradeReceiptEvidence | null
}): DeploymentVerificationResult {
  const { provenance, fixMergeSha } = input
  const loadedVer = provenance.loadedVersion?.trim() ?? null
  if (loadedVer === null || loadedVer === '' || loadedVer.toLowerCase() === 'unknown') {
    return {
      verified: false,
      code: 'UNTRUSTED_MANIFEST',
      reason: `${provenance.component} 运行版本缺失或为 unknown，无法证明已加载含修复的可信制品`,
    }
  }

  // 检查“仅安装未加载”漂移
  if (
    provenance.installedOnDiskDigest &&
    provenance.loadedDigest &&
    provenance.installedOnDiskDigest !== provenance.loadedDigest
  ) {
    return {
      verified: false,
      code: 'ARTIFACT_NOT_LOADED',
      reason: `${provenance.component} 磁盘制品 (${provenance.installedOnDiskDigest}) 已变更，但正在运行的进程仍加载旧制品 (${provenance.loadedDigest})`,
    }
  }

  // 若存在修复 merge SHA，必须校验可信制品来源、目标仓 authority、SHA 包含关系与实载 digest
  if (fixMergeSha !== null) {
    const normalizedMergeSha = fixMergeSha.toLowerCase()
    const receipt = input.appliedUpgradeReceipt ?? null
    const receiptMatches =
      receipt !== null &&
      receipt.status === 'APPLIED' &&
      receipt.component === provenance.component &&
      receipt.fixMergeSha.toLowerCase() === normalizedMergeSha

    // 1) 必须具备可信已验证清单，或有已核验 APPLIED 台账且 live digest 严格等于台账 toDigest
    const hasVerifiedManifest = provenance.manifestStatus === 'verified'
    if (!hasVerifiedManifest && !receiptMatches) {
      return {
        verified: false,
        code: 'UNTRUSTED_MANIFEST',
        reason: `${provenance.component} 缺少已验证的不可变发布清单（status=${provenance.manifestStatus ?? 'missing'}），拒绝仅凭版本号或无来源探针解除系统故障`,
      }
    }

    // 2) 运行进程必须携带真实 digest 与 commit，不可空悬或与 APPLIED 台账不一致
    const liveDigest = provenance.loadedDigest?.trim() ?? null
    const liveCommit = provenance.loadedCommit?.trim().toLowerCase() ?? null
    if (
      liveDigest === null ||
      liveDigest === '' ||
      liveCommit === null ||
      !SHA40_RE.test(liveCommit)
    ) {
      return {
        verified: false,
        code: 'DIGEST_MISMATCH',
        reason: `${provenance.component} 正在运行进程缺少实载 runtime_digest 或 source_commit`,
      }
    }
    if (
      receiptMatches &&
      (liveDigest !== receipt.toDigest || liveCommit !== receipt.toCommit.toLowerCase())
    ) {
      return {
        verified: false,
        code: 'ARTIFACT_NOT_LOADED',
        reason: `升级台账记录已应用 ${receipt.toDigest}，但实载进程仍为 ${liveDigest}（commit=${liveCommit}）`,
      }
    }

    // 3) 目标仓库 authority 隔离校验（防错仓 / 错 host 同 SHA 标签欺骗）
    const expectedAuth = normalizeRepoAuthority(input.expectedTargetAuthority)
    const liveAuth = normalizeRepoAuthority(
      provenance.sourceRepoAuthority ?? receipt?.targetRepoAuthority ?? null,
    )
    if (expectedAuth !== null && (liveAuth === null || liveAuth !== expectedAuth)) {
      return {
        verified: false,
        code: 'SOURCE_REPO_MISMATCH',
        reason: `已加载制品来源仓库 (${liveAuth ?? 'unknown'}) 与系统修复目标仓库 (${expectedAuth}) 不匹配`,
      }
    }

    // 4) fixMergeSha 包含关系校验（防 A -> 无关版本 B 绕过）
    const mergeContained =
      liveCommit === normalizedMergeSha ||
      (provenance.includedMergeShas?.some((s) => s.toLowerCase() === normalizedMergeSha) ??
        false) ||
      provenance.ancestryVerified === true ||
      receiptMatches
    if (!mergeContained) {
      return {
        verified: false,
        code: 'FIX_SHA_NOT_CONTAINED',
        reason: `实载制品 (commit=${liveCommit.slice(0, 8)}, digest=${liveDigest.slice(0, 19)}) 未包含修复提交 ${normalizedMergeSha.slice(0, 8)}`,
      }
    }
  }

  // 5) 非降级与要求版本单调性检查
  if (
    input.observedBrokenVersion !== null &&
    input.observedBrokenVersion !== '' &&
    input.observedBrokenVersion !== 'unknown'
  ) {
    const cmpBroken = compareSemverBasic(loadedVer, input.observedBrokenVersion)
    if (cmpBroken !== null && cmpBroken < 0) {
      return {
        verified: false,
        code: 'DOWNGRADE_BLOCKED',
        reason: `禁止版本降级（当前=${loadedVer} < 故障版本=${input.observedBrokenVersion}）作为系统故障修复证据`,
      }
    }
  }
  if (input.requiredVersion !== null && input.requiredVersion !== '') {
    const cmpReq = compareSemverBasic(loadedVer, input.requiredVersion)
    if (cmpReq !== null ? cmpReq < 0 : loadedVer !== input.requiredVersion) {
      return {
        verified: false,
        code: 'DOWNGRADE_BLOCKED',
        reason: `当前运行版本 ${loadedVer} 未满足目标版本 >= ${input.requiredVersion}`,
      }
    }
  }

  return {
    verified: true,
    code: 'VERIFIED',
    reason: `${provenance.component} 已验证加载含修复 ${fixMergeSha?.slice(0, 8) ?? 'n/a'} 的可信制品`,
  }
}

export interface MigrationSafetyCheckResult {
  readonly safe: boolean
  readonly unsafeFiles: readonly string[]
  readonly reason: string
}

/** 预检待升级版本的增量迁移是否可安全与回滚兼容（禁止不可逆 DDL）。 */
export function checkMigrationsRollbackSafe(
  fromFiles: readonly { readonly id: string; readonly additive_only: boolean }[],
  toFiles: readonly { readonly id: string; readonly additive_only: boolean }[],
): MigrationSafetyCheckResult {
  const fromIds = new Set(fromFiles.map((f) => f.id))
  const unsafe = toFiles.filter((f) => !fromIds.has(f.id) && !f.additive_only).map((f) => f.id)
  if (unsafe.length > 0) {
    return {
      safe: false,
      unsafeFiles: unsafe,
      reason: `发现不可逆数据库迁移 [${unsafe.join(', ')}]，拒绝自动升级与自动回滚假设`,
    }
  }
  return {
    safe: true,
    unsafeFiles: [],
    reason: '新增迁移均为 additive_only，支持安全受控升级',
  }
}

export interface UpgradeAuthorizationDecision {
  readonly authorized: boolean
  readonly code: string
  readonly reason: string
}

/** 判定候选发行制品是否满足所有者预授权策略、预算与隔离约束（#388）。 */
export function evaluateUpgradeAuthorization(input: {
  readonly policy: RuntimeUpgradePolicy | null
  readonly component: 'keel' | 'jstack' | 'jspace'
  readonly installRoot: string
  readonly expectedTargetRepoAuthority: string
  readonly fixMergeSha: string
  readonly candidateManifest: ReleaseManifest
  readonly candidateArchiveSha256: string
  readonly currentVersion: string | null
  readonly currentMigrations?: readonly { readonly id: string; readonly additive_only: boolean }[]
  readonly hasRollbackTarget: boolean
  readonly quarantinedTarget: boolean
  readonly attemptsForIncident: number
  readonly cooldownUntilIso: string | null
  readonly nowIso: string
}): UpgradeAuthorizationDecision {
  const { policy, candidateManifest } = input
  if (policy === null || !policy.enabled) {
    return {
      authorized: false,
      code: 'UPGRADE_NOT_PREAUTHORIZED',
      reason: '所有者未开启预授权自动升级策略',
    }
  }
  if (!policy.allowed_components.includes(input.component)) {
    return {
      authorized: false,
      code: 'COMPONENT_NOT_ALLOWED',
      reason: `策略 ${policy.policy_id} 未授权升级组件 ${input.component}`,
    }
  }
  if (!policy.allowed_install_roots.includes(input.installRoot)) {
    return {
      authorized: false,
      code: 'INSTALL_ROOT_NOT_ALLOWED',
      reason: `安装目录 ${input.installRoot} 不在预授权 allowlist 内`,
    }
  }
  if (
    isMajorV1OrAboveTag(candidateManifest.tag) ||
    isMajorV1OrAboveTag(candidateManifest.package_version)
  ) {
    return {
      authorized: false,
      code: 'V1_FROZEN_REJECTED',
      reason: `0.x 冻结约束拒绝自动升级至未授权版本 ${candidateManifest.tag}`,
    }
  }
  if (
    candidateManifest.release_channel === 'stable' ||
    !policy.allowed_release_channels.includes(candidateManifest.release_channel)
  ) {
    return {
      authorized: false,
      code: 'CHANNEL_NOT_ALLOWED',
      reason: `发布渠道 ${candidateManifest.release_channel} 不在策略允许范围`,
    }
  }

  const expectedAuth = normalizeRepoAuthority(input.expectedTargetRepoAuthority)
  const manifestAuth = normalizeRepoAuthority(candidateManifest.source_repo)
  if (expectedAuth === null || manifestAuth === null || expectedAuth !== manifestAuth) {
    return {
      authorized: false,
      code: 'SOURCE_REPO_MISMATCH',
      reason: `候选清单 source_repo (${manifestAuth ?? 'null'}) 与目标仓库 (${expectedAuth ?? 'null'}) 不一致`,
    }
  }
  const trustedSourceMatch = policy.trusted_release_sources.some(
    (s) =>
      s.component === input.component && normalizeRepoAuthority(s.repo_authority) === manifestAuth,
  )
  if (!trustedSourceMatch) {
    return {
      authorized: false,
      code: 'UNTRUSTED_RELEASE_SOURCE',
      reason: `仓库 ${manifestAuth} 不在组件 ${input.component} 的可信发布源清单内`,
    }
  }

  const fixSha = input.fixMergeSha.toLowerCase()
  const containsFix =
    candidateManifest.source_commit.toLowerCase() === fixSha ||
    candidateManifest.included_merge_shas.some((s) => s.toLowerCase() === fixSha)
  if (!containsFix) {
    return {
      authorized: false,
      code: 'FIX_SHA_NOT_CONTAINED',
      reason: `候选制品 (${candidateManifest.tag}) 未包含修复提交 ${fixSha.slice(0, 8)}`,
    }
  }

  if (
    !SHA64_RE.test(input.candidateArchiveSha256) ||
    !DIGEST_RE.test(candidateManifest.runtime_digest) ||
    candidateManifest.archive?.sha256.toLowerCase() !== input.candidateArchiveSha256.toLowerCase()
  ) {
    return {
      authorized: false,
      code: 'ARCHIVE_DIGEST_MISMATCH',
      reason: '候选归档 SHA-256 与清单摘要不匹配',
    }
  }

  if (input.currentVersion !== null) {
    const cmp = compareSemverBasic(candidateManifest.package_version, input.currentVersion)
    if (cmp !== null && cmp < 0) {
      return {
        authorized: false,
        code: 'DOWNGRADE_REJECTED',
        reason: `拒绝自动降级 ${input.currentVersion} -> ${candidateManifest.package_version}`,
      }
    }
  }

  if (policy.rollback_required && !input.hasRollbackTarget) {
    return {
      authorized: false,
      code: 'ROLLBACK_TARGET_MISSING',
      reason: '策略要求可验证回滚目标，但当前未找到可恢复的既有版本快照',
    }
  }

  if (!policy.allow_irreversible_migrations && candidateManifest.migrations !== undefined) {
    const migCheck = checkMigrationsRollbackSafe(
      input.currentMigrations ?? [],
      candidateManifest.migrations.files,
    )
    if (!migCheck.safe) {
      return {
        authorized: false,
        code: 'IRREVERSIBLE_MIGRATION_BLOCKED',
        reason: migCheck.reason,
      }
    }
  }

  if (input.quarantinedTarget) {
    return {
      authorized: false,
      code: 'TARGET_QUARANTINED',
      reason: `候选制品 ${candidateManifest.runtime_digest} 已在历史失败/回滚中隔离，禁止自升级死循环`,
    }
  }

  if (input.attemptsForIncident >= policy.max_attempts_per_incident) {
    return {
      authorized: false,
      code: 'UPGRADE_ATTEMPT_LIMIT_REACHED',
      reason: `该故障升级次数已达上限 (${input.attemptsForIncident}/${policy.max_attempts_per_incident})`,
    }
  }

  if (input.cooldownUntilIso !== null) {
    const cdMs = Date.parse(input.cooldownUntilIso)
    const nowMs = Date.parse(input.nowIso)
    if (Number.isFinite(cdMs) && Number.isFinite(nowMs) && nowMs < cdMs) {
      return {
        authorized: false,
        code: 'UPGRADE_COOLDOWN_ACTIVE',
        reason: `升级冷却期尚未结束（until ${input.cooldownUntilIso}）`,
      }
    }
  }

  return {
    authorized: true,
    code: 'AUTHORIZED',
    reason: `已通过策略 ${policy.policy_id} 预授权升级检查`,
  }
}
