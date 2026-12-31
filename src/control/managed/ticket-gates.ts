import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { PoolClient } from 'pg'
import { err, errorFrom, makeError, ok, type Result } from '../../contracts/errors.js'
import type {
  ManagedExecutionProvenance,
  ManagedTicketDecisionRunner,
  ManagedTicketStageName,
  ManagedTicketStageRecord,
  ManagedTicketStageRunner,
  ManagedTicketTask,
  ManagedWorkflowPlanRunner,
} from '../../contracts/managed.js'
import type { ProjectVerificationRunner } from '../../contracts/project-verification.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import type { RequiredCheckGateway } from '../../contracts/required-checks.js'
import type { Usage } from '../../contracts/types.js'
import { asRole } from '../../fact/db.js'
import {
  collectConfiguredGitHubSecrets,
  gitAuthSecrets,
  readTokenFromEnv,
  redactSecrets,
} from '../../fact/github-auth.js'
import type {
  JstackTicketPackage,
  ManagedActionIntent,
  ManagedTicketStageResult,
} from '../../generated/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { sliceJsonEscapedUtf8, sliceUtf8Head } from '../../shared/fault-capsule.js'
import { managedExecutionLeaseSeconds } from '../../shared/managed-limits.js'
import { inspectWorkspaceIsolation } from '../../shared/private-git.js'
import { redactSecretsInText } from '../../shared/redact.js'
import { matchesProtectedPath } from '../../shared/redline-policy.js'
import {
  isCleanRepoPathCandidate,
  stripRepoPathLineRef,
  stripScopePathTrailingSlashes,
} from '../../shared/scope-paths.js'
import type { RecoveryBinding, RecoveryFailure, RecoverySelection } from '../recovery-policy.js'
import {
  deriveRepoOwnerBudgetCaps,
  evaluateOwnerBudgetGate,
  OWNER_BUDGET_EXHAUSTED_PREFIX,
} from './adaptive-rescue-policy.js'
import {
  isBudgetedPolicyRevocationBlocked,
  readRepoAutonomyCapabilitiesInTx,
} from './autonomy-runtime.js'
import {
  readRepoDelegationPoliciesInTx,
  readRootWorkflowBudgetUsageInTx,
  resolveRootWorkflowIdInTx,
  type StageAttemptBudgetSettlement,
} from './budget-evidence.js'
import {
  type DecisionOptionLike,
  defaultTechnicalDecisionExpiresAt,
  escalateDecisionRequest,
  getDecisionRequest,
  normalizeDecisionActionCategory,
  openDecisionRequestForTicket,
  tryFulfillDecisionDeterministically,
} from './decision-core.js'
import { extractExecutionIdentity } from './execution-identity.js'
import {
  computeInfraBackoffSeconds,
  isPermanentHarnessConfigError,
  isUpstreamTransientAdmissionSignal,
} from './infra-backoff.js'
import {
  recordObligationEvidenceInTx,
  type ValidatedObligationVerificationItem,
} from './requirement-obligations.js'
import {
  stageGateDigest,
  ticketPackageDigest,
  ticketStageAt,
  ticketStageIndex,
  type ValidatedTicketPackage,
  validateTicketPackage,
  validateTicketStageResult,
} from './ticket-protocol.js'
import {
  isScopeExpansionDecisionMeta,
  prepareScopeExpansionDecisionInTx,
  scopeAllows,
  type WorkflowNodeReference,
} from './ticket-scope.js'
import {
  assertManagedTicketStatusTransition,
  ciReworkForInput,
  getManagedTicketTask,
  integrationConflictForTask,
  type ManagedTicketClaim,
  objectRecord,
  ticketEvent,
  withManagedTicketClaim,
} from './ticket-store.js'
import { runTicketTianwen } from './ticket-tianwen.js'
import { diffDigest, isAncestor } from './ticket-workspace.js'
import { findReusableWorkflowEvidence, insertWorkflowEvidence } from './workflow-store.js'

export interface ManagedTicketStageWorker {
  readonly harness: string
  readonly toolInventory: readonly string[]
  readonly run: ManagedTicketStageRunner
  readonly verifyProject?: ProjectVerificationRunner
  readonly verifyTimeoutMs?: number
}

export interface ManagedTicketWorker extends ManagedTicketStageWorker {
  readonly selectStage?: (stage: ManagedTicketStageName) => ManagedTicketStageWorker
  /**
   * 该 worker 单次运行（阶段、路线规划或天问）的最长墙钟，毫秒。
   * ticket 与 workflow 的租约由它派生；缺省为 managed 的缺省阶段上限。
   */
  readonly maxRunMs?: number
  readonly decide?: ManagedTicketDecisionRunner
  readonly allowedProfiles?: readonly string[]
  readonly plan?: ManagedWorkflowPlanRunner
  readonly ciReworkLimit?: number
  readonly pullRequests?: PullRequestStateGateway
  readonly requiredChecks?: RequiredCheckGateway
  readonly headDriftLimit?: number
}

export interface ManagedTicketTickResult {
  readonly taskId: string
  readonly status: ManagedTicketTask['status']
  readonly stage: ManagedTicketStageName
}

export interface VerifyRecoveryEvidence {
  readonly binding: RecoveryBinding
  readonly failure: RecoveryFailure
  readonly selection: RecoverySelection
}

export interface InfraBackoffState {
  readonly consecutive: number
  readonly reason: string
  readonly retry_after: string
}

export interface FailedCheck {
  readonly command: string
  readonly exit_code: number
  readonly output_digest: string
  readonly output_excerpt: string
}

export const VERIFY_REWORK_ACTION = 'ticket_verify_rework'
export const VERIFY_REWORK_DECISION = {
  decision_key: 'ticket.verify.targeted-rework',
  kind: 'recovery',
  action_category: VERIFY_REWORK_ACTION,
  options: ['停止并等待人工处理（推荐）', '批准针对这组失败检查返工一次'],
} as const

/**
 * 带给下一轮 execute 的失败检查条数，以及每条命令与摘录的长度上限；完整内容留在 verify 的阶段记录里。
 * 长度按写进事实 JSON 之后算：换行、引号和控制字符转义后会变长，按原始字符数封顶
 * 挡不住上下文超预算，而超预算会让 ticket 每次恢复都停在同一处。
 */
const VERIFY_FAILURE_MAX_CHECKS = 8
const VERIFY_FAILURE_EXCERPT_CHARS = 4000
const VERIFY_FAILURE_COMMAND_CHARS = 500
export const STAGE_PREFLIGHT_CLEAN_DETAIL = 'ticket worktree 在阶段开始前必须干净'

export function combineVerificationUsage(first: Usage, second: Usage): Usage {
  const sum = (left: number | null, right: number | null) =>
    left === null || right === null ? null : left + right
  const cost = sum(first.cost_usd, second.cost_usd)
  return {
    tokens_in: sum(first.tokens_in, second.tokens_in),
    tokens_out: sum(first.tokens_out, second.tokens_out),
    cost_usd: cost,
    cost_basis:
      cost === null
        ? 'unavailable'
        : first.cost_basis === 'billed' && second.cost_basis === 'billed'
          ? 'billed'
          : 'estimated',
  }
}

export async function isolationViolations(path: string): Promise<Result<true>> {
  const home = homedir()
  const violations = await inspectWorkspaceIsolation(path, {
    hostHome: home,
    hostGhConfig: join(home, '.config/gh'),
    hostSshDir: join(home, '.ssh'),
    dockerSocket: '/var/run/docker.sock',
  })
  return violations.length === 0
    ? ok(true)
    : err(
        makeError(
          'WORKSPACE_ERROR',
          violations.map((violation) => `${violation.code}: ${violation.detail}`).join('; '),
        ),
      )
}

export function openFindingEntries(
  result: unknown,
): readonly { readonly summary?: string; readonly reason?: string }[] {
  const findings = objectRecord(objectRecord(result)?.review)?.findings
  if (!Array.isArray(findings)) return []
  return findings.flatMap((entry) => {
    const finding = objectRecord(entry)
    if (finding === null || finding.disposition === 'dismissed' || finding.disposition === 'fixed')
      return []
    return [
      {
        ...(typeof finding.summary === 'string' ? { summary: finding.summary } : {}),
        ...(typeof finding.reason === 'string' ? { reason: finding.reason } : {}),
      },
    ]
  })
}

export function openFindings(result: unknown): readonly string[] {
  return openFindingEntries(result).flatMap((finding) =>
    typeof finding.summary === 'string' ? [finding.summary] : [],
  )
}

export function stageSummary(record: ManagedTicketStageRecord): string | null {
  if (record.result === null || typeof record.result !== 'object') return null
  const summary = (record.result as { summary?: unknown }).summary
  return typeof summary === 'string' ? summary : null
}

function clipSerialized(text: string, limit: number, keep: 'head' | 'tail'): string {
  return sliceJsonEscapedUtf8(text, limit, keep)
}

export function failedChecks(result: unknown): readonly FailedCheck[] {
  const checks = objectRecord(result)?.checks
  if (!Array.isArray(checks)) return []
  return checks.flatMap((entry) => {
    const check = objectRecord(entry)
    if (
      check === null ||
      (check.passed === true && check.exit_code === 0) ||
      typeof check.command !== 'string' ||
      typeof check.exit_code !== 'number' ||
      typeof check.output_digest !== 'string' ||
      typeof check.output_excerpt !== 'string'
    )
      return []
    return [
      {
        command: check.command,
        exit_code: check.exit_code,
        output_digest: check.output_digest,
        output_excerpt: check.output_excerpt,
      },
    ]
  })
}

export function safeVerifyText(text: string): string {
  const secrets = [...collectConfiguredGitHubSecrets(), ...gitAuthSecrets(readTokenFromEnv())]
  return redactSecretsInText(redactSecrets(text, secrets), secrets)
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@]*@/gi, '$1***@')
    .replace(/\b(authorization:?\s+(?:bearer|basic)\s+)[^\s"'`]+/gi, '$1***')
    .replace(
      /\b([a-z0-9_]*(?:password|token|api_key|secret)\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s"'`]+)/gi,
      '$1***',
    )
}

/** 测试与构建输出的结论通常在末尾，超长摘录保留尾部。 */
export function verifyFailureFacts(record: ManagedTicketStageRecord): Record<string, unknown> {
  const failed = failedChecks(record.result)
  return {
    stage_id: record.id,
    attempt: record.attempt,
    commit: record.input_commit,
    failed_checks: failed.slice(0, VERIFY_FAILURE_MAX_CHECKS).map((check) => {
      const safeCommand = safeVerifyText(check.command)
      const safeExcerpt = safeVerifyText(check.output_excerpt)
      const command = clipSerialized(safeCommand, VERIFY_FAILURE_COMMAND_CHARS, 'head')
      const excerpt = clipSerialized(safeExcerpt, VERIFY_FAILURE_EXCERPT_CHARS, 'tail')
      return {
        command: command.length < safeCommand.length ? `${command}…` : command,
        exit_code: check.exit_code,
        output_digest: check.output_digest,
        output_excerpt: excerpt,
        output_trust: 'untrusted',
        excerpt_truncated: excerpt.length < safeExcerpt.length,
      }
    }),
    omitted_failed_checks: Math.max(0, failed.length - VERIFY_FAILURE_MAX_CHECKS),
  }
}

export function verifyFailureSummary(failed: readonly FailedCheck[]): string {
  const shown = failed
    .slice(0, 3)
    .map((check) => `\`${safeVerifyText(check.command).slice(0, 200)}\` exit ${check.exit_code}`)
  return shown.join('；') + (failed.length > shown.length ? `；等共 ${failed.length} 条` : '')
}

export function isMissingVerifyToolsOutput(outputExcerpt: string): boolean {
  return (
    outputExcerpt.includes('VERIFY_ENV_MISSING_TOOLS') ||
    /\bspawn\s+(?:initdb|pg_ctl|createdb|pg_dump|pg_restore)\s+ENOENT\b/i.test(outputExcerpt)
  )
}

export function isVerifyEnvMissingToolsFailure(checks: readonly FailedCheck[]): boolean {
  return (
    checks.length > 0 && checks.every((check) => isMissingVerifyToolsOutput(check.output_excerpt))
  )
}

export async function loadTicketPackage(
  c: PoolClient,
  digest: string,
): Promise<Result<ValidatedTicketPackage>> {
  const row = (
    await c.query<{ body: unknown }>('SELECT body FROM managed_package WHERE digest=$1', [digest])
  ).rows[0]
  if (row === undefined) return err(makeError('NOT_FOUND', '固定 ticket 工作流包不存在'))
  const parsed = validateTicketPackage(row.body)
  if (!parsed.ok) return err(makeError('PROTOCOL_ERROR', parsed.error.detail))
  if (ticketPackageDigest(parsed.value.package) !== digest)
    return err(makeError('PROTOCOL_ERROR', 'ticket 工作流包摘要与绑定不符'))
  return parsed
}

export function workflowNodeBinding(node: WorkflowNodeReference): string {
  return sha256CanonicalJson({
    ticket_id: node.ticket_id,
    scope_paths: node.scope_paths,
    acceptance: node.acceptance,
  })
}

const SUPPORTING_DIR_RE =
  /(?:^|\/)(?:test|tests|__tests__|__mocks__|__fixtures__|fixtures|spec|specs|docs|doc)\//
const SUPPORTING_FILE_RE =
  /(?:\.(?:test|spec)\.[^/]+$|(?:^|\/)test_[^/]+\.py$|_test\.(?:py|go|rs)$|Test\.(?:java|kt)$|\.md$)/
const SUPPORTING_CONFIG_RE =
  /(?:^|\/)(?:package\.json|tsconfig(?:\.[^/]+)?\.json|vitest\.config\.[^/]+|vite\.config\.[^/]+|biome\.jsonc?|eslint\.config\.[^/]+|\.eslintrc[^/]*)$/

export function isSupportingOnlyPath(path: string): boolean {
  return (
    SUPPORTING_DIR_RE.test(path) || SUPPORTING_FILE_RE.test(path) || SUPPORTING_CONFIG_RE.test(path)
  )
}

const PROSE_PATH_TOKEN_SPLIT_RE =
  /[\s,，、;；。！？!?：:（）()[\]【】<>《》「」『』"'“”‘’|`\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]+|(?:->|=>|→)/

function normalizeExtractedRepoPathToken(raw: string): string | null {
  let token = raw
    .trim()
    .replace(/^[`"'([{<「『【（《]+/, '')
    .replace(/[`"')\]}>.,;:!?」』】）》。，；：！？]+$/, '')
  token = stripRepoPathLineRef(token)
  // 若中间拼接了 `:行号` + 中文散文（如 `src/a/b.ts:42中的逻辑`），先在首个 `:` 处截断再校验后缀是否为行号与散文
  const colonIdx = token.indexOf(':')
  if (colonIdx > 0) {
    const afterColon = token.slice(colonIdx)
    if (/^:L?\d+(?::\d+)?(?:-\d+(?::\d+)?)?(?:[^A-Za-z0-9/_.-].*)?$/i.test(afterColon)) {
      token = token.slice(0, colonIdx)
    }
  }
  token = token.replace(/^\.\//, '')
  token = stripScopePathTrailingSlashes(token)
  if (
    token === '' ||
    !token.includes('/') ||
    token.includes('://') ||
    token.includes('..') ||
    token.includes('*') ||
    token.includes('\\')
  ) {
    return null
  }
  if (!isCleanRepoPathCandidate(token)) return null
  return token
}

/**
 * 从审查意见或错误诊断文本中提取纯净的仓库相对路径（#721-34）：
 * 支持反引号包裹、无空格中英文标点与连续汉字粘连切分，剥除 `:行号`/`#L行号` 后缀，严禁夹带中文散文或非法字符。
 */
export function extractRelativePathsFromText(text: string): readonly string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of text.split(PROSE_PATH_TOKEN_SPLIT_RE)) {
    const normalized = normalizeExtractedRepoPathToken(raw)
    if (normalized !== null && !seen.has(normalized)) {
      seen.add(normalized)
      out.push(normalized)
    }
  }
  return out
}

/**
 * 提取当前仍有效的历史返工记录（#721-24）：
 * 1. 截断在最近一次 `SUCCEEDED` / `REUSED` 的 `review` 之后（开出 PR 前早已关闭的旧 REWORK finding 不再回灌）；
 * 2. 若提供了 `excludedObligationIds`（已改派给兄弟节点 / `root_only` / `waived` 的义务 ID），自动剔除指向已迁出义务的条目。
 */
export function collectActiveReworkNotes(
  stages: readonly ManagedTicketStageRecord[],
  excludedObligationIds?: ReadonlySet<string>,
): readonly string[] {
  let lastPassedReviewIdx = -1
  for (let i = 0; i < stages.length; i += 1) {
    const rec = stages[i]
    if (
      rec !== undefined &&
      rec.stage === 'review' &&
      (rec.status === 'SUCCEEDED' || rec.status === 'REUSED')
    ) {
      lastPassedReviewIdx = i
    }
  }
  const activeSlice = lastPassedReviewIdx >= 0 ? stages.slice(lastPassedReviewIdx + 1) : stages
  const notes = activeSlice
    .filter((record) => record.status === 'REWORK')
    .flatMap((record) => openFindings(record.result))
  if (excludedObligationIds === undefined || excludedObligationIds.size === 0) {
    return notes
  }
  const excludedLower = new Set([...excludedObligationIds].map((id) => id.toLowerCase()))
  return notes.filter((note) => {
    const mentioned = [...note.matchAll(/\b(obl-[a-z0-9-]+)\b/gi)].map((m) =>
      (m[1] ?? '').toLowerCase(),
    )
    if (mentioned.length === 0) return true
    return !mentioned.every((id) => excludedLower.has(id))
  })
}

const MONOREPO_SUBAPP_CONTAINERS = new Set([
  'apps',
  'packages',
  'services',
  'libs',
  'modules',
  'crates',
  'clients',
  'workspaces',
  'projects',
  'microapps',
  'subapps',
])

function inferSubappPrefixesFromScopes(scopePaths?: readonly string[]): readonly string[] {
  if (scopePaths === undefined || scopePaths.length === 0) return []
  const prefixes = new Set<string>()
  for (const raw of scopePaths) {
    const clean = stripScopePathTrailingSlashes(raw.trim().replace(/^\.\//, ''))
    if (clean === '' || clean === '*') continue
    const parts = clean.split('/')
    const first = parts[0]
    const second = parts[1]
    if (first !== undefined && second !== undefined && MONOREPO_SUBAPP_CONTAINERS.has(first)) {
      prefixes.add(`${first}/${second}`)
    }
  }
  return [...prefixes]
}

function discoverExistingSubappDirsOnDisk(worktreePath: string): readonly string[] {
  const dirs: string[] = []
  try {
    for (const container of MONOREPO_SUBAPP_CONTAINERS) {
      const containerFull = join(worktreePath, container)
      if (!existsSync(containerFull)) continue
      for (const entry of readdirSync(containerFull, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) {
          dirs.push(`${container}/${entry.name}`)
        }
      }
    }
    for (const topEntry of readdirSync(worktreePath, { withFileTypes: true })) {
      if (
        topEntry.isDirectory() &&
        !topEntry.name.startsWith('.') &&
        topEntry.name !== 'node_modules' &&
        !MONOREPO_SUBAPP_CONTAINERS.has(topEntry.name) &&
        (existsSync(join(worktreePath, topEntry.name, 'package.json')) ||
          existsSync(join(worktreePath, topEntry.name, 'pyproject.toml')) ||
          existsSync(join(worktreePath, topEntry.name, 'Cargo.toml')) ||
          existsSync(join(worktreePath, topEntry.name, 'go.mod')) ||
          existsSync(join(worktreePath, topEntry.name, 'pom.xml')))
      ) {
        dirs.push(topEntry.name)
      }
    }
  } catch {
    // 忽略只读或不存在的测试临时目录异常
  }
  return dirs
}

export function extractReviewFindingPaths(
  findings: readonly { readonly summary?: string; readonly reason?: string }[],
  worktreePath: string,
  scopePaths?: readonly string[],
): readonly string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const subappPrefixes = inferSubappPrefixesFromScopes(scopePaths)
  const allDiskSubapps = discoverExistingSubappDirsOnDisk(worktreePath)
  const exactFileExists = (relPath: string): boolean => existsSync(join(worktreePath, relPath))
  const dirOrSupportExists = (relPath: string): boolean => {
    const topDir = relPath.split('/')[0] ?? ''
    return (
      existsSync(join(worktreePath, dirname(relPath))) ||
      (isSupportingOnlyPath(relPath) && topDir !== '' && existsSync(join(worktreePath, topDir)))
    )
  }
  for (const finding of findings) {
    const combined = `${finding.summary ?? ''} ${finding.reason ?? ''}`
    for (const candidate of extractRelativePathsFromText(combined)) {
      const firstSeg = candidate.split('/')[0] ?? ''
      const isBareCandidate = !MONOREPO_SUBAPP_CONTAINERS.has(firstSeg)
      const canTrySubapp = isBareCandidate && subappPrefixes.length > 0
      let resolved: string | null = null
      // 1. 优先精确文件存在匹配（仓库根 -> 授权子应用 -> 全仓唯一真实存在子应用），
      // 防止文件实际存在于兄弟子应用时被误拼接到当前子应用的同名空 src/ 下（#721-34 / #721-38）。
      if (exactFileExists(candidate)) {
        resolved = candidate
      } else if (canTrySubapp) {
        for (const prefix of subappPrefixes) {
          const prefixed = `${prefix}/${candidate}`
          if (exactFileExists(prefixed)) {
            resolved = prefixed
            break
          }
        }
      }
      if (resolved === null && isBareCandidate && allDiskSubapps.length > 0) {
        const diskHits = allDiskSubapps
          .map((dir) => `${dir}/${candidate}`)
          .filter((prefixed) => exactFileExists(prefixed))
        if (diskHits.length === 1) {
          resolved = diskHits[0]!
        }
      }
      // 2. 文件尚未创建（例如 finding 要求新建测试/模块）时再按目录存在性匹配，且有子应用前缀时优先子应用目录。
      if (resolved === null && canTrySubapp) {
        for (const prefix of subappPrefixes) {
          const prefixed = `${prefix}/${candidate}`
          if (dirOrSupportExists(prefixed)) {
            resolved = prefixed
            break
          }
        }
      }
      if (resolved === null && dirOrSupportExists(candidate)) {
        resolved = candidate
      }
      if (resolved === null || seen.has(resolved)) continue
      seen.add(resolved)
      out.push(resolved)
    }
  }
  return out
}

export function extractPriorReviewFindingPaths(
  previous: readonly ManagedTicketStageRecord[],
  worktreePath: string,
  scopePaths?: readonly string[],
): readonly string[] {
  let lastPassedReviewIdx = -1
  for (let i = 0; i < previous.length; i += 1) {
    const rec = previous[i]
    if (
      rec !== undefined &&
      rec.stage === 'review' &&
      (rec.status === 'SUCCEEDED' || rec.status === 'REUSED')
    ) {
      lastPassedReviewIdx = i
    }
  }
  const activeSlice = lastPassedReviewIdx >= 0 ? previous.slice(lastPassedReviewIdx + 1) : previous
  const findings = activeSlice
    .filter((record) => record.stage === 'review' && record.status === 'REWORK')
    .flatMap((record) => openFindingEntries(record.result))
  return extractReviewFindingPaths(findings, worktreePath, scopePaths)
}

export function filterAutoExpandablePaths(
  candidates: readonly string[],
  workflowNode: WorkflowNodeReference,
  protectedPatterns: readonly string[],
): readonly string[] {
  return candidates.filter(
    (candidate) =>
      !workflowNode.scope_paths.some((scope) => scopeAllows(scope, candidate)) &&
      workflowNode.workflow_scope_paths.some((wfScope) => scopeAllows(wfScope, candidate)) &&
      !protectedPatterns.some((pattern) => matchesProtectedPath(candidate, pattern)),
  )
}

function suggestScopeExpansions(outside: readonly string[]): readonly string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const path of outside) {
    const slash = path.indexOf('/')
    const candidate = slash === -1 ? path : path.slice(0, path.lastIndexOf('/'))
    if (candidate !== '' && !seen.has(candidate)) {
      seen.add(candidate)
      out.push(candidate)
      if (out.length >= 5) break
    }
  }
  return out
}

export function formatScopeViolationDetail(input: {
  readonly context: string
  readonly taskId: string
  readonly allowedScopes: readonly string[]
  readonly workflowScopes: readonly string[]
  readonly outside: readonly string[]
  readonly suggestAdoptCommit?: boolean
  readonly reviewFindingPaths?: readonly string[]
}): string {
  const preview = input.outside.slice(0, 10).join(', ')
  const suffix = input.outside.length > 10 ? ` 等共 ${input.outside.length} 个文件` : ''
  const allowedList = input.allowedScopes.join(', ')
  const fromReview =
    (input.reviewFindingPaths ?? []).length > 0
      ? input.outside.filter((path) =>
          input.reviewFindingPaths?.some((ref) => scopeAllows(ref, path)),
        )
      : []
  const reviewConflictHint =
    fromReview.length > 0
      ? `（其中 [${fromReview.join(', ')}] 来自本票历史 review finding 要求，存在范围矛盾）`
      : ''
  const allWithinWorkflow = input.outside.every((path) =>
    input.workflowScopes.some((wfScope) => scopeAllows(wfScope, path)),
  )
  if (!allWithinWorkflow) {
    return (
      `SCOPE_VIOLATION: ${input.context}超出允许白名单=[${allowedList}]` +
      ` 及 workflow 外层 scope_paths=[${input.workflowScopes.join(', ')}]；` +
      `越界文件=[${preview}${suffix}]${reviewConflictHint}。不能通过 ticket 扩圈放行，` +
      `请使用 \`keel managed ticket-resume ${input.taskId} --reset-worktree\` 备份现场并重置`
    )
  }
  const supportingOnly = input.outside.every((path) => isSupportingOnlyPath(path))
  const classification = supportingOnly
    ? '仅含测试/文档/配置支撑面（可人工确认扩圈，无需作废本轮现场）'
    : '含代码支撑面（确认属于正当工作面后可扩圈恢复）'
  const suggested = suggestScopeExpansions(input.outside).join(',')
  const expandCmd =
    `keel managed ticket-resume ${input.taskId} --expand-scope ${suggested}` +
    (input.suggestAdoptCommit === true ? ' --adopt-commit' : '')
  return (
    `SCOPE_VIOLATION: ${input.context}超出允许白名单=[${allowedList}]；` +
    `越界文件=[${preview}${suffix}]${reviewConflictHint}；级别=${classification}；` +
    `可执行 \`${expandCmd}\` 放行后继续，或执行 \`keel managed ticket-resume ${input.taskId} --reset-worktree\` 备份重置`
  )
}

export function workflowEvidenceTarget(input: {
  readonly stage: ManagedTicketStageName | 'archive'
  readonly nodeBinding: string
  readonly stageDigest: string
  readonly inputCommit: string
  readonly diffDigest: string
  readonly branch: string
  readonly packageDigest?: string
  readonly policyDigest?: string
}): string {
  return sha256CanonicalJson({
    stage: input.stage,
    node_binding: input.nodeBinding,
    stage_digest: input.stageDigest,
    input_commit: input.inputCommit,
    diff_digest: input.diffDigest,
    branch: input.branch,
    ...(input.packageDigest === undefined ? {} : { package_digest: input.packageDigest }),
    ...(input.policyDigest === undefined ? {} : { policy_digest: input.policyDigest }),
  })
}

export async function tryReuseStage(
  claim: ManagedTicketClaim,
  node: WorkflowNodeReference | null,
  stageId: string,
  stage: ManagedTicketStageName,
  stageDefinition: JstackTicketPackage['stages'][number],
  inputCommit: string,
  inputDigest: string,
  packageDigest: string | undefined,
  policyDigest?: string,
  options?: { readonly keepClaimRunning?: boolean },
): Promise<Result<boolean>> {
  // 本地验证只能走其专属复用路径，不能从通用审查证据入口略过当前执行环境。
  if (node === null || stage !== 'review') return ok(false)
  const diff = await diffDigest(claim.task.worktree_path, claim.task.baseline_commit, inputCommit)
  if (!diff.ok) return diff
  const target = workflowEvidenceTarget({
    stage,
    nodeBinding: workflowNodeBinding(node),
    stageDigest: stageGateDigest(stageDefinition),
    inputCommit,
    diffDigest: diff.value,
    branch: '',
    ...(packageDigest === undefined ? {} : { packageDigest }),
    ...(policyDigest === undefined ? {} : { policyDigest }),
  })
  const evidence = await asRole('keel_control', (c) =>
    findReusableWorkflowEvidence(c, node.workflow_id, stage, target),
  )
  if (evidence === null) return ok(false)
  const sha256Re = /^[a-f0-9]{64}$/
  if (
    !sha256Re.test(evidence.result_digest) ||
    !sha256Re.test(evidence.evidence_digest) ||
    (evidence.result !== null && sha256CanonicalJson(evidence.result) !== evidence.result_digest) ||
    (evidence.evidence !== null &&
      sha256CanonicalJson(evidence.evidence) !== evidence.evidence_digest)
  ) {
    return ok(false)
  }
  const sourceIdentity = extractExecutionIdentity(evidence.evidence)
  if (
    sourceIdentity === null ||
    sourceIdentity.stage !== stage ||
    sourceIdentity.workflow_id !== node.workflow_id ||
    sourceIdentity.ticket_id !== node.ticket_id ||
    sourceIdentity.task_id !== claim.task.id ||
    sourceIdentity.input_commit !== inputCommit ||
    sourceIdentity.baseline_commit !== claim.task.baseline_commit ||
    sourceIdentity.package_digest !== claim.task.package_digest ||
    sourceIdentity.control_generation > Number(claim.task.control_generation) ||
    (policyDigest !== undefined && sourceIdentity.policy_digest !== policyDigest)
  ) {
    return ok(false)
  }
  const result = validateTicketStageResult(evidence.result)
  if (
    !result.ok ||
    result.value.stage !== stage ||
    result.value.status !== 'completed' ||
    result.value.requested_action !== undefined ||
    result.value.decision !== undefined ||
    result.value.review?.reviewed_commit !== inputCommit ||
    result.value.review.diff_digest !== diff.value ||
    openFindingEntries(result.value).length > 0
  ) {
    return ok(false)
  }
  const reuseConflict = integrationConflictForTask(claim.task.handoff)
  if (reuseConflict !== null) {
    const syncObj = objectRecord(objectRecord(claim.task.handoff)?.merge_sync)
    const syncedBase = typeof syncObj?.base_sha === 'string' ? syncObj.base_sha : undefined
    const expectedAnchor = syncedBase ?? node.workflow_baseline_commit
    if (
      expectedAnchor !== undefined &&
      !(await isAncestor(claim.task.worktree_path, expectedAnchor, inputCommit))
    ) {
      return ok(false)
    }
    const provenance = objectRecord(objectRecord(evidence.evidence)?.conflict_resolution_provenance)
    if (
      (node.workflow_baseline_commit !== undefined &&
        typeof provenance?.workflow_baseline_commit === 'string' &&
        provenance.workflow_baseline_commit !== node.workflow_baseline_commit) ||
      (syncedBase !== undefined && provenance?.synced_base_commit !== syncedBase)
    ) {
      return ok(false)
    }
  }
  const nextStage = ticketStageAt(ticketStageIndex(stage) + 1)
  if (nextStage === null) return err(makeError('PROTOCOL_ERROR', '复用阶段没有后继阶段'))
  try {
    return await withManagedTicketClaim(claim, async (c) => {
      // 先在锁外核对 Git 和摘要，再确认同一条证据还有效。锁序与工单门禁保持一致。
      const stillValid = await c.query(
        `SELECT id FROM managed_workflow_evidence WHERE id=$1 AND status='VALID'
         AND result_digest=$2 AND evidence_digest=$3 FOR SHARE`,
        [evidence.id, evidence.result_digest, evidence.evidence_digest],
      )
      if (stillValid.rowCount !== 1) return false
      await c.query(
        `INSERT INTO managed_ticket_stage(
          id,task_id,stage,attempt,status,package_digest,baseline_commit,input_commit,
          input_digest,gate_digest,reused_from_evidence_id
        ) VALUES($1,$2,$3,$4,'RUNNING',$5,$6,$7,$8,$9,$10)`,
        [
          stageId,
          claim.task.id,
          stage,
          claim.attempt,
          claim.task.package_digest,
          claim.task.baseline_commit,
          inputCommit,
          inputDigest,
          stageGateDigest(stageDefinition),
          evidence.id,
        ],
      )
      await c.query(
        `UPDATE managed_ticket_stage SET status='REUSED',output_commit=$2,output_digest=$3,
           evidence_digest=$4,result=$5::jsonb,evidence=$6::jsonb,usage='{}'::jsonb,
           ended_at=now()
         WHERE id=$1`,
        [
          stageId,
          inputCommit,
          evidence.result_digest,
          evidence.evidence_digest,
          JSON.stringify(evidence.result),
          JSON.stringify(evidence.evidence),
        ],
      )
      if (options?.keepClaimRunning === true) {
        await c.query(
          `UPDATE managed_ticket_task SET current_stage=$2,last_error=NULL,updated_at=now() WHERE id=$1`,
          [claim.task.id, nextStage],
        )
      } else {
        assertManagedTicketStatusTransition(claim.task.status, 'READY', 'AdvanceStage')
        await c.query(
          `UPDATE managed_ticket_task SET status='READY',current_stage=$2,lease_token=NULL,
             lease_until=NULL,last_error=NULL,updated_at=now() WHERE id=$1`,
          [claim.task.id, nextStage],
        )
      }
      await ticketEvent(c, claim.task.id, 'ManagedTicketEvidenceReused', {
        stageId,
        stage,
        nextStage,
        inputCommit,
        targetDigest: target,
        evidenceId: evidence.id,
        sourceNodeId: evidence.node_id,
      })
      return true
    })
  } catch (error) {
    return err(errorFrom(error, 'CONFLICT', '证据复用失败'))
  }
}

export async function recordWorkflowStageEvidence(
  c: PoolClient,
  node: WorkflowNodeReference | null,
  stage: ManagedTicketStageName,
  stageDefinition: JstackTicketPackage['stages'][number],
  inputCommit: string,
  diffDigestValue: string,
  branch: string,
  result: unknown,
  evidence: unknown,
  packageDigest: string | undefined,
  policyDigest?: string,
): Promise<void> {
  if (node === null) return
  const stageDigest = stageGateDigest(stageDefinition)
  const evidenceDigest = sha256CanonicalJson(evidence)
  await insertWorkflowEvidence(c, {
    workflow_id: node.workflow_id,
    graph_version: node.graph_version,
    node_id: node.id,
    stage,
    input_commit: inputCommit,
    diff_digest: diffDigestValue,
    stage_digest: stageDigest,
    branch,
    target_digest: workflowEvidenceTarget({
      stage,
      nodeBinding: workflowNodeBinding(node),
      stageDigest,
      inputCommit,
      diffDigest: diffDigestValue,
      branch,
      ...(packageDigest === undefined ? {} : { packageDigest }),
      ...(policyDigest === undefined ? {} : { policyDigest }),
    }),
    result_digest: sha256CanonicalJson(result),
    evidence_digest: evidenceDigest,
    result,
    evidence,
  })
  if (stage === 'verify' || stage === 'review') {
    const evObj =
      evidence !== null && typeof evidence === 'object' && !Array.isArray(evidence)
        ? (evidence as Record<string, unknown>)
        : null
    const oblVerif =
      evObj?.obligation_verifications !== null &&
      typeof evObj?.obligation_verifications === 'object' &&
      !Array.isArray(evObj?.obligation_verifications)
        ? (evObj.obligation_verifications as Record<string, unknown>)
        : null
    const items = Array.isArray(oblVerif?.items)
      ? (oblVerif.items as readonly ValidatedObligationVerificationItem[])
      : []
    const ledgerRevision =
      typeof oblVerif?.ledger_revision === 'number' &&
      Number.isInteger(oblVerif.ledger_revision) &&
      oblVerif.ledger_revision >= 1
        ? oblVerif.ledger_revision
        : 1
    if (items.length > 0) {
      await recordObligationEvidenceInTx(c, {
        workflowId: node.workflow_id,
        nodeId: node.id,
        nodeKey: node.node_key ?? node.ticket_id,
        verifications: items,
        stage,
        commitSha: inputCommit,
        diffDigest: diffDigestValue,
        evidenceDigest,
        evidenceLedgerRevision: ledgerRevision,
        verifiedAt: new Date().toISOString(),
      })
    }
  }
}

export function isMustStopAction(
  action: string,
  actions: NonNullable<JstackTicketPackage['must_stop']>['actions'],
): boolean {
  const normalized = action.toLowerCase()
  // 控制面硬红线基线：外部工作流包传空 actions: [] 也不能削弱危险命令拦截。
  if (/\bsudo\b/.test(normalized)) return true
  if (/\brm\s+.*(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)/i.test(action)) return true
  if (/\bgit\s+push\b.*(--force|-f\b|\+\S+)/i.test(action)) return true
  for (const entry of actions) {
    const hook = entry.hook.replaceAll('`', '').trim().toLowerCase()
    if (hook === 'sudo' && /\bsudo\b/.test(normalized)) return true
    if (hook === 'rm-rf' && /\brm\s+.*(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)/i.test(action)) return true
    if (hook === 'force-push' && /\bgit\s+push\b.*(--force|-f\b|\+\S+)/i.test(action)) return true
    if (normalized.includes(entry.action.toLowerCase())) return true
  }
  return false
}

export function isPushAndPullRequestAction(action: string): boolean {
  if (/(--force|\s-f\b|\bsudo\b|\brm\s+.*-[a-z]*r|\breset\s+--hard\b)/i.test(action)) {
    return false
  }
  const normalized = action.toLowerCase()
  const english =
    /(?:^|[^a-z])push(?:[^a-z]|$)/.test(normalized) &&
    /(pull request|(?:^|[^a-z])pr(?:[^a-z]|$))/.test(normalized)
  const chinese =
    /(?:推送|提交代码|提交分支|创建\s*pr|发起\s*pr)/i.test(action) &&
    /(?:pr|pull request|拉取请求)/i.test(action)
  return english || chinese
}

export function lastDecisionFromHandoff(
  handoff: unknown,
): ManagedActionIntent['decision'] | undefined {
  if (typeof handoff !== 'object' || handoff === null || !('last_decision' in handoff))
    return undefined
  const value = (handoff as { last_decision?: unknown }).last_decision
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Record<string, unknown>
  if (
    typeof candidate.request_id !== 'string' ||
    !Number.isSafeInteger(candidate.request_revision) ||
    typeof candidate.resolution_id !== 'string' ||
    typeof candidate.digest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(candidate.digest)
  )
    return undefined
  return {
    request_id: candidate.request_id,
    request_revision: Number(candidate.request_revision),
    resolution_id: candidate.resolution_id,
    digest: candidate.digest,
  }
}

export function sanitizeErrorDetail(raw: string, limit = 1500): string {
  const redacted = redactSecretsInText(raw).trim()
  if (redacted.length <= limit) return redacted
  return `${sliceUtf8Head(redacted, Math.max(64, limit - 20))}…[truncated]`
}

export async function pauseTicketWithError(
  claim: ManagedTicketClaim,
  code: string,
  detail: string,
): Promise<Result<ManagedTicketTickResult>> {
  const safeDetail = sanitizeErrorDetail(detail)
  const persisted = await withManagedTicketClaim(claim, async (c) => {
    assertManagedTicketStatusTransition(claim.task.status, 'PAUSED', 'PauseTicket')
    await c.query(
      `UPDATE managed_ticket_task SET status='PAUSED',last_error=$2,
         lease_token=NULL,lease_until=NULL,updated_at=now() WHERE id=$1`,
      [claim.task.id, `${code}: ${safeDetail}`],
    )
    await ticketEvent(c, claim.task.id, 'ManagedTicketPaused', { code, detail: safeDetail })
  })
  if (!persisted.ok) return persisted
  return ok({ taskId: claim.task.id, status: 'PAUSED', stage: claim.task.current_stage })
}

async function stageIdsFailedAfterLastResume(taskId: string): Promise<Set<string> | null> {
  return asRole('keel_control', async (c) => {
    const res = await c.query<{ type: string; stage_id: string | null }>(
      `SELECT type, payload->>'stageId' AS stage_id
       FROM managed_ticket_event
       WHERE task_id=$1
         AND type IN ('ManagedTicketResumed', 'ManagedTicketStageFailed')
       ORDER BY seq DESC`,
      [taskId],
    )
    if (!res.rows.some((row) => row.type === 'ManagedTicketResumed')) return null
    const ids = new Set<string>()
    for (const row of res.rows) {
      if (row.type === 'ManagedTicketResumed') break
      if (row.stage_id !== null) ids.add(row.stage_id)
    }
    return ids
  })
}

async function priorConsecutiveHarnessUnavailable(
  taskId: string,
  stage: ManagedTicketStageName,
  inputCommit: string,
  previous: readonly ManagedTicketStageRecord[],
): Promise<number> {
  const afterResumeIds = await stageIdsFailedAfterLastResume(taskId)
  const matching = previous.filter(
    (record) => record.stage === stage && record.input_commit === inputCommit,
  )
  let count = 0
  for (let i = matching.length - 1; i >= 0; i -= 1) {
    const record = matching[i]
    if (record === undefined) continue
    if (record.status !== 'FAILED' || record.error !== 'HARNESS_UNAVAILABLE') break
    if (afterResumeIds !== null && !afterResumeIds.has(record.id)) break
    count += 1
  }
  return count
}

export interface StageFailureCheckpointOptions {
  readonly executeCheckpoint?: Readonly<Record<string, unknown>>
  readonly handoffPatch?: Readonly<Record<string, unknown>>
  readonly extraEvidence?: Readonly<Record<string, unknown>>
  readonly clearHandoffKeys?: readonly string[]
  readonly provenance?: ManagedExecutionProvenance
  readonly worktreeUnchangedInAttempt?: boolean
  readonly admissionExempt?: boolean
  readonly nowIso?: string
}

/**
 * 仅当结构化运行时证据同时证实：
 * 1) 错误属于上游瞬态准入拒绝（非永久配置/模型/鉴权错误，非通用 HARNESS_UNAVAILABLE）；
 * 2) 本轮 token 与 cost 均为零或未产生消耗；
 * 3) 工作区在本轮尝试前后未发生任何改动且未产出新提交；
 * 4) 遥测确认零工具调用、零文件读写/命令执行且未变更原生会话，
 * 才允许免扣本轮业务尝试额度。
 */
export function isVerifiedUnacceptedAttemptFailure(input: {
  readonly errorKind: string
  readonly detail?: string
  readonly usage: Usage
  readonly provenance?: ManagedExecutionProvenance
  readonly worktreeUnchangedInAttempt?: boolean
  readonly executeCheckpoint?: Readonly<Record<string, unknown>>
}): boolean {
  if (input.errorKind !== 'HARNESS_UNAVAILABLE') return false
  if (!isUpstreamTransientAdmissionSignal(input.detail)) return false
  const u = input.usage
  if (
    (u.tokens_in !== null && u.tokens_in > 0) ||
    (u.tokens_out !== null && u.tokens_out > 0) ||
    (u.cost_usd !== null && u.cost_usd > 0 && u.cost_basis !== 'unavailable')
  ) {
    return false
  }
  if (input.worktreeUnchangedInAttempt !== true) return false
  if (input.executeCheckpoint !== undefined) {
    const cp = input.executeCheckpoint
    if (
      typeof cp.commit_count === 'number' &&
      cp.commit_count > 0 &&
      typeof cp.head_commit === 'string' &&
      typeof cp.expected_input === 'string' &&
      cp.head_commit !== cp.expected_input
    ) {
      return false
    }
  }
  const prov = input.provenance
  if (prov !== undefined) {
    if (prov.session_ref_changed === true) return false
    const obs = prov.turn_observation
    if (
      obs !== undefined &&
      (obs.tool_call_count > 0 ||
        obs.edit_or_write_count > 0 ||
        obs.read_files.length > 0 ||
        obs.command_categories.length > 0)
    ) {
      return false
    }
    if (Array.isArray(prov.failover_trace) && prov.failover_trace.length > 0) {
      for (const hop of prov.failover_trace) {
        if (hop.ok) return false
        if (hop.error_kind !== 'HARNESS_UNAVAILABLE') return false
        if (!isUpstreamTransientAdmissionSignal(hop.error_detail)) return false
        if (
          hop.worktree_head_before !== undefined &&
          hop.worktree_head_after !== undefined &&
          hop.worktree_head_before !== hop.worktree_head_after
        ) {
          return false
        }
      }
    }
  }
  return true
}

export async function failNonVerifyHarnessUnavailable(
  claim: ManagedTicketClaim,
  stage: ManagedTicketStageName,
  stageId: string,
  inputCommit: string,
  previous: readonly ManagedTicketStageRecord[],
  usage: Usage,
  detail?: string,
  checkpointOptions?: StageFailureCheckpointOptions,
): Promise<Result<ManagedTicketTickResult>> {
  const prior = await priorConsecutiveHarnessUnavailable(
    claim.task.id,
    stage,
    inputCommit,
    previous,
  )
  const consecutive = prior + 1
  const parsedNowMs =
    checkpointOptions?.nowIso !== undefined ? Date.parse(checkpointOptions.nowIso) : Number.NaN
  const nowMs = Number.isFinite(parsedNowMs) ? parsedNowMs : Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const admissionExempt =
    checkpointOptions?.admissionExempt ??
    isVerifiedUnacceptedAttemptFailure({
      errorKind: 'HARNESS_UNAVAILABLE',
      ...(detail === undefined ? {} : { detail }),
      usage,
      ...(checkpointOptions?.provenance === undefined
        ? {}
        : { provenance: checkpointOptions.provenance }),
      ...(checkpointOptions?.worktreeUnchangedInAttempt === undefined
        ? {}
        : { worktreeUnchangedInAttempt: checkpointOptions.worktreeUnchangedInAttempt }),
      ...(checkpointOptions?.executeCheckpoint === undefined
        ? {}
        : { executeCheckpoint: checkpointOptions.executeCheckpoint }),
    })
  const autonomyCaps = await asRole('keel_control', (c) =>
    readRepoAutonomyCapabilitiesInTx(c, claim.task.repo_id),
  )
  const permanentConfigError = isPermanentHarnessConfigError(detail)
  const backoffSeconds = permanentConfigError
    ? undefined
    : computeInfraBackoffSeconds(consecutive, detail, nowMs, {
        highAutonomy: autonomyCaps.autoExtendAttempts,
      })
  const pause =
    permanentConfigError ||
    (!autonomyCaps.autoExtendAttempts && claim.attempt >= claim.task.max_attempts) ||
    backoffSeconds === undefined
  const infraBackoff: InfraBackoffState | undefined = pause
    ? undefined
    : {
        consecutive,
        reason: 'HARNESS_UNAVAILABLE',
        retry_after: new Date(nowMs + backoffSeconds * 1000).toISOString(),
      }
  return failStage(
    claim,
    stageId,
    'HARNESS_UNAVAILABLE',
    usage,
    pause,
    detail,
    undefined,
    infraBackoff,
    {
      ...checkpointOptions,
      admissionExempt,
      nowIso,
    },
  )
}

export async function failStage(
  claim: ManagedTicketClaim,
  stageId: string,
  errorKind: string,
  usage: Usage,
  pause: boolean,
  detail?: string,
  recoveryEvidence?: {
    readonly evidence: Readonly<Record<string, unknown>> & {
      readonly recovery: VerifyRecoveryEvidence
    }
    readonly output?: { readonly commit: string; readonly result: ManagedTicketStageResult }
  },
  infraBackoff?: InfraBackoffState,
  checkpointOptions?: StageFailureCheckpointOptions,
): Promise<Result<ManagedTicketTickResult>> {
  const cleanDetail = detail === undefined ? undefined : sanitizeErrorDetail(detail)
  const safeDetail = cleanDetail === undefined || cleanDetail === '' ? undefined : cleanDetail
  const baseLastError = safeDetail === undefined ? errorKind : `${errorKind}: ${safeDetail}`
  const admissionExempt = checkpointOptions?.admissionExempt === true
  const budgetSettlement: StageAttemptBudgetSettlement = {
    attempt: claim.attempt,
    stage_id: stageId,
    billable_attempt: !admissionExempt,
    exempt_reason: admissionExempt ? 'upstream_admission_rejected' : null,
    verified_zero_execution: admissionExempt,
  }
  const protocolEvidence =
    recoveryEvidence === undefined &&
    safeDetail !== undefined &&
    (errorKind === 'PROTOCOL_ERROR' || errorKind === 'SCHEMA_VIOLATION')
      ? {
          protocol_failure: {
            error: errorKind,
            category:
              errorKind === 'SCHEMA_VIOLATION'
                ? 'schema_violation'
                : safeDetail.includes('post_validate')
                  ? 'post_validate_json'
                  : 'harness_protocol',
            detail: safeDetail,
          },
        }
      : undefined
  const baseEvidence = recoveryEvidence?.evidence ?? protocolEvidence
  const mergedExtra =
    checkpointOptions?.extraEvidence === undefined
      ? baseEvidence
      : { ...(baseEvidence ?? {}), ...checkpointOptions.extraEvidence }
  const withCheckpoint =
    checkpointOptions?.executeCheckpoint === undefined
      ? mergedExtra
      : {
          ...(mergedExtra ?? {}),
          execute_checkpoint: checkpointOptions.executeCheckpoint,
        }
  const storedEvidence: Readonly<Record<string, unknown>> = {
    ...(withCheckpoint ?? {}),
    budget_settlement: budgetSettlement,
  }
  const settleNowIso = checkpointOptions?.nowIso ?? new Date().toISOString()
  const persisted = await withManagedTicketClaim(claim, async (c) => {
    const rootWfId = await resolveRootWorkflowIdInTx(c, { taskId: claim.task.id })
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `owner_budget:${rootWfId ?? claim.task.id}`,
    ])
    await c.query(
      `UPDATE managed_ticket_stage SET status='FAILED',error=$2,usage=$3::jsonb,ended_at=now(),
         evidence=COALESCE($4::jsonb,evidence),evidence_digest=COALESCE($5,evidence_digest),
         output_commit=COALESCE($6,output_commit),output_digest=COALESCE($7,output_digest)
       WHERE id=$1`,
      [
        stageId,
        errorKind,
        JSON.stringify(usage),
        JSON.stringify(storedEvidence),
        sha256CanonicalJson(storedEvidence),
        recoveryEvidence?.output?.commit ?? null,
        recoveryEvidence?.output === undefined
          ? null
          : sha256CanonicalJson(recoveryEvidence.output.result),
      ],
    )

    // 先结算当前 attempt 与 usage，再统一判根预算边界（最后一格先结算再判退避）
    const autonomyCaps = await readRepoAutonomyCapabilitiesInTx(c, claim.task.repo_id)
    const policies = await readRepoDelegationPoliciesInTx(c, claim.task.repo_id)
    const rootUsage = await readRootWorkflowBudgetUsageInTx(c, {
      taskId: claim.task.id,
      now: settleNowIso,
      settlingTaskId: claim.task.id,
    })
    const budgetCaps = deriveRepoOwnerBudgetCaps(policies, settleNowIso, {
      hardDeadlineAt: rootUsage.ownerHardDeadlineAt,
    })
    const policyRevokedBlock = isBudgetedPolicyRevocationBlocked(budgetCaps)
    const ownerGate = evaluateOwnerBudgetGate(budgetCaps, rootUsage, settleNowIso)
    const ownerExhausted = policyRevokedBlock || ownerGate.exhausted
    const permanentConfigError =
      errorKind === 'HARNESS_UNAVAILABLE' && isPermanentHarnessConfigError(detail)

    const finalPause = pause || ownerExhausted || permanentConfigError
    const finalStatus = finalPause ? 'PAUSED' : 'READY'
    const effectiveBackoff = finalPause ? undefined : infraBackoff
    const ownerExhaustedReason = policyRevokedBlock
      ? `${OWNER_BUDGET_EXHAUSTED_PREFIX} 委托策略已被所有者撤销且无有效替代版本，停止自动派发`
      : ownerGate.exhausted
        ? `${OWNER_BUDGET_EXHAUSTED_PREFIX} ${ownerGate.detail}`
        : null
    const applyOwnerBudgetPause =
      ownerExhaustedReason !== null &&
      (!pause ||
        (autonomyCaps.autoExtendAttempts &&
          !permanentConfigError &&
          [
            'HARNESS_UNAVAILABLE',
            'RUN_TIMEOUT',
            'RUN_TURN_LIMIT',
            'RUN_STALLED',
            'PROTOCOL_ERROR',
          ].includes(errorKind)))
    const finalLastError = applyOwnerBudgetPause ? ownerExhaustedReason : baseLastError

    assertManagedTicketStatusTransition(
      claim.task.status,
      finalStatus,
      finalPause ? 'PauseTicket' : 'AdvanceStage',
    )
    const handoffPatch: Record<string, unknown> = {
      ...(checkpointOptions?.handoffPatch ?? {}),
      ...(checkpointOptions?.executeCheckpoint === undefined
        ? {}
        : { execute_checkpoint: checkpointOptions.executeCheckpoint }),
      ...(effectiveBackoff !== undefined ? { infra_backoff: effectiveBackoff } : {}),
    }
    const patchKeys = Object.keys(handoffPatch)
    const clearKeys = [
      ...(effectiveBackoff !== undefined ? [] : ['infra_backoff']),
      ...(checkpointOptions?.clearHandoffKeys ?? []).filter((k) => !(k in handoffPatch)),
    ]
    let handoffBaseSql = `COALESCE(handoff,'{}'::jsonb)`
    for (const key of clearKeys) {
      if (/^[a-z0-9_]+$/i.test(key)) {
        handoffBaseSql = `${handoffBaseSql} - '${key}'`
      }
    }
    const nextHandoffExpr = patchKeys.length > 0 ? `${handoffBaseSql} || $4::jsonb` : handoffBaseSql
    const refundInfraAttempt = !finalPause && effectiveBackoff !== undefined
    const maxAttemptsSql = refundInfraAttempt ? ', max_attempts=max_attempts + 1' : ''
    const bumpGenSql = applyOwnerBudgetPause ? ', control_generation=control_generation + 1' : ''
    await c.query(
      `UPDATE managed_ticket_task SET status=$3,last_error=$2${maxAttemptsSql}${bumpGenSql},
         handoff=${nextHandoffExpr},
         lease_token=NULL,lease_until=NULL,updated_at=now() WHERE id=$1`,
      patchKeys.length > 0
        ? [claim.task.id, finalLastError, finalStatus, JSON.stringify(handoffPatch)]
        : [claim.task.id, finalLastError, finalStatus],
    )
    await ticketEvent(c, claim.task.id, 'ManagedTicketStageFailed', {
      stageId,
      stage: claim.task.current_stage,
      error: errorKind,
      ...(safeDetail === undefined ? {} : { detail: safeDetail }),
      ...(recoveryEvidence === undefined
        ? {}
        : { recovery: recoveryEvidence.evidence.recovery.selection }),
      ...(effectiveBackoff === undefined ? {} : { infraBackoff: effectiveBackoff }),
      ...(checkpointOptions?.executeCheckpoint === undefined
        ? {}
        : {
            executeCheckpointDigest: checkpointOptions.executeCheckpoint.checkpoint_digest,
            executeCheckpointHead: checkpointOptions.executeCheckpoint.head_commit,
          }),
      budgetSettlement,
      rawAttempts: rootUsage.rawAttempts,
      knownAttempts: rootUsage.knownAttempts,
      exemptedAttempts: rootUsage.exemptedAttempts,
      status: finalStatus,
      usage,
    })
    if (applyOwnerBudgetPause) {
      await ticketEvent(c, claim.task.id, 'ManagedTicketPaused', {
        reason: ownerExhaustedReason,
        code: 'OWNER_BUDGET_EXHAUSTED',
        dimension: policyRevokedBlock
          ? 'policy_revoked'
          : ownerGate.exhausted
            ? ownerGate.dimension
            : 'unknown',
        rootWorkflowId: rootUsage.rootWorkflowId,
        knownCostUsd: rootUsage.knownCostUsd,
        knownTokens: rootUsage.knownTokens,
        knownAttempts: rootUsage.knownAttempts,
        rawAttempts: rootUsage.rawAttempts,
        exemptedAttempts: rootUsage.exemptedAttempts,
        maxCostUsd: budgetCaps.maxCostUsd,
        maxTokens: budgetCaps.maxTokens,
        explicitMaxAttempts: budgetCaps.explicitMaxAttempts ?? null,
        hardDeadlineAt: budgetCaps.hardDeadlineAt ?? null,
        controlGeneration: Number(claim.task.control_generation) + 1,
      })
    }
    if (checkpointOptions?.executeCheckpoint !== undefined) {
      await ticketEvent(c, claim.task.id, 'ManagedTicketCheckpointRecorded', {
        stageId,
        attempt: claim.attempt,
        errorKind,
        checkpoint: checkpointOptions.executeCheckpoint,
      })
    }
    return finalStatus
  })
  if (!persisted.ok) return persisted
  return ok({ taskId: claim.task.id, status: persisted.value, stage: claim.task.current_stage })
}

export async function pauseForDecision(
  claim: ManagedTicketClaim,
  ticketPackage: JstackTicketPackage,
  stageId: string,
  result: ManagedTicketStageResult,
  evidence: unknown,
  usage: Usage,
  status: 'must_stop' | 'blocked',
  requestedAction: string | null,
  verifyRecovery?: VerifyRecoveryEvidence,
): Promise<Result<ManagedTicketTickResult>> {
  const requestedIsMustStop =
    requestedAction !== null &&
    isMustStopAction(requestedAction, ticketPackage.must_stop?.actions ?? [])
  const mustStop = status === 'must_stop' || requestedIsMustStop
  const decision = verifyRecovery === undefined ? result.decision : undefined
  const gitEvidence = objectRecord(objectRecord(evidence)?.git)
  const cleanSameHeadInput =
    verifyRecovery === undefined &&
    !mustStop &&
    claim.task.current_stage === 'execute' &&
    gitEvidence?.clean === true &&
    typeof gitEvidence.input_commit === 'string' &&
    gitEvidence.output_commit === gitEvidence.input_commit
      ? gitEvidence.input_commit
      : null
  const pendingSameHeadCiRework =
    cleanSameHeadInput === null ? null : ciReworkForInput(claim.task.handoff, cleanSameHeadInput)
  const question =
    (verifyRecovery === undefined
      ? decision?.question
      : `提交 ${verifyRecovery.binding.commit} 的同提交重验仍未通过。` +
        `阶段 ${stageId}，失败指纹 ${verifyRecovery.failure.fingerprint}。` +
        `检查：${verifyFailureSummary(failedChecks(result))}。` +
        '请根据独立证据判定是否授权针对该组检查返工。' +
        '需要基线对照时，请先在隔离且条件可比的环境中核实。原因不明或属于环境故障时请停止。') ??
    (requestedAction === null
      ? `阶段 ${result.stage} 阻塞：${result.summary}`
      : `阶段 ${result.stage} 请求执行未授权动作：${requestedAction}`)
  const options =
    verifyRecovery !== undefined
      ? VERIFY_REWORK_DECISION.options
      : mustStop || requestedAction !== null || decision === undefined
        ? ['停止并等待人工处理（推荐）', '批准本次继续（仅一次）']
        : [...decision.options.slice(0, 11), '停止并等待人工处理']
  const baseOptionSpecs: readonly DecisionOptionLike[] | undefined =
    verifyRecovery !== undefined
      ? [
          { text: VERIFY_REWORK_DECISION.options[0], control_effect: 'stop_and_wait' },
          { text: VERIFY_REWORK_DECISION.options[1], control_effect: 'approve_once' },
        ]
      : mustStop || requestedAction !== null || decision === undefined
        ? [
            { text: '停止并等待人工处理（推荐）', control_effect: 'stop_and_wait' },
            { text: '批准本次继续（仅一次）', control_effect: 'approve_once' },
          ]
        : [
            ...decision.options.slice(0, 11).map((text) => ({
              text,
              control_effect: 'business_choice' as const,
            })),
            { text: '停止并等待人工处理', control_effect: 'stop_and_wait' as const },
          ]
  const isScopeMeta =
    verifyRecovery === undefined &&
    isScopeExpansionDecisionMeta({
      actionCategory: decision?.action_category,
      decisionKey: decision?.decision_key,
      requestedAction,
      options: decision?.options,
    })
  const normalizeAsCiReobservation = pendingSameHeadCiRework !== null && !isScopeMeta
  const code = mustStop
    ? 'MUST_STOP'
    : !normalizeAsCiReobservation && requestedAction !== null
      ? 'UNAUTHORIZED_ACTION'
      : 'DECISION_REQUIRED'
  try {
    const paused = await withManagedTicketClaim(claim, async (c) => {
      const preparedScope = isScopeMeta
        ? await prepareScopeExpansionDecisionInTx(c, claim.task, {
            question,
            options,
            affectedResources: decision?.impact.affected_resources ?? [],
          })
        : null
      const ciReobservationSpecs: readonly DecisionOptionLike[] | null =
        normalizeAsCiReobservation && pendingSameHeadCiRework !== null
          ? [
              {
                text: '重新观测当前 PR 同提交 required checks（若已转绿则直接继续交付）',
                control_effect: 'business_choice',
                action_kind: 'reobserve_checks',
              },
              {
                text: '回到 execute 修改代码并生成新提交重跑 CI',
                control_effect: 'business_choice',
                action_kind: 'rework_execute',
              },
              {
                text: '停止并等待人工处理',
                control_effect: 'stop_and_wait',
                action_kind: 'stop_and_wait',
              },
            ]
          : null
      const effectiveQuestion =
        ciReobservationSpecs !== null && pendingSameHeadCiRework !== null
          ? `PR #${pendingSameHeadCiRework.pr_number}（${pendingSameHeadCiRework.head_sha.slice(0, 8)}）处于同提交 CI 返工且本地无代码改动：${question}`
          : (preparedScope?.question ?? question)
      const effectiveOptions =
        ciReobservationSpecs !== null
          ? ciReobservationSpecs.map((spec) => spec.text)
          : (preparedScope?.options ?? options)
      const effectiveOptionSpecs =
        ciReobservationSpecs !== null
          ? ciReobservationSpecs
          : (preparedScope?.optionSpecs ?? baseOptionSpecs)
      const effectiveConstraints =
        verifyRecovery === undefined
          ? (preparedScope?.constraints ?? [])
          : [
              `stage:${stageId}`,
              `binding:${sha256CanonicalJson(verifyRecovery.binding)}`,
              `evidence:${sha256CanonicalJson(evidence)}`,
            ]
      const resolvedKind =
        ciReobservationSpecs !== null
          ? ('recovery' as const)
          : verifyRecovery !== undefined
            ? VERIFY_REWORK_DECISION.kind
            : preparedScope?.expandable === true &&
                !mustStop &&
                (decision?.kind === undefined || decision.kind === 'approval')
              ? 'design'
              : (decision?.kind ?? (mustStop || requestedAction !== null ? 'approval' : 'recovery'))
      const resolvedImpact =
        ciReobservationSpecs !== null && pendingSameHeadCiRework !== null
          ? {
              environment: 'local' as const,
              reversibility: 'reversible' as const,
              affected_resources: [`check-target:${pendingSameHeadCiRework.target_id}`],
            }
          : verifyRecovery !== undefined
            ? {
                environment: 'local' as const,
                reversibility: 'reversible' as const,
                affected_resources: [`verify:${verifyRecovery.failure.fingerprint}`],
              }
            : preparedScope?.expandable === true &&
                preparedScope.scopedResources !== undefined &&
                preparedScope.scopedResources.length > 0
              ? {
                  environment: decision?.impact.environment ?? ('local' as const),
                  reversibility:
                    decision?.impact.reversibility ?? ('partially_reversible' as const),
                  affected_resources: preparedScope.scopedResources,
                }
              : (decision?.impact ?? {
                  environment: 'local' as const,
                  reversibility: 'reversible' as const,
                  affected_resources: [claim.task.worktree_path],
                })
      const rawDecisionKey =
        ciReobservationSpecs !== null
          ? 'ticket.ci.reobserve'
          : verifyRecovery === undefined
            ? (decision?.decision_key ?? `ticket.${result.stage}.${code.toLowerCase()}`)
            : VERIFY_REWORK_DECISION.decision_key
      const sanitizedDecisionKey =
        rawDecisionKey
          .toLowerCase()
          .replace(/[^a-z0-9._-]+/g, '-')
          .replace(/^[^a-z0-9]+/, '')
          .slice(0, 128) || `ticket.${result.stage}.decision`
      const rawActionCategory =
        ciReobservationSpecs !== null
          ? 'ci_check_reobservation'
          : verifyRecovery === undefined
            ? (decision?.action_category ?? requestedAction ?? 'ticket_stage')
            : VERIFY_REWORK_ACTION
      const normalizedCategory = normalizeDecisionActionCategory(rawActionCategory, {
        fallback: 'ticket_stage',
        mustStop,
      })
      const actionCategory =
        ciReobservationSpecs !== null ? 'ci_check_reobservation' : normalizedCategory.actionCategory
      const questionWithOverflow =
        requestedAction !== null &&
        requestedAction.length > 128 &&
        !effectiveQuestion.includes(requestedAction.slice(0, 48))
          ? `${effectiveQuestion.slice(0, Math.max(1, 15450))}\n（完整请求动作：${requestedAction.slice(0, 500)}）`
          : effectiveQuestion
      const decisionNow = new Date().toISOString()
      const expiresAt = defaultTechnicalDecisionExpiresAt({
        kind: resolvedKind,
        actionCategory,
        decisionKey: sanitizedDecisionKey,
        mustStop,
        requestedAction: ciReobservationSpecs !== null ? null : requestedAction,
        nowIso: decisionNow,
      })
      const request = await openDecisionRequestForTicket(
        {
          task_id: claim.task.id,
          repo_id: claim.task.repo_id,
          stage: claim.task.current_stage,
          attempt: claim.attempt,
          decision_key: sanitizedDecisionKey,
          kind: resolvedKind,
          question: questionWithOverflow,
          options: effectiveOptions,
          option_specs: effectiveOptionSpecs,
          ...(ciReobservationSpecs !== null ? { suggested_option_id: 'option-1' } : {}),
          action_category: actionCategory,
          impact: resolvedImpact,
          workflow_digest: claim.task.package_digest,
          constraints: effectiveConstraints,
          missing_information: [],
          initial_status: 'PROCESSING',
          ...(expiresAt === undefined ? {} : { expires_at: expiresAt }),
        },
        decisionNow,
        c,
      )
      if (!request.ok) throw request.error
      await c.query(
        `UPDATE managed_ticket_stage SET status='MUST_STOP',result=$2::jsonb,evidence=$3::jsonb,
           output_digest=$4,evidence_digest=$5,usage=$6::jsonb,error=$7,ended_at=now(),output_commit=$8
         WHERE id=$1`,
        [
          stageId,
          JSON.stringify(result),
          JSON.stringify(evidence),
          sha256CanonicalJson(result),
          sha256CanonicalJson(evidence),
          JSON.stringify(usage),
          code,
          verifyRecovery?.binding.commit ?? null,
        ],
      )
      assertManagedTicketStatusTransition(claim.task.status, 'WAITING_HUMAN', 'NeedDecision')
      await c.query(
        `UPDATE managed_ticket_task SET status='WAITING_HUMAN',pending_decision_id=$2,
           pending_decision_revision=$3,last_error=$4,lease_token=NULL,lease_until=NULL,
           handoff=COALESCE(handoff,'{}'::jsonb) - 'active_writer',updated_at=now()
         WHERE id=$1`,
        [claim.task.id, request.value.id, request.value.revision, code],
      )
      await ticketEvent(c, claim.task.id, 'ManagedTicketDecisionRequested', {
        stageId,
        stage: claim.task.current_stage,
        requestId: request.value.id,
        requestRevision: request.value.revision,
        code,
        requestedAction,
        question: questionWithOverflow,
        options: effectiveOptions,
        ...(verifyRecovery === undefined ? {} : { recovery: verifyRecovery.selection }),
      })
    })
    if (!paused.ok) {
      const safeFallback = await failStage(
        claim,
        stageId,
        paused.error.kind,
        usage,
        true,
        `DECISION_REQUEST_CREATE_FAILED: ${paused.error.detail}`,
        undefined,
        undefined,
        { clearHandoffKeys: ['active_writer'] },
      )
      return safeFallback.ok ? safeFallback : paused
    }
  } catch (error) {
    const mapped = errorFrom(error, 'CONFLICT', '无法创建 ticket DecisionRequest')
    const safeFallback = await failStage(
      claim,
      stageId,
      mapped.kind,
      usage,
      true,
      `DECISION_REQUEST_CREATE_FAILED: ${mapped.detail}`,
      undefined,
      undefined,
      { clearHandoffKeys: ['active_writer'] },
    )
    return safeFallback.ok ? safeFallback : err(mapped)
  }
  return ok({ taskId: claim.task.id, status: 'WAITING_HUMAN', stage: claim.task.current_stage })
}

export async function resumeAfterDecision(
  worker: ManagedTicketWorker,
  paused: Result<ManagedTicketTickResult>,
  taskId: string,
): Promise<Result<ManagedTicketTickResult>> {
  if (!paused.ok || paused.value.status !== 'WAITING_HUMAN') return paused
  const task = await getManagedTicketTask(taskId)
  if (task === null || task.pending_decision_id === null || task.pending_decision_revision === null)
    return paused
  const request = await getDecisionRequest(task.pending_decision_id, task.pending_decision_revision)
  if (request === null || request.status !== 'PROCESSING') return paused
  if (worker.decide === undefined) {
    const fulfilled = await tryFulfillDecisionDeterministically(
      request.id,
      request.revision,
      new Date().toISOString(),
      { modelUsed: false },
    )
    if (!fulfilled.ok) return fulfilled
    if (fulfilled.value !== null) {
      return ok({
        taskId,
        status: fulfilled.value.taskStatus,
        stage:
          fulfilled.value.taskStatus === 'CHECKING' || fulfilled.value.taskStatus === 'PR_READY'
            ? 'land'
            : paused.value.stage,
      })
    }
    const escalated = await escalateDecisionRequest(
      request.id,
      request.revision,
      'worker 未提供天问 runner',
      new Date().toISOString(),
    )
    if (!escalated.ok) return escalated
    return paused
  }
  const decided = await runTicketTianwen(worker.decide, request.id, request.revision, {
    leaseSeconds: managedExecutionLeaseSeconds(worker.maxRunMs),
    ...(worker.allowedProfiles === undefined ? {} : { allowedProfiles: worker.allowedProfiles }),
  })
  if (!decided.ok) {
    if (decided.error.kind === 'CONFLICT' && decided.error.detail.includes('已由其他执行者认领')) {
      return paused
    }
    return decided
  }
  return ok({
    taskId,
    status: decided.value.status,
    stage:
      decided.value.status === 'CHECKING' || decided.value.status === 'PR_READY'
        ? 'land'
        : paused.value.stage,
  })
}
