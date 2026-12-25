/**
 * 不可变发布产物身份、校验与发布/CI 门禁纯函数工具（#391 / #388）。
 *
 * 约定：
 * - 两层哈希避免自引用死锁：
 *   1) `runtime_digest` 仅对安装载荷（package.json、pnpm-lock.yaml、dist、migrations、config、
 *      SOURCE_COMMIT、VERSION）按规范路径+内容计算，写入包内 `RELEASE_MANIFEST.json`；
 *   2) `archive.sha256` 对最终 `.tar.gz` 压缩包计算，仅写入外部伴随资产 `keel-<tag>.manifest.json`。
 * - 任何签名/摘要缺失、篡改、同 tag 不同 digest 或未授权 1.x 发布一律 fail-closed 拒绝。
 */

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, posix } from 'node:path'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { err, makeError, ok, type Result } from '../contracts/errors.js'
import { MANAGED_SCHEMAS, type ReleaseManifest } from '../generated/managed.js'

const SHA40_RE = /^[a-f0-9]{40}$/
const SHA64_RE = /^[a-f0-9]{64}$/
const SEMVER_TAG_RE = /^v(\d+)\.(\d+)\.(\d+)(?:[-.][0-9A-Za-z.]+)?$/

const PAYLOAD_ROOT_FILES = ['SOURCE_COMMIT', 'VERSION', 'package.json', 'pnpm-lock.yaml'] as const
const PAYLOAD_DIRS = ['config', 'dist', 'migrations'] as const

const DESTRUCTIVE_SQL_PATTERNS: readonly RegExp[] = [
  /\bDROP\s+TABLE\b/i,
  /\bDROP\s+COLUMN\b/i,
  /\bALTER\s+TABLE\b[\s\S]*?\bALTER\s+COLUMN\b[\s\S]*?\bTYPE\b/i,
  /\bTRUNCATE\b/i,
  /\bDELETE\s+FROM\b/i,
]

const ajv = new Ajv2020({ allErrors: true })
const validateManifestSchema = ajv.compile<ReleaseManifest>(MANAGED_SCHEMAS.release_manifest)

export function validateReleaseManifest(value: unknown): Result<ReleaseManifest> {
  if (!validateManifestSchema(value)) {
    return err(
      makeError('SCHEMA_VIOLATION', ajv.errorsText(validateManifestSchema.errors ?? undefined)),
    )
  }
  return ok(value)
}

function walkSortedFiles(rootDir: string, relBase: string, out: string[]): void {
  const full = join(rootDir, relBase)
  if (!existsSync(full)) return
  const entries = readdirSync(full, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'RELEASE_MANIFEST.json') continue
    const rel = relBase === '' ? entry.name : posix.join(relBase, entry.name)
    if (entry.isDirectory()) {
      walkSortedFiles(rootDir, rel, out)
    } else if (entry.isFile()) {
      out.push(rel)
    }
  }
}

/** 计算给定安装/暂存目录的规范 payload SHA-256（`sha256:<64-hex>`）。 */
export function computeDirectoryRuntimeDigest(stageDir: string): string {
  const files: string[] = []
  for (const file of PAYLOAD_ROOT_FILES) {
    const abs = join(stageDir, file)
    if (existsSync(abs) && statSync(abs).isFile()) {
      files.push(file)
    }
  }
  for (const dir of PAYLOAD_DIRS) {
    walkSortedFiles(stageDir, dir, files)
  }
  files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

  const hash = createHash('sha256')
  for (const rel of files) {
    const bytes = readFileSync(join(stageDir, rel))
    hash.update(`${rel}\0${bytes.length}\0`, 'utf8')
    hash.update(bytes)
  }
  return `sha256:${hash.digest('hex')}`
}

export function sha256FileHex(filePath: string): string {
  const hash = createHash('sha256')
  hash.update(readFileSync(filePath))
  return hash.digest('hex')
}

export function stripSqlComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\r\n]*/g, ' ')
}

export interface AnalyzedMigrationFile {
  readonly id: string
  readonly sha256: string
  readonly additive_only: boolean
}

export interface AnalyzedMigrationsSummary {
  readonly latest_id: string | null
  readonly count: number
  readonly digest: string
  readonly files: AnalyzedMigrationFile[]
}

/** 扫描 migrations 目录，计算每个迁移的 SHA-256 及是否仅增量可安全共存（用于升级/回滚预检）。 */
export function analyzeMigrationFiles(migrationsDir: string): AnalyzedMigrationsSummary {
  if (!existsSync(migrationsDir)) {
    const emptyDigest = createHash('sha256').update('', 'utf8').digest('hex')
    return { latest_id: null, count: 0, digest: `sha256:${emptyDigest}`, files: [] }
  }
  const entries = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

  const combined = createHash('sha256')
  const files: AnalyzedMigrationFile[] = []
  for (const name of entries) {
    const rawBytes = readFileSync(join(migrationsDir, name))
    const fileSha = createHash('sha256').update(rawBytes).digest('hex')
    const sqlNoComments = stripSqlComments(rawBytes.toString('utf8'))
    const destructive = DESTRUCTIVE_SQL_PATTERNS.some((pattern) => pattern.test(sqlNoComments))
    combined.update(`${name}\0${fileSha}\0`, 'utf8')
    files.push({
      id: name,
      sha256: `sha256:${fileSha}`,
      additive_only: !destructive,
    })
  }
  const latest = files.length > 0 ? (files[files.length - 1]?.id ?? null) : null
  return {
    latest_id: latest,
    count: files.length,
    digest: `sha256:${combined.digest('hex')}`,
    files,
  }
}

export interface BuildReleaseManifestInput {
  readonly stageDir: string
  readonly tag: string
  readonly packageVersion: string
  readonly releaseChannel: 'candidate' | '0.x' | 'stable'
  readonly productionCertified?: boolean
  readonly sourceCommit: string
  readonly sourceRepo: string
  readonly sourceBranch: string
  readonly includedMergeShas: readonly string[]
  readonly builtAt: string
  readonly nodeEngine: string
  readonly packageManager: string
  readonly archive?: {
    readonly filename: string
    readonly sha256: string
    readonly size_bytes: number
  }
  readonly verification?: {
    readonly ci_workflow_run_id?: string | null
    readonly ci_workflow_run_url?: string | null
    readonly ci_head_sha: string
    readonly checks_passed: readonly string[]
  }
}

export function buildReleaseManifest(input: BuildReleaseManifestInput): Result<ReleaseManifest> {
  const defaultRoutePkgPath = join(input.stageDir, 'config', 'default-route-package.json')
  const lockfilePath = join(input.stageDir, 'pnpm-lock.yaml')
  const defaultRoutePkgSha = existsSync(defaultRoutePkgPath)
    ? `sha256:${sha256FileHex(defaultRoutePkgPath)}`
    : `sha256:${createHash('sha256').update('', 'utf8').digest('hex')}`
  const lockfileSha = existsSync(lockfilePath)
    ? `sha256:${sha256FileHex(lockfilePath)}`
    : `sha256:${createHash('sha256').update('', 'utf8').digest('hex')}`

  const manifest: ReleaseManifest = {
    schema_version: '1.0',
    format: 'keel-release-manifest/v1',
    tag: input.tag,
    package_version: input.packageVersion,
    release_channel: input.releaseChannel,
    production_certified: input.productionCertified ?? false,
    source_commit: input.sourceCommit,
    source_repo: input.sourceRepo,
    source_branch: input.sourceBranch,
    included_merge_shas: [...new Set(input.includedMergeShas)].filter((s) => SHA40_RE.test(s)),
    built_at: input.builtAt,
    node_engine: input.nodeEngine,
    package_manager: input.packageManager,
    runtime_digest: computeDirectoryRuntimeDigest(input.stageDir),
    migrations: analyzeMigrationFiles(join(input.stageDir, 'migrations')),
    component_digests: {
      default_route_package_sha256: defaultRoutePkgSha,
      lockfile_sha256: lockfileSha,
    },
    ...(input.archive === undefined ? {} : { archive: input.archive }),
    ...(input.verification === undefined
      ? {}
      : {
          verification: {
            ...(input.verification.ci_workflow_run_id === undefined
              ? {}
              : { ci_workflow_run_id: input.verification.ci_workflow_run_id }),
            ...(input.verification.ci_workflow_run_url === undefined
              ? {}
              : { ci_workflow_run_url: input.verification.ci_workflow_run_url }),
            ci_head_sha: input.verification.ci_head_sha,
            checks_passed: [...input.verification.checks_passed],
          },
        }),
  }

  return validateReleaseManifest(manifest)
}

export type InstalledManifestVerification =
  | { readonly status: 'verified'; readonly manifest: ReleaseManifest }
  | { readonly status: 'missing' }
  | {
      readonly status: 'tampered'
      readonly reason: string
      readonly manifest?: ReleaseManifest
    }

/** 校验已安装目录内的 RELEASE_MANIFEST.json 与磁盘载荷是否真实一致。 */
export function verifyInstalledReleaseManifest(
  installRoot: string,
  externalManifest?: ReleaseManifest,
): InstalledManifestVerification {
  const manifestPath = join(installRoot, 'RELEASE_MANIFEST.json')
  if (!existsSync(manifestPath)) {
    return { status: 'missing' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    return {
      status: 'tampered',
      reason: `RELEASE_MANIFEST.json JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const validated = validateReleaseManifest(parsed)
  if (!validated.ok) {
    return {
      status: 'tampered',
      reason: `RELEASE_MANIFEST.json schema 校验失败: ${validated.error.detail}`,
    }
  }
  const manifest = validated.value

  const versionFile = join(installRoot, 'VERSION')
  if (existsSync(versionFile)) {
    const versionOnDisk = readFileSync(versionFile, 'utf8').trim()
    if (versionOnDisk !== manifest.tag) {
      return {
        status: 'tampered',
        reason: `VERSION (${versionOnDisk}) 与 RELEASE_MANIFEST.tag (${manifest.tag}) 不一致`,
        manifest,
      }
    }
  }

  const commitFile = join(installRoot, 'SOURCE_COMMIT')
  if (existsSync(commitFile)) {
    const commitOnDisk = readFileSync(commitFile, 'utf8').trim().toLowerCase()
    if (commitOnDisk !== manifest.source_commit) {
      return {
        status: 'tampered',
        reason: `SOURCE_COMMIT (${commitOnDisk}) 与 RELEASE_MANIFEST.source_commit (${manifest.source_commit}) 不一致`,
        manifest,
      }
    }
  }

  const pkgFile = join(installRoot, 'package.json')
  if (existsSync(pkgFile)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgFile, 'utf8')) as { version?: unknown }
      if (pkg.version !== manifest.package_version) {
        return {
          status: 'tampered',
          reason: `package.json version (${String(pkg.version)}) 与 RELEASE_MANIFEST.package_version (${manifest.package_version}) 不一致`,
          manifest,
        }
      }
    } catch {
      return {
        status: 'tampered',
        reason: 'package.json 不可解析',
        manifest,
      }
    }
  }

  const actualDigest = computeDirectoryRuntimeDigest(installRoot)
  if (actualDigest !== manifest.runtime_digest) {
    return {
      status: 'tampered',
      reason: `安装目录载荷摘要不匹配: 实际 ${actualDigest} != 清单 ${manifest.runtime_digest}`,
      manifest,
    }
  }

  if (externalManifest !== undefined) {
    if (
      externalManifest.tag !== manifest.tag ||
      externalManifest.package_version !== manifest.package_version ||
      externalManifest.source_commit !== manifest.source_commit ||
      externalManifest.runtime_digest !== manifest.runtime_digest
    ) {
      return {
        status: 'tampered',
        reason: '外部发布清单与包内 RELEASE_MANIFEST.json 不一致',
        manifest,
      }
    }
  }

  return { status: 'verified', manifest }
}

export function isMajorV1OrAboveTag(tagOrVersion: string): boolean {
  const normalized = tagOrVersion.startsWith('v') ? tagOrVersion : `v${tagOrVersion}`
  const match = SEMVER_TAG_RE.exec(normalized)
  if (!match) return false
  return Number(match[1]) >= 1
}

export interface ReleaseImmutabilityDecision {
  readonly action: 'create' | 'idempotent_noop' | 'reject'
  readonly reason: string
}

/** 判断同 tag Release 是否可新建、幂等重试或因不可变冲突拒绝覆盖（#391）。 */
export function evaluateReleasePublishImmutability(input: {
  readonly tag: string
  readonly candidateManifest: unknown
  readonly candidateArchiveSha256: string
  readonly existingReleasePresent: boolean
  readonly existingManifest?: unknown
  readonly existingArchiveSha256?: string | null
  readonly allowMajorV1?: boolean
}): ReleaseImmutabilityDecision {
  if (!SEMVER_TAG_RE.test(input.tag)) {
    return { action: 'reject', reason: `非法发行 tag 格式: ${input.tag}` }
  }
  if (!SHA64_RE.test(input.candidateArchiveSha256)) {
    return { action: 'reject', reason: '候选 archive SHA-256 格式非法' }
  }
  if (input.allowMajorV1 !== true && isMajorV1OrAboveTag(input.tag)) {
    return {
      action: 'reject',
      reason: `0.x 冻结约束拒绝未显式授权的 1.0+ 发布 tag: ${input.tag}`,
    }
  }

  const parsedCandidate = validateReleaseManifest(input.candidateManifest)
  if (!parsedCandidate.ok) {
    return { action: 'reject', reason: `候选清单校验失败: ${parsedCandidate.error.detail}` }
  }
  const cand = parsedCandidate.value
  if (cand.tag !== input.tag || `v${cand.package_version}` !== input.tag) {
    return {
      action: 'reject',
      reason: `候选清单版本与 tag 不匹配: tag=${cand.tag}, package_version=${cand.package_version}, expected=${input.tag}`,
    }
  }
  if (cand.archive === undefined || cand.archive.sha256 !== input.candidateArchiveSha256) {
    return { action: 'reject', reason: '候选清单未绑定匹配的 archive.sha256' }
  }
  if (input.allowMajorV1 !== true && isMajorV1OrAboveTag(cand.package_version)) {
    return {
      action: 'reject',
      reason: `0.x 冻结约束拒绝未显式授权的 1.0+ 版本号: ${cand.package_version}`,
    }
  }

  if (!input.existingReleasePresent) {
    return { action: 'create', reason: `Tag ${input.tag} 尚未发布，允许创建不可变 Release。` }
  }

  if (input.existingManifest === undefined || input.existingManifest === null) {
    return {
      action: 'reject',
      reason: `Tag ${input.tag} 已存在 Release 但缺少可验证 manifest.json，拒绝覆盖历史制品（需发新 0.x 版本）`,
    }
  }
  const parsedExisting = validateReleaseManifest(input.existingManifest)
  if (!parsedExisting.ok) {
    return {
      action: 'reject',
      reason: `Tag ${input.tag} 已有 manifest.json 无效，拒绝覆盖: ${parsedExisting.error.detail}`,
    }
  }
  const existing = parsedExisting.value

  if (existing.source_commit !== cand.source_commit) {
    return {
      action: 'reject',
      reason: `禁止同 tag 移动/替换源提交: 已有=${existing.source_commit}, 候选=${cand.source_commit}`,
    }
  }
  if (existing.runtime_digest !== cand.runtime_digest) {
    return {
      action: 'reject',
      reason: `禁止同 tag 覆盖不同 runtime_digest: 已有=${existing.runtime_digest}, 候选=${cand.runtime_digest}`,
    }
  }
  if (
    existing.archive === undefined ||
    existing.archive.sha256 !== input.candidateArchiveSha256 ||
    (input.existingArchiveSha256 !== undefined &&
      input.existingArchiveSha256 !== null &&
      input.existingArchiveSha256 !== input.candidateArchiveSha256)
  ) {
    return {
      action: 'reject',
      reason: `禁止同 tag 覆盖不同 archive SHA-256: 已有=${existing.archive?.sha256 ?? input.existingArchiveSha256 ?? 'missing'}, 候选=${input.candidateArchiveSha256}`,
    }
  }

  return {
    action: 'idempotent_noop',
    reason: `Tag ${input.tag} 已存在完全一致的不可变制品 (commit=${cand.source_commit}, runtime_digest=${cand.runtime_digest})，幂等跳过覆盖。`,
  }
}

export interface CiCheckRunObservation {
  readonly name: string
  readonly head_sha: string
  readonly status: string
  readonly conclusion: string | null
}

export interface CiGateEvaluationResult {
  readonly passed: boolean
  readonly blockers: readonly string[]
}

/** 校验精确提交 SHA 的 CI 检查结果，拒绝旧 SHA 绿灯、取消、失败或缺失检查（#391）。 */
export function evaluateCiGateForRelease(input: {
  readonly expectedSha: string
  readonly headSha: string
  readonly tag: string
  readonly packageVersion: string
  readonly onMainBranch: boolean
  readonly requiredChecks: readonly string[]
  readonly checkRuns: readonly CiCheckRunObservation[]
  readonly allowNonMain?: boolean
  readonly allowMajorV1?: boolean
}): CiGateEvaluationResult {
  const blockers: string[] = []
  if (!SHA40_RE.test(input.expectedSha)) {
    blockers.push(`expectedSha 非法: ${input.expectedSha}`)
  }
  if (input.headSha.toLowerCase() !== input.expectedSha.toLowerCase()) {
    blockers.push(`checkout HEAD (${input.headSha}) 与目标 SHA (${input.expectedSha}) 不一致`)
  }
  if (!SEMVER_TAG_RE.test(input.tag)) {
    blockers.push(`非法发行 tag: ${input.tag}`)
  } else if (`v${input.packageVersion}` !== input.tag) {
    blockers.push(`版本不一致: package.json=${input.packageVersion} vs tag=${input.tag}`)
  }
  if (
    input.allowMajorV1 !== true &&
    (isMajorV1OrAboveTag(input.tag) || isMajorV1OrAboveTag(input.packageVersion))
  ) {
    blockers.push(`0.x 冻结约束拒绝未显式授权的 1.0+ 版本: tag=${input.tag}`)
  }
  if (!input.onMainBranch && input.allowNonMain !== true) {
    blockers.push(`源提交 ${input.expectedSha} 不在主线分支 main 上`)
  }

  for (const required of input.requiredChecks) {
    const exactMatches = input.checkRuns.filter(
      (run) =>
        run.name === required && run.head_sha.toLowerCase() === input.expectedSha.toLowerCase(),
    )
    if (exactMatches.length === 0) {
      blockers.push(`缺少精确提交 ${input.expectedSha} 的必需检查: ${required}`)
      continue
    }
    const succeeded = exactMatches.some(
      (run) => run.status === 'completed' && run.conclusion === 'success',
    )
    if (!succeeded) {
      const latest = exactMatches[exactMatches.length - 1]
      blockers.push(
        `精确提交 ${input.expectedSha} 的检查 ${required} 未成功: status=${latest?.status ?? 'unknown'}, conclusion=${latest?.conclusion ?? 'null'}`,
      )
    }
  }

  return {
    passed: blockers.length === 0,
    blockers,
  }
}
