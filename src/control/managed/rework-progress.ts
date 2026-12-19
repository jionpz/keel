import type { PoolClient } from 'pg'
import type { ManagedTicketStageRecord } from '../../contracts/managed.js'
import type { RequiredCheckFailureSummary } from '../../contracts/required-checks.js'
import { sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import {
  deriveRepoOwnerBudgetCaps,
  evaluateOwnerBudgetGate,
  OWNER_BUDGET_EXHAUSTED_PREFIX,
} from './adaptive-rescue-policy.js'
import {
  isAnyPolicyRevocationBlocked,
  isBudgetedPolicyRevocationBlocked,
} from './autonomy-runtime.js'
import {
  readRepoDelegationPoliciesInTx,
  readRootWorkflowBudgetUsageInTx,
} from './budget-evidence.js'

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function objectDiffDigest(evidence: unknown): string | null {
  const git = asRecord(asRecord(evidence)?.git)
  return typeof git?.diff_digest === 'string' && git.diff_digest.length > 0 ? git.diff_digest : null
}

/**
 * 归一化诊断文本以提取真实故障本质，过滤易变运行噪声（时间戳、耗时、URL、run ID、临时目录随机后缀、短/完整 hex SHA 与多余空白），
 * 防止换措辞或仅变化运行时间/日志头后重复空转并重置返工进度。
 */
export function normalizeDiagnosticText(text: string): string {
  return text
    .replace(
      /\b\d{4}-\d{2}-\d{2}[tT ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[zZ]|[+-]\d{2}:?\d{2})?\b/g,
      ' ',
    )
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|sec|secs|second|seconds|min|mins|minute|minutes|s)\b/gi, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\b(?:run|job|attempt|comment|comment_id|round|request)[-_: #]*\d+\b/gi, ' ')
    .replace(/(?:keel-[a-z0-9-]+-)[a-z0-9]{4,}\b/gi, '$1<tmp>')
    .replace(/\b[0-9a-f]{40}\b/gi, '<sha>')
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,16}\b/gi, '<sha>')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

export interface ProgressVerdict {
  readonly progressed: boolean
  readonly reason: string
  readonly signature: string | null
}

export interface VerifyFailedCheckLike {
  readonly command: string
  readonly exit_code: number
  readonly output_excerpt: string
  readonly output_digest?: string
}

function failedVerifyChecksFromResult(result: unknown): readonly VerifyFailedCheckLike[] {
  const checks = asRecord(result)?.checks
  if (!Array.isArray(checks)) return []
  const failed: VerifyFailedCheckLike[] = []
  for (const entry of checks) {
    const rec = asRecord(entry)
    if (rec === null || rec.passed === true || typeof rec.command !== 'string') continue
    failed.push({
      command: rec.command,
      exit_code: typeof rec.exit_code === 'number' ? rec.exit_code : 1,
      output_excerpt: typeof rec.output_excerpt === 'string' ? rec.output_excerpt : '',
      ...(typeof rec.output_digest === 'string' ? { output_digest: rec.output_digest } : {}),
    })
  }
  return failed
}

/** 计算 verify 失败检查列表的归一化故障签名（不依赖易变耗时与时间戳）。 */
export function computeVerifyFailureSignature(checks: readonly VerifyFailedCheckLike[]): string {
  const normalizedItems = checks
    .map((check) => {
      const cmd = normalizeDiagnosticText(check.command)
      const excerpt = normalizeDiagnosticText(check.output_excerpt)
      return [cmd, check.exit_code, excerpt] as const
    })
    .sort((left, right) => {
      if (left[0] !== right[0]) return left[0].localeCompare(right[0])
      if (left[1] !== right[1]) return left[1] - right[1]
      return left[2].localeCompare(right[2])
    })
  return sha256CanonicalJson(normalizedItems)
}

/**
 * 评估独立 `verify` 阶段返工是否取得实质进展：
 * - 禁止 diff_digest 回到历史已失败/驳回的提交快照（防回滚震荡）；
 * - 失败检查列表归一化签名未变化且失败条目未严格减少时判定无进展。
 */
export function evaluateVerifyReworkProgress(input: {
  readonly previousStages: readonly ManagedTicketStageRecord[]
  readonly currentDiffDigest: string
  readonly failedChecks: readonly VerifyFailedCheckLike[]
}): ProgressVerdict {
  const currentSignature = computeVerifyFailureSignature(input.failedChecks)
  const priorFailedDiffDigests = new Set<string>()
  const priorVerifySignatures = new Map<string, number>()

  for (const record of input.previousStages) {
    if (record.status !== 'REWORK') continue
    if (record.stage === 'verify' || record.stage === 'review') {
      const digest = objectDiffDigest(record.evidence)
      if (digest !== null) priorFailedDiffDigests.add(digest)
    }
    if (record.stage === 'verify') {
      const priorChecks = failedVerifyChecksFromResult(record.result)
      if (priorChecks.length > 0) {
        const sig = computeVerifyFailureSignature(priorChecks)
        const prevMinCount = priorVerifySignatures.get(sig)
        priorVerifySignatures.set(
          sig,
          prevMinCount === undefined
            ? priorChecks.length
            : Math.min(prevMinCount, priorChecks.length),
        )
      }
    }
  }

  if (priorFailedDiffDigests.has(input.currentDiffDigest)) {
    return {
      progressed: false,
      reason: 'diff_oscillation',
      signature: currentSignature,
    }
  }

  const seenCount = priorVerifySignatures.get(currentSignature)
  if (seenCount !== undefined && input.failedChecks.length >= seenCount) {
    return {
      progressed: false,
      reason: 'same_verify_failure',
      signature: currentSignature,
    }
  }

  return {
    progressed: true,
    reason: 'new_verify_progress',
    signature: currentSignature,
  }
}

function normalizedFindingKeysFromResult(result: unknown): readonly string[] {
  const findings = asRecord(asRecord(result)?.review)?.findings
  if (!Array.isArray(findings)) return []
  const keys: string[] = []
  for (const entry of findings) {
    const rec = asRecord(entry)
    if (rec === null) continue
    if (rec.disposition === 'dismissed' || rec.disposition === 'fixed') continue
    const summary = typeof rec.summary === 'string' ? normalizeDiagnosticText(rec.summary) : ''
    const reason = typeof rec.reason === 'string' ? normalizeDiagnosticText(rec.reason) : ''
    keys.push(sha256CanonicalJson([summary, reason]))
  }
  return keys
}

/**
 * 评估本地 `review` 阶段返工是否取得实质进展（兼容 `#498` 并增加 `diff_digest` 震荡检测与易变文本归一化）。
 */
export function evaluateReviewReworkProgress(input: {
  readonly previousStages: readonly ManagedTicketStageRecord[]
  readonly currentDiffDigest: string
  readonly result: unknown
}): ProgressVerdict {
  const currentKeys = normalizedFindingKeysFromResult(input.result)
  const signature = sha256CanonicalJson([...currentKeys].sort())
  const priorFindings = new Set<string>()
  const priorRejectedDiffs = new Set<string>()

  for (const record of input.previousStages) {
    if (record.status !== 'REWORK') continue
    if (record.stage === 'review' || record.stage === 'verify') {
      const digest = objectDiffDigest(record.evidence)
      if (digest !== null) priorRejectedDiffs.add(digest)
    }
    if (record.stage === 'review') {
      for (const key of normalizedFindingKeysFromResult(record.result)) {
        priorFindings.add(key)
      }
    }
  }

  if (priorRejectedDiffs.has(input.currentDiffDigest)) {
    return {
      progressed: false,
      reason: 'diff_oscillation',
      signature,
    }
  }

  if (currentKeys.some((key) => !priorFindings.has(key))) {
    return {
      progressed: true,
      reason: 'new_review_finding',
      signature,
    }
  }

  return {
    progressed: false,
    reason: 'repeated_review_finding',
    signature,
  }
}

export interface PriorCiReworkRecord {
  readonly reason: string | null
  readonly baseSha: string | null
  readonly conflictFiles: readonly string[]
  readonly failedChecks: readonly RequiredCheckFailureSummary[]
}

function ciChecksHaveDiagnosticDetails(checks: readonly RequiredCheckFailureSummary[]): boolean {
  return checks.some((check) => {
    const title = check.title ? normalizeDiagnosticText(check.title) : ''
    const summary = check.summary ? normalizeDiagnosticText(check.summary) : ''
    const excerpt = check.excerpt ? normalizeDiagnosticText(check.excerpt) : ''
    const steps = (check.failedSteps ?? [])
      .map((step) => normalizeDiagnosticText(step))
      .filter((step) => step !== '')
    return title !== '' || summary !== '' || excerpt !== '' || steps.length > 0
  })
}

export function computeCiFailureSignature(checks: readonly RequiredCheckFailureSummary[]): string {
  const normalized = checks
    .map((check) => {
      const name = normalizeDiagnosticText(check.name)
      const conclusion = normalizeDiagnosticText(check.conclusion)
      const title = check.title ? normalizeDiagnosticText(check.title) : ''
      const summary = check.summary ? normalizeDiagnosticText(check.summary) : ''
      const excerpt = check.excerpt ? normalizeDiagnosticText(check.excerpt) : ''
      const steps = (check.failedSteps ?? [])
        .map((step) => normalizeDiagnosticText(step))
        .filter((step) => step !== '')
        .sort()
      return [name, conclusion, title, summary, excerpt, steps] as const
    })
    .sort((left, right) => {
      if (left[0] !== right[0]) return left[0].localeCompare(right[0])
      if (left[1] !== right[1]) return left[1].localeCompare(right[1])
      return `${left[2]}:${left[3]}`.localeCompare(`${right[2]}:${right[3]}`)
    })
  return sha256CanonicalJson(normalized)
}

function checkNameKeySet(checks: readonly RequiredCheckFailureSummary[]): ReadonlySet<string> {
  return new Set(
    checks.map(
      (check) =>
        `${normalizeDiagnosticText(check.name)}:${normalizeDiagnosticText(check.conclusion)}`,
    ),
  )
}

/**
 * 评估远端 CI / PR 冲突自动返工在 `high_autonomy` 下是否取得实质进展。
 */
export function evaluateCiReworkProgress(input: {
  readonly priorCiEvents: readonly PriorCiReworkRecord[]
  readonly priorFailedDiffDigests: ReadonlySet<string>
  readonly currentDiffDigest: string
  readonly failureKind: string
  readonly baseSha: string | null
  readonly conflictFiles: readonly string[]
  readonly failedChecks: readonly RequiredCheckFailureSummary[]
  readonly ciReworkCount: number
  readonly defaultLimit: number
}): ProgressVerdict {
  const normalizedFiles = [...input.conflictFiles].sort()
  if (input.failureKind === 'PR_CONFLICT' || normalizedFiles.length > 0) {
    const conflictSig = sha256CanonicalJson({
      baseSha: input.baseSha,
      files: normalizedFiles,
    })
    if (input.baseSha !== null) {
      const priorSameBase = input.priorCiEvents.filter(
        (item) => item.baseSha === input.baseSha && item.conflictFiles.length > 0,
      )
      if (priorSameBase.length > 0) {
        const minPriorFiles = priorSameBase.reduce(
          (min, item) => Math.min(min, item.conflictFiles.length),
          Number.POSITIVE_INFINITY,
        )
        const exactSameSet = priorSameBase.some(
          (item) =>
            sha256CanonicalJson([...item.conflictFiles].sort()) ===
            sha256CanonicalJson(normalizedFiles),
        )
        if (exactSameSet || normalizedFiles.length >= minPriorFiles) {
          return {
            progressed: false,
            reason: 'same_base_conflict',
            signature: conflictSig,
          }
        }
      }
    }
    return {
      progressed: true,
      reason: 'new_conflict_progress',
      signature: conflictSig,
    }
  }

  const checkSig = computeCiFailureSignature(input.failedChecks)
  if (input.priorFailedDiffDigests.has(input.currentDiffDigest)) {
    return {
      progressed: false,
      reason: 'diff_oscillation',
      signature: checkSig,
    }
  }

  const priorCheckEvents = input.priorCiEvents.filter((item) => item.failedChecks.length > 0)
  if (priorCheckEvents.length === 0) {
    return {
      progressed: true,
      reason: 'first_ci_failure',
      signature: checkSig,
    }
  }

  if (ciChecksHaveDiagnosticDetails(input.failedChecks)) {
    const matchingPrior = priorCheckEvents.filter(
      (item) => computeCiFailureSignature(item.failedChecks) === checkSig,
    )
    if (matchingPrior.length > 0) {
      const minPriorCount = matchingPrior.reduce(
        (min, item) => Math.min(min, item.failedChecks.length),
        Number.POSITIVE_INFINITY,
      )
      if (input.failedChecks.length >= minPriorCount) {
        return {
          progressed: false,
          reason: 'same_ci_failure',
          signature: checkSig,
        }
      }
    }
    return {
      progressed: true,
      reason: 'new_ci_progress',
      signature: checkSig,
    }
  }

  // 无文本摘要的黑盒 check：在默认额度内允许基础返工；超过默认额度必须有失败集合变化或严格减少
  const currentNames = checkNameKeySet(input.failedChecks)
  const latestPriorNames = checkNameKeySet(priorCheckEvents.at(-1)?.failedChecks ?? [])
  const sameOpaqueSet =
    currentNames.size === latestPriorNames.size &&
    [...currentNames].every((name) => latestPriorNames.has(name))
  if (sameOpaqueSet && input.ciReworkCount >= input.defaultLimit) {
    return {
      progressed: false,
      reason: 'opaque_ci_no_progress',
      signature: checkSig,
    }
  }
  return {
    progressed: !sameOpaqueSet || input.ciReworkCount < input.defaultLimit,
    reason: !sameOpaqueSet ? 'new_ci_progress' : 'within_default_limit',
    signature: checkSig,
  }
}

export function normalizeExternalReviewFeedback(body: string): string {
  const withoutComments = body.replace(/<!--[\s\S]*?-->/g, ' ')
  return normalizeDiagnosticText(withoutComments)
}

/**
 * 评估外部受信 `review:v1 verdict=changes` 是否属于新提交上的实质新意见：
 * - 若新提交对应的 diff_digest 曾出现在历史 `managed_pr_review_revision` 对应 intent 中 -> 阻断为 `diff_oscillation`；
 * - 若归一化后的反馈文本与历史任意一轮完全一致（仅改空白/时间戳/大小写/SHA） -> 阻断为 `same_external_review_feedback`；
 * - 否则判定有新进展并允许进入新一轮修正（绝不自动放行合并）。
 */
export function evaluateExternalPrReviewProgress(input: {
  readonly priorRevisions: readonly { readonly sanitizedBody: string }[]
  readonly priorReviewedDiffDigests: ReadonlySet<string>
  readonly currentDiffDigest: string | null
  readonly sanitizedBody: string
}): ProgressVerdict {
  const normalizedBody = normalizeExternalReviewFeedback(input.sanitizedBody)
  const signature = sha256Text(normalizedBody)

  if (
    input.currentDiffDigest !== null &&
    input.priorReviewedDiffDigests.has(input.currentDiffDigest)
  ) {
    return {
      progressed: false,
      reason: 'diff_oscillation',
      signature,
    }
  }

  const seenBodies = new Set(
    input.priorRevisions.map((item) => normalizeExternalReviewFeedback(item.sanitizedBody)),
  )
  if (normalizedBody !== '' && seenBodies.has(normalizedBody)) {
    return {
      progressed: false,
      reason: 'same_external_review_feedback',
      signature,
    }
  }

  return {
    progressed: true,
    reason: 'new_external_review_feedback',
    signature,
  }
}

/**
 * 事务内核对 `#505` 所有者根工作流硬预算与委托策略有效性（复用统一口径，绝不绕过撤销或显式上限）。
 */
export async function checkHighAutonomyRootBudgetInTx(
  c: PoolClient,
  input: {
    readonly taskId: string
    readonly repoId: string
    readonly now: string
    readonly requireActiveDelegation?: boolean
  },
): Promise<
  | { readonly allowed: true }
  | {
      readonly allowed: false
      readonly code: 'PERMISSION_DENIED' | 'OWNER_BUDGET_EXHAUSTED'
      readonly detail: string
    }
> {
  const policies = await readRepoDelegationPoliciesInTx(c, input.repoId)
  const usage = await readRootWorkflowBudgetUsageInTx(c, {
    taskId: input.taskId,
    now: input.now,
  })
  const caps = deriveRepoOwnerBudgetCaps(policies, input.now, {
    hardDeadlineAt: usage.ownerHardDeadlineAt,
  })

  if (
    isBudgetedPolicyRevocationBlocked(caps) ||
    (input.requireActiveDelegation === true && isAnyPolicyRevocationBlocked(caps))
  ) {
    return {
      allowed: false,
      code: 'PERMISSION_DENIED',
      detail: '委托策略已被所有者撤销且无有效替代版本，停止自动返工或同步并等待人工确认',
    }
  }

  const gate = evaluateOwnerBudgetGate(caps, usage, input.now)
  if (gate.exhausted) {
    return {
      allowed: false,
      code: 'OWNER_BUDGET_EXHAUSTED',
      detail: `${OWNER_BUDGET_EXHAUSTED_PREFIX} ${gate.detail}`,
    }
  }

  return { allowed: true }
}
