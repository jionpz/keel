import type { PoolClient } from 'pg'
import type { ManagedTicketStageRecord, ManagedTicketTask } from '../../contracts/managed.js'
import type { Usage } from '../../contracts/types.js'
import type { VerifiedObservedFact } from './decision-acceptor.js'
import { verifyStageEvidenceRecord } from './execution-identity.js'

export interface TaskBudgetUsage {
  readonly attempts: number
  readonly tokens: number | null
  readonly cost_usd: number | null
}

const SHA256 = /^[a-f0-9]{64}$/
const GIT_SHA = /^[a-f0-9]{40}$/

function objectRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function hasOpenFindings(result: unknown): boolean {
  const review = objectRecord(objectRecord(result)?.review)
  const findings = review?.findings
  if (!Array.isArray(findings)) return true
  return findings.some((entry) => {
    const item = objectRecord(entry)
    return item !== null && item.disposition !== 'dismissed' && item.disposition !== 'fixed'
  })
}

export async function readTaskBudgetUsage(c: PoolClient, taskId: string): Promise<TaskBudgetUsage> {
  const taskRow = (
    await c.query<{ attempts: number }>('SELECT attempts FROM managed_ticket_task WHERE id=$1', [
      taskId,
    ])
  ).rows[0]
  if (taskRow === undefined) {
    return { attempts: 0, tokens: null, cost_usd: null }
  }
  const stages = await c.query<{ status: string; error: string | null; usage: unknown }>(
    'SELECT status, error, usage FROM managed_ticket_stage WHERE task_id=$1',
    [taskId],
  )
  let totalTokens = 0
  let totalCostUsd = 0
  let tokensAvailable = true
  let costAvailable = true
  for (const row of stages.rows) {
    const usage = objectRecord(row.usage)
    if (usage === null || Object.keys(usage).length === 0) {
      if (
        row.status === 'RUNNING' ||
        row.status === 'REUSED' ||
        (row.status === 'FAILED' && row.error === 'owner lease expired')
      ) {
        continue
      }
      tokensAvailable = false
      costAvailable = false
      continue
    }
    const typed = usage as Partial<Usage>
    if (
      row.status === 'FAILED' &&
      typeof row.error === 'string' &&
      (row.error === 'HARNESS_UNAVAILABLE' ||
        row.error === 'owner lease expired' ||
        row.error.startsWith('SUPERSEDED_BY_')) &&
      typed.tokens_in === null &&
      typed.tokens_out === null &&
      typed.cost_usd === null
    ) {
      continue
    }
    const hasValidTokenCounts =
      typeof typed.tokens_in === 'number' &&
      Number.isFinite(typed.tokens_in) &&
      typed.tokens_in >= 0 &&
      typeof typed.tokens_out === 'number' &&
      Number.isFinite(typed.tokens_out) &&
      typed.tokens_out >= 0
    if (hasValidTokenCounts) {
      totalTokens += (typed.tokens_in ?? 0) + (typed.tokens_out ?? 0)
    } else {
      tokensAvailable = false
    }
    if (
      typeof typed.cost_usd === 'number' &&
      Number.isFinite(typed.cost_usd) &&
      typed.cost_usd >= 0 &&
      typed.cost_basis !== 'unavailable'
    ) {
      totalCostUsd += typed.cost_usd
    } else if (hasValidTokenCounts && typed.cost_usd === null) {
      // 对仅上报精确 token 而无账单美元字段的订阅型 Harness（如 Codex CLI），按保守前沿单价上界（$15/1M in, $60/1M out）折算上限成本，既避免 high_autonomy 误锁死又防止无界烧穿。
      totalCostUsd += ((typed.tokens_in ?? 0) * 15 + (typed.tokens_out ?? 0) * 60) / 1_000_000
    } else {
      costAvailable = false
    }
  }
  return {
    attempts: Number(taskRow.attempts),
    tokens: tokensAvailable ? totalTokens : null,
    cost_usd: costAvailable ? Number(totalCostUsd.toFixed(6)) : null,
  }
}

export async function readTaskAvailableEvidence(
  c: PoolClient,
  input: {
    readonly taskId: string
    readonly headSha?: string
    readonly diffDigest?: string
  },
): Promise<readonly string[]> {
  const tags = new Set<string>()
  if (input.diffDigest !== undefined && SHA256.test(input.diffDigest)) {
    tags.add('diff')
  }
  const taskRow = (
    await c.query<
      Pick<ManagedTicketTask, 'id' | 'package_digest' | 'baseline_commit' | 'control_generation'>
    >(
      `SELECT id, package_digest, baseline_commit, control_generation
       FROM managed_ticket_task
       WHERE id=$1`,
      [input.taskId],
    )
  ).rows[0]
  if (taskRow !== undefined) {
    const stages = await c.query<
      Pick<
        ManagedTicketStageRecord,
        | 'id'
        | 'task_id'
        | 'stage'
        | 'attempt'
        | 'status'
        | 'package_digest'
        | 'baseline_commit'
        | 'input_commit'
        | 'output_commit'
        | 'output_digest'
        | 'evidence_digest'
        | 'result'
        | 'evidence'
      >
    >(
      `SELECT id, task_id, stage, attempt, status, package_digest, baseline_commit,
              input_commit, output_commit, output_digest, evidence_digest, result, evidence
       FROM managed_ticket_stage
       WHERE task_id=$1 AND status IN ('SUCCEEDED','REUSED')
       ORDER BY attempt DESC, started_at DESC`,
      [input.taskId],
    )
    for (const row of stages.rows) {
      if (input.headSha !== undefined && row.output_commit !== input.headSha) continue
      const verified = verifyStageEvidenceRecord({
        record: row,
        task: taskRow,
        ...(input.headSha === undefined ? {} : { expectedOutputCommit: input.headSha }),
        ...(input.diffDigest === undefined ? {} : { expectedDiffDigest: input.diffDigest }),
      })
      if (!verified.ok) continue
      const git = objectRecord(objectRecord(row.evidence)?.git)
      if (typeof git?.diff_digest === 'string' && SHA256.test(git.diff_digest)) {
        tags.add('diff')
      }
      if (row.stage === 'verify') {
        tags.add('verify')
        tags.add('verification')
      } else if (row.stage === 'review' && !hasOpenFindings(row.result)) {
        tags.add('review')
      }
    }
  }
  const checks = await c.query<{
    required_checks: unknown
    evidence_digest: string | null
  }>(
    `SELECT required_checks, evidence_digest
     FROM managed_check_target
     WHERE task_id=$1
       AND ($2::text IS NULL OR head_sha=$2)
       AND status='READY'
       AND evidence_digest IS NOT NULL
     ORDER BY created_at DESC
     LIMIT 1`,
    [input.taskId, input.headSha ?? null],
  )
  const checkTarget = checks.rows[0]
  if (checkTarget !== undefined && checkTarget.evidence_digest !== null) {
    tags.add('checks')
    tags.add('required_checks')
    if (Array.isArray(checkTarget.required_checks)) {
      for (const name of checkTarget.required_checks) {
        if (typeof name === 'string' && name.trim() !== '') tags.add(name)
      }
    }
  }
  return [...tags].sort()
}

export async function readTaskObservedFacts(
  c: PoolClient,
  taskId: string,
  projectId: string,
): Promise<readonly VerifiedObservedFact[]> {
  const rows = (
    await c.query<{
      id: string
      stage: string
      output_commit: string | null
      evidence_digest: string | null
      evidence: unknown
    }>(
      `SELECT id, stage, output_commit, evidence_digest, evidence
       FROM managed_ticket_stage
       WHERE task_id=$1 AND status IN ('SUCCEEDED','REUSED')
       ORDER BY attempt DESC, started_at DESC
       LIMIT 32`,
      [taskId],
    )
  ).rows
  const latestCommit =
    rows.find((row) => row.output_commit !== null && GIT_SHA.test(row.output_commit))
      ?.output_commit ?? null
  const facts: VerifiedObservedFact[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    if (
      row.output_commit === null ||
      !GIT_SHA.test(row.output_commit) ||
      row.evidence_digest === null ||
      !SHA256.test(row.evidence_digest)
    )
      continue
    const fresh = latestCommit !== null && row.output_commit === latestCommit
    const stageRef = `stage:${row.stage}:${row.id}@${row.evidence_digest}`
    if (!seen.has(stageRef)) {
      seen.add(stageRef)
      facts.push({
        ref: stageRef,
        commit_sha: row.output_commit,
        path: `stage/${row.stage}`,
        digest: row.evidence_digest,
        project_id: projectId,
        fresh,
      })
    }
    const git = objectRecord(objectRecord(row.evidence)?.git)
    const diffDigest = git?.diff_digest
    if (typeof diffDigest === 'string' && SHA256.test(diffDigest)) {
      const diffRef = `git:${row.output_commit}:diff@${diffDigest}`
      if (!seen.has(diffRef)) {
        seen.add(diffRef)
        facts.push({
          ref: diffRef,
          commit_sha: row.output_commit,
          path: 'git/diff',
          digest: diffDigest,
          project_id: projectId,
          fresh,
        })
      }
    }
  }
  return facts
}
