import type { PoolClient } from 'pg'
import { err, errorFrom, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ManagedActionOutboxClaim, ManagedTicketTask } from '../../contracts/managed.js'
import { asRole } from '../../fact/db.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { evaluateRedline } from '../../shared/redline-policy.js'
import { enqueueMergeActionIntent, getRepoBinding, type RepoActionBinding } from './action-store.js'
import { openDecisionRequestForTicket } from './decision-store.js'
import { ticketEvent } from './ticket-store.js'
import { changedFiles, diffDigest, inspectTicketWorktree, isAncestor } from './ticket-workspace.js'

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

export interface QualifyingReviewGate {
  readonly stageId: string
  readonly evidenceDigest: string
  readonly reviewerHarness: string | null
  readonly heterogeneous: boolean
  readonly independentContextId: string | null
}

/**
 * 核验任务是否存在与当前 headSha / diffDigest 精确匹配且无开放 finding 的独立 review 证据。
 */
export async function findQualifyingReviewStage(
  c: PoolClient,
  taskId: string,
  headSha: string,
  expectedDiffDigest: string,
  requiredDigest?: string | null,
): Promise<Result<QualifyingReviewGate>> {
  const row = (
    await c.query<{
      id: string
      output_commit: string | null
      evidence_digest: string | null
      result: unknown
      evidence: unknown
    }>(
      `SELECT id, output_commit, evidence_digest, result, evidence
       FROM managed_ticket_stage
       WHERE task_id=$1
         AND stage='review'
         AND status IN ('SUCCEEDED','REUSED')
       ORDER BY attempt DESC, started_at DESC
       LIMIT 1`,
      [taskId],
    )
  ).rows[0]
  if (row === undefined) {
    return err(makeError('STALE_EVIDENCE', '缺少已完成的独立 review 阶段证据'))
  }
  if (row.output_commit !== headSha) {
    return err(makeError('STALE_EVIDENCE', 'review 证据提交与当前 PR head SHA 不一致'))
  }
  if (row.evidence_digest === null || !SHA256.test(row.evidence_digest)) {
    return err(makeError('STALE_EVIDENCE', 'review 证据缺少有效 SHA256 摘要'))
  }
  if (
    requiredDigest !== undefined &&
    requiredDigest !== null &&
    row.evidence_digest !== requiredDigest
  ) {
    return err(makeError('STALE_EVIDENCE', 'review 证据摘要与 merge_pr 意图不一致'))
  }
  const gitEvidence = objectRecord(objectRecord(row.evidence)?.git)
  if (gitEvidence?.diff_digest !== expectedDiffDigest) {
    return err(makeError('STALE_EVIDENCE', 'review 证据 diff_digest 与当前工作树不一致'))
  }
  if (hasOpenFindings(row.result)) {
    return err(makeError('STAGE_GATE_FAILED', 'review 仍存在未关闭的 finding，拒绝自动合并'))
  }
  const gate = objectRecord(objectRecord(row.evidence)?.review_gate)
  if (gate !== null) {
    if (
      gate.reviewed_commit !== headSha ||
      gate.diff_digest !== expectedDiffDigest ||
      gate.open_findings !== 0
    ) {
      return err(makeError('STALE_EVIDENCE', 'review_gate 元数据与当前提交或发现不一致'))
    }
  }
  return ok({
    stageId: row.id,
    evidenceDigest: row.evidence_digest,
    reviewerHarness: typeof gate?.reviewer_harness === 'string' ? gate.reviewer_harness : null,
    heterogeneous: gate?.heterogeneous === true,
    independentContextId:
      typeof gate?.independent_context_id === 'string' ? gate.independent_context_id : null,
  })
}

/**
 * 解析评估红线与文件数时的有效基线：若任务经历过无冲突 base 同步，
 * 只计算同步后的 base_sha..head 自身变更，避免上游提交污染红线判定。
 */
export async function effectiveRedlineBaseline(
  worktreePath: string,
  task: Pick<ManagedTicketTask, 'baseline_commit' | 'handoff'>,
  headSha: string,
): Promise<string> {
  const handoff = objectRecord(task.handoff)
  const sync = objectRecord(handoff?.merge_sync)
  const syncBase = typeof sync?.base_sha === 'string' ? sync.base_sha : null
  if (
    syncBase !== null &&
    sync?.conflict !== true &&
    GIT_SHA.test(syncBase) &&
    (await isAncestor(worktreePath, syncBase, headSha))
  ) {
    return syncBase
  }
  return task.baseline_commit
}

export async function evaluateTaskRedlineForHead(
  task: Pick<ManagedTicketTask, 'worktree_path' | 'baseline_commit' | 'handoff'>,
  repo: Pick<RepoActionBinding, 'protected_paths' | 'max_auto_merge_files'>,
  headSha: string,
) {
  const baseCommit = await effectiveRedlineBaseline(task.worktree_path, task, headSha)
  const files = await changedFiles(task.worktree_path, baseCommit, headSha)
  if (!files.ok) return files
  return ok(
    evaluateRedline({
      changedFiles: files.value,
      protectedPaths: repo.protected_paths,
      maxAutoMergeFiles: repo.max_auto_merge_files,
    }),
  )
}

interface RedlineDowngradeContext {
  readonly prNumber: number
  readonly prUrl: string
  readonly headSha: string
  readonly headBranch: string
  readonly baseBranch: string
  readonly remoteUrl: string
  readonly reasons: readonly string[]
  readonly matchedFiles: readonly string[]
  readonly fileCount: number
}

export async function downgradeTaskOnRedlineInTx(
  c: PoolClient,
  task: ManagedTicketTask,
  details: RedlineDowngradeContext,
  now: string,
): Promise<Result<string>> {
  const decisionKey = `merge-redline.${sha256CanonicalJson({
    taskId: task.id,
    headSha: details.headSha,
    prNumber: details.prNumber,
    reasons: [...details.reasons].sort(),
  })}`
  const summary = details.reasons.join('；')
  const question =
    `PR #${details.prNumber}（${details.headSha.slice(0, 8)}）已通过检查与评审，但触发自动合并红线：${summary}` +
    (details.matchedFiles.length === 0
      ? ''
      : `；命中受保护文件：${details.matchedFiles.slice(0, 10).join(', ')}`) +
    `。任务已安全降级为 PR_READY + WAITING_HUMAN，请人工决定如何处理。`

  const decision = await openDecisionRequestForTicket(
    {
      task_id: task.id,
      repo_id: task.repo_id,
      stage: 'land',
      attempt: task.attempts,
      decision_key: decisionKey,
      kind: 'approval',
      question: question.slice(0, 16000),
      options: ['人工完成合并后继续归档', '暂停或取消自动合并'],
      action_category: 'merge_pr.redline',
      impact: {
        environment: 'production',
        reversibility: 'partially_reversible',
        affected_resources: [
          details.remoteUrl,
          `branch:${details.headBranch}`,
          `base:${details.baseBranch}`,
        ],
      },
      workflow_digest: task.package_digest,
      initial_status: 'WAITING_HUMAN',
    },
    now,
    c,
  )
  if (!decision.ok) return decision

  const reasonText = `REDLINE_DOWNGRADE: ${summary}`
  await c.query(
    `UPDATE managed_ticket_task
     SET status='WAITING_HUMAN',
         pending_decision_id=$2,
         pending_decision_revision=$3,
         handoff=COALESCE(handoff,'{}'::jsonb) || $4::jsonb,
         last_error=$5,
         lease_token=NULL,
         lease_until=NULL,
         updated_at=$1
     WHERE id=$6`,
    [
      now,
      decision.value.id,
      decision.value.revision,
      JSON.stringify({
        completion_target: 'merged',
        redline_downgrade: {
          triggered: true,
          downgraded_to: 'PR_READY',
          reasons: [...details.reasons],
          matched_files: [...details.matchedFiles],
          file_count: details.fileCount,
          pr_number: details.prNumber,
          pr_url: details.prUrl,
          head_sha: details.headSha,
          decision_request_id: decision.value.id,
          evaluated_at: now,
        },
      }),
      reasonText,
      task.id,
    ],
  )
  await ticketEvent(c, task.id, 'ManagedMergeRedlineDowngraded', {
    prNumber: details.prNumber,
    prUrl: details.prUrl,
    headSha: details.headSha,
    reasons: [...details.reasons],
    matchedFiles: [...details.matchedFiles],
    fileCount: details.fileCount,
    decisionRequestId: decision.value.id,
  })
  return ok(decision.value.id)
}

/**
 * 在 merge_pr 网关二次核验命中收紧后的红线时，阻塞当前 outbox 并安全降级任务到 WAITING_HUMAN。
 */
export async function downgradeMergeClaimOnRedline(
  claim: ManagedActionOutboxClaim,
  details: Omit<RedlineDowngradeContext, 'prUrl'> & { readonly prUrl: string },
  now: string,
): Promise<Result<string>> {
  return asRole('keel_control', async (c) => {
    const outboxClause =
      claim.outbox.status === 'LEASED'
        ? 'id=$3 AND status=$4 AND lease_token=$5'
        : 'id=$3 AND status=$4'
    const outboxParams =
      claim.outbox.status === 'LEASED'
        ? [
            now,
            `REDLINE_DOWNGRADE: ${details.reasons.join('; ')}`,
            claim.outbox.id,
            'LEASED',
            claim.outbox.lease_token,
          ]
        : [
            now,
            `REDLINE_DOWNGRADE: ${details.reasons.join('; ')}`,
            claim.outbox.id,
            claim.outbox.status,
          ]
    await c.query(
      `UPDATE managed_action_outbox
       SET status='BLOCKED',last_error=$2,lease_token=NULL,lease_until=NULL,updated_at=$1
       WHERE ${outboxClause}`,
      outboxParams,
    )
    if (claim.outbox.permit_id !== null) {
      await c.query(
        `UPDATE managed_execution_permit SET status='REVOKED' WHERE id=$1 AND status='VALID'`,
        [claim.outbox.permit_id],
      )
    }
    const task = (
      await c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE', [
        claim.intent.task_id,
      ])
    ).rows[0]
    if (task === undefined) return err(makeError('NOT_FOUND', '找不到 managed ticket task'))
    return downgradeTaskOnRedlineInTx(c, task, details, now)
  })
}

export interface MergeQueueDecision {
  readonly taskId: string
  readonly outcome: 'MERGING' | 'WAITING_HUMAN' | 'SKIPPED'
  readonly outboxId?: string
  readonly intentId?: string
  readonly decisionRequestId?: string
  readonly reasons?: readonly string[]
}

export interface EvaluateMergeOptions {
  readonly taskId?: string
  readonly now?: () => string
}

interface ReadyMergeCandidate {
  readonly task_id: string
  readonly target_id: string
  readonly pr_number: number
  readonly pr_url: string
  readonly head_branch: string
  readonly base_branch: string
  readonly head_sha: string
  readonly diff_digest: string
  readonly remote_url: string
  readonly check_evidence_digest: string
}

async function listReadyMergeCandidates(
  c: PoolClient,
  taskId: string | undefined,
): Promise<readonly ReadyMergeCandidate[]> {
  const rows = await c.query<ReadyMergeCandidate>(
    `SELECT t.id AS task_id,
            ct.id AS target_id,
            ct.pr_number,
            ct.pr_url,
            ct.head_branch,
            ct.base_branch,
            ct.head_sha,
            ct.diff_digest,
            ct.remote_url,
            ct.evidence_digest AS check_evidence_digest
     FROM managed_ticket_task t
     JOIN LATERAL (
       SELECT * FROM managed_check_target ct2
       WHERE ct2.task_id=t.id
         AND ct2.status='READY'
         AND ct2.evidence_digest IS NOT NULL
       ORDER BY ct2.created_at DESC
       LIMIT 1
     ) ct ON true
     WHERE ($1::uuid IS NULL OR t.id=$1)
       AND t.status='PR_READY'
       AND t.completion_target='merged'
       AND t.pending_decision_id IS NULL
       AND t.lease_token IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM managed_action_intent i
         JOIN managed_action_outbox o ON o.action_intent_id=i.id
         WHERE i.task_id=t.id
           AND i.action='merge_pr'
           AND i.head_sha=ct.head_sha
           AND o.status IN ('PENDING','LEASED','EXECUTING','UNCERTAIN','SUCCEEDED')
       )
     ORDER BY t.updated_at, t.id
     LIMIT 20`,
    [taskId ?? null],
  )
  return rows.rows
}

/**
 * 评估已通过 required checks（PR_READY）且目标为 merged 的任务：
 * 核验独立 review 门禁与红线策略；未触发红线则入队 merge_pr，触发红线或缺审则安全降级为 PR_READY + WAITING_HUMAN。
 */
export async function evaluateAndQueueMergeForReadyTicket(
  options: EvaluateMergeOptions = {},
): Promise<Result<readonly MergeQueueDecision[]>> {
  const nowFn = options.now ?? (() => new Date().toISOString())
  try {
    const candidates = await asRole('keel_control', (c) =>
      listReadyMergeCandidates(c, options.taskId),
    )
    const decisions: MergeQueueDecision[] = []
    for (const candidate of candidates) {
      const taskPreview = await asRole('keel_control', async (c) => {
        const row = await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1',
          [candidate.task_id],
        )
        return row.rows[0] ?? null
      })
      if (taskPreview === null || taskPreview.status !== 'PR_READY') {
        decisions.push({ taskId: candidate.task_id, outcome: 'SKIPPED' })
        continue
      }
      const repo = await getRepoBinding(taskPreview.repo_id)
      if (repo === null) {
        return err(makeError('NOT_FOUND', '找不到 repo 绑定'))
      }
      const worktree = await inspectTicketWorktree(taskPreview.worktree_path)
      if (!worktree.ok) {
        return worktree
      }
      if (!worktree.value.clean) {
        return err(makeError('WORKSPACE_ERROR', 'ticket worktree 不干净，不能评估自动合并'))
      }
      if (
        worktree.value.head !== candidate.head_sha ||
        worktree.value.branch !== candidate.head_branch
      ) {
        return err(makeError('CONFLICT', 'worktree HEAD 或分支与已就绪 check target 不一致'))
      }
      const diff = await diffDigest(
        taskPreview.worktree_path,
        taskPreview.baseline_commit,
        candidate.head_sha,
      )
      if (!diff.ok) return diff
      if (diff.value !== candidate.diff_digest) {
        return err(makeError('CONFLICT', 'baseline..HEAD diff_digest 与 check target 不一致'))
      }
      const redline = await evaluateTaskRedlineForHead(taskPreview, repo, candidate.head_sha)
      if (!redline.ok) return redline

      const now = nowFn()
      const settled = await asRole(
        'keel_control',
        async (c): Promise<Result<MergeQueueDecision>> => {
          const task = (
            await c.query<ManagedTicketTask>(
              'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE NOWAIT',
              [candidate.task_id],
            )
          ).rows[0]
          if (
            task === undefined ||
            task.status !== 'PR_READY' ||
            task.completion_target !== 'merged' ||
            task.pending_decision_id !== null ||
            task.lease_token !== null
          ) {
            return ok({ taskId: candidate.task_id, outcome: 'SKIPPED' })
          }
          const existingIntent = await c.query(
            `SELECT 1 FROM managed_action_intent i
           JOIN managed_action_outbox o ON o.action_intent_id=i.id
           WHERE i.task_id=$1 AND i.action='merge_pr' AND i.head_sha=$2
             AND o.status IN ('PENDING','LEASED','EXECUTING','UNCERTAIN','SUCCEEDED')
           LIMIT 1`,
            [task.id, candidate.head_sha],
          )
          if (existingIntent.rowCount !== 0) {
            return ok({ taskId: task.id, outcome: 'SKIPPED' })
          }

          const review = await findQualifyingReviewStage(
            c,
            task.id,
            candidate.head_sha,
            candidate.diff_digest,
          )
          const downgradeReasons = redline.value.triggered ? [...redline.value.reasons] : []
          if (!review.ok) {
            downgradeReasons.push(review.error.detail)
          }
          if (redline.value.triggered || !review.ok) {
            const decisionId = await downgradeTaskOnRedlineInTx(
              c,
              task,
              {
                prNumber: candidate.pr_number,
                prUrl: candidate.pr_url,
                headSha: candidate.head_sha,
                headBranch: candidate.head_branch,
                baseBranch: candidate.base_branch,
                remoteUrl: candidate.remote_url,
                reasons: downgradeReasons,
                matchedFiles: redline.value.triggered ? redline.value.matchedFiles : [],
                fileCount: redline.value.fileCount,
              },
              now,
            )
            if (!decisionId.ok) return decisionId
            return ok({
              taskId: task.id,
              outcome: 'WAITING_HUMAN',
              decisionRequestId: decisionId.value,
              reasons: downgradeReasons,
            })
          }

          const enqueued = await enqueueMergeActionIntent(c, {
            task_id: task.id,
            project_id: task.repo_id,
            repo_id: task.repo_id,
            remote_url: repo.remote_url,
            base_branch: repo.default_branch,
            head_branch: candidate.head_branch,
            head_sha: candidate.head_sha,
            diff_digest: candidate.diff_digest,
            environment: 'production',
            reversibility: 'partially_reversible',
            affected_resources: [repo.remote_url, `base:${repo.default_branch}`],
            pr_title: `Merge PR #${candidate.pr_number}: ${task.ticket_title}`,
            pr_body: `Zero-Touch Merge PR #${candidate.pr_number} (${candidate.pr_url}) for ticket ${task.ticket_id} at ${candidate.head_sha}`,
            pr_number: candidate.pr_number,
            merge_method: repo.merge_method,
            delete_branch: repo.delete_branch_on_merge,
            review_evidence_digest: review.value.evidenceDigest,
            check_evidence_digest: candidate.check_evidence_digest,
            created_at: now,
          })
          return ok({
            taskId: task.id,
            outcome: 'MERGING',
            outboxId: enqueued.outboxId,
            intentId: enqueued.intentId,
          })
        },
      )
      if (!settled.ok) return settled
      decisions.push(settled.value)
    }
    return ok(decisions)
  } catch (error) {
    return err(errorFrom(error, 'CONFLICT', '评估自动合并红线或入队 merge_pr 失败'))
  }
}
