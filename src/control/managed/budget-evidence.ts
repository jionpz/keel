import type { PoolClient } from 'pg'
import type { ManagedTicketStageRecord, ManagedTicketTask } from '../../contracts/managed.js'
import type { Usage } from '../../contracts/types.js'
import type { DelegationPolicyVersion } from '../../generated/managed.js'
import type { VerifiedObservedFact } from './decision-acceptor.js'
import { verifyStageEvidenceRecord } from './execution-identity.js'

export interface TaskBudgetUsage {
  readonly attempts: number
  readonly tokens: number | null
  readonly cost_usd: number | null
}

export interface RootWorkflowBudgetUsage {
  readonly rootWorkflowId: string | null
  readonly knownCostUsd: number
  readonly hasObservableCost: boolean
  readonly hasUnobservableCost: boolean
  readonly costUsd: number | null
  readonly knownTokens: number
  readonly hasObservableTokens: boolean
  readonly hasUnobservableTokens: boolean
  readonly tokens: number | null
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

interface UsageAccumulator {
  knownTokens: number
  hasObservableTokens: boolean
  hasUnobservableTokens: boolean
  knownCostUsd: number
  hasObservableCost: boolean
  hasUnobservableCost: boolean
}

function createUsageAccumulator(): UsageAccumulator {
  return {
    knownTokens: 0,
    hasObservableTokens: false,
    hasUnobservableTokens: false,
    knownCostUsd: 0,
    hasObservableCost: false,
    hasUnobservableCost: false,
  }
}

function accumulateStageUsage(
  acc: UsageAccumulator,
  row: { readonly status?: string; readonly error?: string | null; readonly usage: unknown },
  options: { readonly isStageRow: boolean },
): void {
  const usage = objectRecord(row.usage)
  if (usage === null || Object.keys(usage).length === 0) {
    if (
      options.isStageRow &&
      (row.status === 'RUNNING' ||
        row.status === 'REUSED' ||
        (row.status === 'FAILED' && row.error === 'owner lease expired'))
    ) {
      return
    }
    acc.hasUnobservableTokens = true
    acc.hasUnobservableCost = true
    return
  }
  const typed = usage as Partial<Usage>
  if (
    options.isStageRow &&
    row.status === 'FAILED' &&
    typeof row.error === 'string' &&
    (row.error === 'HARNESS_UNAVAILABLE' ||
      row.error === 'owner lease expired' ||
      row.error.startsWith('SUPERSEDED_BY_')) &&
    typed.tokens_in === null &&
    typed.tokens_out === null &&
    typed.cost_usd === null
  ) {
    return
  }
  const hasValidTokenCounts =
    typeof typed.tokens_in === 'number' &&
    Number.isFinite(typed.tokens_in) &&
    typed.tokens_in >= 0 &&
    typeof typed.tokens_out === 'number' &&
    Number.isFinite(typed.tokens_out) &&
    typed.tokens_out >= 0
  if (hasValidTokenCounts) {
    acc.knownTokens += (typed.tokens_in ?? 0) + (typed.tokens_out ?? 0)
    acc.hasObservableTokens = true
  } else {
    acc.hasUnobservableTokens = true
  }
  if (
    typeof typed.cost_usd === 'number' &&
    Number.isFinite(typed.cost_usd) &&
    typed.cost_usd >= 0 &&
    typed.cost_basis !== 'unavailable'
  ) {
    acc.knownCostUsd += typed.cost_usd
    acc.hasObservableCost = true
  } else {
    acc.hasUnobservableCost = true
  }
}

/** 从任意任务或工作流向上追溯至原始根工作流 ID；独立任务无所属工作流时返回 `null`。 */
export async function resolveRootWorkflowIdInTx(
  c: PoolClient,
  input: { readonly taskId?: string; readonly workflowId?: string },
): Promise<string | null> {
  let anchorWorkflowId = input.workflowId ?? null
  if (anchorWorkflowId === null && input.taskId !== undefined) {
    const bound = (
      await c.query<{ workflow_id: string }>(
        `SELECT workflow_id
         FROM managed_workflow_node
         WHERE ticket_task_id=$1
         ORDER BY updated_at DESC, graph_version DESC
         LIMIT 1`,
        [input.taskId],
      )
    ).rows[0]
    anchorWorkflowId = bound?.workflow_id ?? null
  }
  if (anchorWorkflowId === null) return null

  const rootRow = (
    await c.query<{ id: string }>(
      `WITH RECURSIVE up(id, depth) AS (
         SELECT $1::uuid, 0
         UNION
         SELECT (b.payload->>'parentWorkflowId')::uuid, u.depth + 1
         FROM up u
         JOIN managed_workflow_event b
           ON b.workflow_id = u.id
          AND b.type = 'ManagedWorkflowBound'
          AND NULLIF(b.payload->>'parentWorkflowId', '') IS NOT NULL
         WHERE u.depth < 32
       )
       SELECT id FROM up ORDER BY depth DESC LIMIT 1`,
      [anchorWorkflowId],
    )
  ).rows[0]
  return rootRow?.id ?? anchorWorkflowId
}

/** 读取项目全部委托策略版本（与 policy-store 同一列投影，供预算门禁在控制面事务内评估）。 */
export async function readRepoDelegationPoliciesInTx(
  c: PoolClient,
  projectId: string,
): Promise<readonly DelegationPolicyVersion[]> {
  const rows = await c.query<{ body: unknown }>(
    `SELECT jsonb_strip_nulls(to_jsonb(p)) AS body
     FROM (
       SELECT id, '1.0'::text AS schema_version, policy_id, version, project_id,
              approved_by_owner, approved_at, valid_from, valid_until, rules,
              supersedes_id, superseded_by, revoked_at, revoked_by,
              revocation_reason, created_at
       FROM managed_delegation_policy
     ) p
     WHERE p.project_id=$1
     ORDER BY p.policy_id, p.version`,
    [projectId],
  )
  return rows.rows.map((row) => row.body as DelegationPolicyVersion)
}

/** 汇总原始根工作流及其全部拆票/扩圈子工作流、救援与重规划累计消耗（跨重试/重启/换模型不清零）。 */
export async function readRootWorkflowBudgetUsageInTx(
  c: PoolClient,
  input: { readonly taskId?: string; readonly workflowId?: string },
): Promise<RootWorkflowBudgetUsage> {
  const rootWorkflowId = await resolveRootWorkflowIdInTx(c, input)
  let workflowIds: string[] = []
  const taskIdSet = new Set<string>()
  if (input.taskId !== undefined) taskIdSet.add(input.taskId)

  if (rootWorkflowId !== null) {
    const wfRows = await c.query<{ id: string }>(
      `WITH RECURSIVE family(id, depth) AS (
         SELECT $1::uuid, 0
         UNION
         SELECT b.workflow_id, f.depth + 1
         FROM family f
         JOIN managed_workflow_event b
           ON b.type = 'ManagedWorkflowBound'
          AND b.payload->>'parentWorkflowId' = f.id::text
         WHERE f.depth < 32
       )
       SELECT DISTINCT id FROM family`,
      [rootWorkflowId],
    )
    workflowIds = wfRows.rows.map((r) => r.id)
    if (workflowIds.length > 0) {
      const nodeTaskRows = await c.query<{ ticket_task_id: string }>(
        `SELECT DISTINCT ticket_task_id
         FROM managed_workflow_node
         WHERE workflow_id = ANY($1::uuid[])
           AND ticket_task_id IS NOT NULL`,
        [workflowIds],
      )
      for (const row of nodeTaskRows.rows) {
        taskIdSet.add(row.ticket_task_id)
      }
    }
  }

  const acc = createUsageAccumulator()
  const taskIds = [...taskIdSet]
  if (taskIds.length > 0) {
    const stageRows = await c.query<{ status: string; error: string | null; usage: unknown }>(
      `SELECT status, error, usage
       FROM managed_ticket_stage
       WHERE task_id = ANY($1::uuid[])`,
      [taskIds],
    )
    for (const row of stageRows.rows) {
      accumulateStageUsage(acc, row, { isStageRow: true })
    }
    const decisionUsageRows = await c.query<{ usage: unknown }>(
      `SELECT payload->'usage' AS usage
       FROM managed_ticket_event
       WHERE task_id = ANY($1::uuid[])
         AND (
           type = 'ManagedSupervisorUsageRecorded'
           OR type IN ('ManagedTicketDecisionDelegated', 'ManagedTicketDecisionEscalated', 'ManagedTicketTianwenUnavailable')
         )
         AND payload ? 'usage'`,
      [taskIds],
    )
    for (const row of decisionUsageRows.rows) {
      accumulateStageUsage(acc, { usage: row.usage }, { isStageRow: false })
    }
  }

  if (workflowIds.length > 0) {
    const planUsageRows = await c.query<{ usage: unknown }>(
      `SELECT payload->'usage' AS usage
       FROM managed_workflow_event
       WHERE workflow_id = ANY($1::uuid[])
         AND (
           type = 'ManagedWorkflowPlanned'
           OR (type = 'ManagedWorkflowStatusChanged' AND payload->>'action' IN ('plan_rejected', 'plan_failed'))
         )
         AND payload ? 'usage'`,
      [workflowIds],
    )
    for (const row of planUsageRows.rows) {
      accumulateStageUsage(acc, { usage: row.usage }, { isStageRow: false })
    }
  }

  const knownCostUsd = Number(acc.knownCostUsd.toFixed(6))
  return {
    rootWorkflowId,
    knownCostUsd,
    hasObservableCost: acc.hasObservableCost,
    hasUnobservableCost: acc.hasUnobservableCost,
    costUsd: acc.hasUnobservableCost ? null : acc.hasObservableCost ? knownCostUsd : null,
    knownTokens: acc.knownTokens,
    hasObservableTokens: acc.hasObservableTokens,
    hasUnobservableTokens: acc.hasUnobservableTokens,
    tokens: acc.hasUnobservableTokens ? null : acc.hasObservableTokens ? acc.knownTokens : null,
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
