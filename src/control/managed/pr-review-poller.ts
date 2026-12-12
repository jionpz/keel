import { err, errorFrom, makeError, ok, type Result } from '../../contracts/errors.js'
import type { IssueGateway } from '../../contracts/issue-gateway.js'
import type { ManagedTicketTask } from '../../contracts/managed.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import { asRole } from '../../fact/db.js'
import { parseRemoteUrl } from '../../fact/github-remote.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { isReviewReworkEnabled, type ReviewReworkConfig } from '../../shared/review-config.js'
import { enqueueManagedTicketWriteback, loadKeelPrCommentIds } from '../issue-writeback.js'
import { selectLatestValidReviewComment } from '../review-marker.js'
import { openDecisionRequestForTicket } from './decision-store.js'
import {
  checkHighAutonomyRootBudgetInTx,
  evaluateExternalPrReviewProgress,
} from './rework-progress.js'
import { blockPendingActionsInTx } from './ticket-control.js'
import { buildReworkHandoffPatch } from './ticket-rework.js'
import { assertManagedTicketStatusTransition, ticketEvent } from './ticket-store.js'
import { invalidateNodeEvidence, syncManagedWorkflowStatusInTx } from './workflow-store.js'

export interface ManagedPrReviewPollOutcome {
  readonly taskId: string
  readonly prNumber: number
  readonly headSha: string
  readonly commentId: number
  readonly reviewer: string
  readonly outcome: 'revising' | 'limit_reached' | 'skipped'
  readonly round: number
}

export interface ManagedPrReviewPollerDeps {
  readonly shouldStop?: () => boolean
  readonly issues: IssueGateway
  readonly pullRequestStates?: PullRequestStateGateway
  readonly reviewRework: ReviewReworkConfig
  readonly now?: () => string
}

interface ManagedPrReviewCandidate {
  readonly task_id: string
  readonly repo_id: string
  readonly autonomy_preset: string
  readonly remote_url: string
  readonly default_branch: string
  readonly status: string
  readonly attempts: number
  readonly max_attempts: number
  readonly pr_rework_count: number
  readonly package_digest: string
  readonly pr_number: number
  readonly pr_url: string
  readonly head_sha: string
  readonly head_branch: string
  readonly external_issue: string | null
}

function resolveOwnerAndRepo(
  remoteUrl: string,
  externalIssue: string | null,
): { readonly owner: string; readonly repo: string } | null {
  const parsed = parseRemoteUrl(remoteUrl)
  if (parsed.ok) {
    return { owner: parsed.value.owner, repo: parsed.value.repo }
  }
  if (remoteUrl.startsWith('file://') && externalIssue !== null) {
    const match = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)#([1-9]\d*)$/.exec(externalIssue)
    if (match !== null) {
      return { owner: match[1] as string, repo: match[2] as string }
    }
  }
  return null
}

/**
 * 轮询已开 PR 且处于 CHECKING / PR_READY / WAITING_HUMAN 的 managed 任务，
 * 识别受信外部审核者在当前 head_sha 上发表的 `review:v1 verdict=changes` 评论并触发受控返工或停人兜底。
 */
export async function pollManagedPrReviewReworkOnce(
  deps: ManagedPrReviewPollerDeps,
): Promise<Result<readonly ManagedPrReviewPollOutcome[]>> {
  if (!isReviewReworkEnabled(deps.reviewRework)) return ok([])
  const nowFn = deps.now ?? (() => new Date().toISOString())

  try {
    const candidates = await asRole('keel_control', async (c) => {
      const rows = await c.query<ManagedPrReviewCandidate>(
        `SELECT DISTINCT ON (t.id)
                t.id AS task_id,
                t.repo_id,
                r.autonomy_preset,
                r.remote_url,
                r.default_branch,
                t.status,
                t.attempts,
                t.max_attempts,
                t.pr_rework_count,
                t.package_digest,
                ct.pr_number,
                ct.pr_url,
                ct.head_sha,
                ct.head_branch,
                w.external_issue
         FROM managed_ticket_task t
         JOIN repo r ON r.id = t.repo_id
         JOIN managed_check_target ct ON ct.task_id = t.id
         LEFT JOIN managed_workflow_node n ON n.ticket_task_id = t.id
         LEFT JOIN managed_workflow w ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
         WHERE t.status IN ('CHECKING', 'PR_READY', 'WAITING_HUMAN')
           AND NOT EXISTS (
             SELECT 1 FROM managed_pr_review_revision rv
             WHERE rv.task_id = t.id AND rv.pr_number = ct.pr_number AND rv.head_sha = ct.head_sha
           )
         ORDER BY t.id, ct.created_at DESC, n.graph_version DESC NULLS LAST`,
      )
      return rows.rows
    })

    const outcomes: ManagedPrReviewPollOutcome[] = []
    for (const candidate of candidates) {
      if (deps.shouldStop?.()) break
      const slug = resolveOwnerAndRepo(candidate.remote_url, candidate.external_issue)
      if (slug === null) continue

      if (deps.pullRequestStates?.getPullRequest !== undefined) {
        const prState = await deps.pullRequestStates.getPullRequest({
          repoId: candidate.repo_id,
          remoteUrl: candidate.remote_url,
          number: candidate.pr_number,
        })
        if (!prState.ok) return prState
        if (
          prState.value.state !== 'open' ||
          (prState.value.headSha !== null && prState.value.headSha !== candidate.head_sha)
        ) {
          continue
        }
      }

      const listed = await deps.issues.listIssueComments(candidate.remote_url, candidate.pr_number)
      if (!listed.ok) return listed
      if (listed.value.truncated) {
        return err(makeError('CONFLICT', 'PR 评论分页截断，无法安全识别 managed PR 外部审核结论'))
      }

      const keelCommentIds = await loadKeelPrCommentIds(candidate.repo_id, candidate.pr_number)
      const selected = selectLatestValidReviewComment({
        comments: listed.value.comments,
        headSha: candidate.head_sha,
        owner: slug.owner,
        repo: slug.repo,
        prNumber: candidate.pr_number,
        keelCommentIds,
        config: deps.reviewRework,
      })
      if (selected === null || selected.verdict === 'pass') continue

      const now = nowFn()
      const applied = await asRole(
        'keel_control',
        async (c): Promise<ManagedPrReviewPollOutcome> => {
          const boundary = await blockPendingActionsInTx(
            c,
            candidate.task_id,
            `收到受信审核方 ${selected.author} review:v1 verdict=changes`,
            now,
          )
          const task = (
            await c.query<ManagedTicketTask & { readonly pr_rework_count: number }>(
              'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
              [candidate.task_id],
            )
          ).rows[0]
          if (
            task === undefined ||
            !['CHECKING', 'PR_READY', 'WAITING_HUMAN'].includes(task.status)
          ) {
            return {
              taskId: candidate.task_id,
              prNumber: candidate.pr_number,
              headSha: selected.sha,
              commentId: selected.commentId,
              reviewer: selected.author,
              outcome: 'skipped',
              round: candidate.pr_rework_count,
            }
          }
          const latestCt = (
            await c.query<{ head_sha: string; diff_digest: string | null }>(
              `SELECT head_sha, diff_digest FROM managed_check_target WHERE task_id=$1 ORDER BY created_at DESC LIMIT 1`,
              [task.id],
            )
          ).rows[0]
          if (latestCt?.head_sha !== selected.sha) {
            return {
              taskId: task.id,
              prNumber: candidate.pr_number,
              headSha: selected.sha,
              commentId: selected.commentId,
              reviewer: selected.author,
              outcome: 'skipped',
              round: Number(task.pr_rework_count ?? 0),
            }
          }
          const dup = await c.query(
            `SELECT 1 FROM managed_pr_review_revision
           WHERE (repo_id=$1 AND pr_number=$2 AND comment_id=$3)
              OR (task_id=$4 AND pr_number=$2 AND head_sha=$5)
           LIMIT 1`,
            [task.repo_id, candidate.pr_number, selected.commentId, task.id, selected.sha],
          )
          if (dup.rowCount !== 0) {
            return {
              taskId: task.id,
              prNumber: candidate.pr_number,
              headSha: selected.sha,
              commentId: selected.commentId,
              reviewer: selected.author,
              outcome: 'skipped',
              round: Number(task.pr_rework_count ?? 0),
            }
          }

          const currentRound = Number(task.pr_rework_count ?? 0)
          const highAutonomyUnlimited =
            candidate.autonomy_preset === 'high_autonomy' &&
            deps.reviewRework.explicitMaxRounds !== true
          let budgetVerdict: Awaited<ReturnType<typeof checkHighAutonomyRootBudgetInTx>> = {
            allowed: true,
          }
          let progressVerdict: ReturnType<typeof evaluateExternalPrReviewProgress> | null = null
          if (highAutonomyUnlimited) {
            budgetVerdict = await checkHighAutonomyRootBudgetInTx(c, {
              taskId: task.id,
              repoId: task.repo_id,
              now,
              requireActiveDelegation: true,
            })
            if (budgetVerdict.allowed) {
              const priorRows = (
                await c.query<{ sanitized_body: string; diff_digest: string | null }>(
                  `SELECT rv.sanitized_body,
                          COALESCE(
                            (SELECT ct2.diff_digest FROM managed_check_target ct2
                             WHERE ct2.task_id=rv.task_id AND ct2.pr_number=rv.pr_number AND ct2.head_sha=rv.head_sha
                             ORDER BY ct2.created_at DESC LIMIT 1),
                            (SELECT ai.diff_digest FROM managed_action_intent ai
                             WHERE ai.task_id=rv.task_id AND ai.action='push_and_pr' AND ai.head_sha=rv.head_sha
                             ORDER BY ai.created_at DESC LIMIT 1)
                          ) AS diff_digest
                   FROM managed_pr_review_revision rv
                   WHERE rv.task_id=$1 AND rv.pr_number=$2
                   ORDER BY rv.revision_round ASC, rv.created_at ASC`,
                  [task.id, candidate.pr_number],
                )
              ).rows
              const priorReviewedDiffDigests = new Set(
                priorRows
                  .map((r) => r.diff_digest)
                  .filter((d): d is string => typeof d === 'string' && d.length > 0),
              )
              progressVerdict = evaluateExternalPrReviewProgress({
                priorRevisions: priorRows.map((r) => ({ sanitizedBody: r.sanitized_body })),
                priorReviewedDiffDigests,
                currentDiffDigest: latestCt.diff_digest,
                sanitizedBody: selected.sanitizedBody,
              })
            }
          }
          const canRework = highAutonomyUnlimited
            ? budgetVerdict.allowed &&
              (progressVerdict?.progressed ?? false) &&
              task.attempts < task.max_attempts
            : currentRound < deps.reviewRework.maxRounds && task.attempts < task.max_attempts
          const effectiveLimit = highAutonomyUnlimited
            ? Math.max(deps.reviewRework.maxRounds, currentRound + 1)
            : deps.reviewRework.maxRounds
          const workflowNode = (
            await c.query<{ id: string; workflow_id: string; status: string }>(
              `SELECT id, workflow_id, status
             FROM managed_workflow_node
             WHERE ticket_task_id=$1
             ORDER BY graph_version DESC
             LIMIT 1`,
              [task.id],
            )
          ).rows[0]
          const nextGeneration = Number(task.control_generation) + 1

          if (canRework) {
            const nextRound = currentRound + 1
            await c.query(
              `INSERT INTO managed_pr_review_revision
             (task_id, repo_id, pr_number, comment_id, head_sha, reviewer, sanitized_body, revision_round, outcome, created_at, updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'revising',$9::timestamptz,$9::timestamptz)`,
              [
                task.id,
                task.repo_id,
                candidate.pr_number,
                selected.commentId,
                selected.sha,
                selected.author,
                selected.sanitizedBody,
                nextRound,
                now,
              ],
            )
            await c.query(
              `UPDATE managed_check_target
             SET status='FAILED', last_error='SUPERSEDED_BY_PR_REWORK', updated_at=$2
             WHERE task_id=$1 AND status IN ('PENDING','CHECKING')`,
              [task.id, now],
            )
            await c.query(
              `UPDATE managed_decision_request
             SET status='CANCELLED', updated_at=$2
             WHERE managed_ticket_task_id=$1
               AND status IN ('OPEN','PROCESSING','WAITING_HUMAN')`,
              [task.id, now],
            )
            if (workflowNode !== undefined) {
              await invalidateNodeEvidence(
                c,
                workflowNode.workflow_id,
                workflowNode.id,
                'external review:v1 changes requested',
                ['verify', 'review', 'land'],
              )
              await c.query(
                `UPDATE managed_workflow_node
               SET status='READY', last_error=NULL, updated_at=$2
               WHERE id=$1 AND status NOT IN ('ARCHIVED','CANCELLED')`,
                [workflowNode.id, now],
              )
              await syncManagedWorkflowStatusInTx(c, workflowNode.workflow_id, 'READY', undefined, {
                expectedFromStatuses: [
                  'READY',
                  'RUNNING',
                  'WAITING_HUMAN',
                  'WAITING_GATEWAY',
                  'PAUSED',
                ],
                allowSameNonTerminal: true,
                lastError: null,
                clearLease: true,
                updatedAt: now,
              })
            }
            assertManagedTicketStatusTransition(task.status, 'READY')
            const prReworkHandoff = {
              pr_number: candidate.pr_number,
              pr_url: candidate.pr_url,
              head_sha: selected.sha,
              round: nextRound,
              limit: effectiveLimit,
              source: 'review_v1',
              comment_id: selected.commentId,
              reviewer: selected.author,
              feedback: selected.sanitizedBody,
              requested_at: now,
            }
            await c.query(
              `UPDATE managed_ticket_task
             SET status='READY',
                 current_stage='execute',
                 control_generation=$2,
                 pr_rework_count=$3,
                 max_attempts=CASE WHEN $6::boolean THEN GREATEST(max_attempts, attempts + 4) ELSE max_attempts END,
                 pending_decision_id=NULL,
                 pending_decision_revision=NULL,
                 lease_token=NULL,
                 lease_until=NULL,
                 last_error=NULL,
                 handoff=COALESCE(handoff,'{}'::jsonb) || $4::jsonb,
                 updated_at=$5
             WHERE id=$1`,
              [
                task.id,
                nextGeneration,
                nextRound,
                JSON.stringify(
                  buildReworkHandoffPatch(
                    {
                      kind: 'pr_review',
                      base_sha: task.baseline_commit,
                      head_sha: selected.sha,
                      round: nextRound,
                      limit: effectiveLimit,
                      feedback_facts: prReworkHandoff,
                      requested_at: now,
                    },
                    { pr_rework: prReworkHandoff },
                  ),
                ),
                now,
                highAutonomyUnlimited,
              ],
            )
            await ticketEvent(c, task.id, 'ManagedPrReworkRequested', {
              ...prReworkHandoff,
              controlGeneration: nextGeneration,
              ...boundary,
            })
            return {
              taskId: task.id,
              prNumber: candidate.pr_number,
              headSha: selected.sha,
              commentId: selected.commentId,
              reviewer: selected.author,
              outcome: 'revising',
              round: nextRound,
            }
          }

          // 达到上限、无实质进展或预算耗尽：登记 limit_reached 并确保停留在 WAITING_HUMAN 等待人工决定
          const limitMessage = !budgetVerdict.allowed
            ? budgetVerdict.detail
            : highAutonomyUnlimited && progressVerdict?.progressed === false
              ? `PR_REWORK_LIMIT: 外部 review:v1 verdict=changes 无实质新进展（${progressVerdict.reason}，当前第 ${currentRound} 轮）`
              : currentRound >= deps.reviewRework.maxRounds
                ? `PR_REWORK_LIMIT: 已达外部 review:v1 自动返工上限（${currentRound}/${deps.reviewRework.maxRounds}）`
                : `ATTEMPT_LIMIT: ticket 尝试预算不足（${task.attempts}/${task.max_attempts}），无法继续外部 review:v1 返工`
          await c.query(
            `INSERT INTO managed_pr_review_revision
           (task_id, repo_id, pr_number, comment_id, head_sha, reviewer, sanitized_body, revision_round, outcome, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'limit_reached',$9::timestamptz,$9::timestamptz)`,
            [
              task.id,
              task.repo_id,
              candidate.pr_number,
              selected.commentId,
              selected.sha,
              selected.author,
              selected.sanitizedBody,
              currentRound,
              now,
            ],
          )

          if (task.pending_decision_id === null) {
            const decisionKey = `merge-review-limit.${sha256CanonicalJson({
              taskId: task.id,
              prNumber: candidate.pr_number,
              headSha: selected.sha,
              commentId: selected.commentId,
            })}`
            const opened = await openDecisionRequestForTicket(
              {
                task_id: task.id,
                repo_id: task.repo_id,
                stage: 'land',
                attempt: task.attempts,
                decision_key: decisionKey,
                kind: 'recovery',
                question: `PR #${candidate.pr_number}（${selected.sha.slice(0, 8)}）收到受信审核方 ${selected.author} 的 review:v1 verdict=changes，但${limitMessage}。请人工决定是否放行、返工或否决取消。`,
                options: [
                  '批准合并当前 PR（走受控 merge_pr）',
                  '带修改意见退回 execute 返工',
                  '否决并关闭 PR / 取消任务',
                ],
                action_category: 'merge_pr.review_rework_limit',
                impact: {
                  environment: 'production',
                  reversibility: 'partially_reversible',
                  affected_resources: [
                    candidate.remote_url,
                    `branch:${candidate.head_branch}`,
                    `base:${candidate.default_branch}`,
                  ],
                },
                workflow_digest: task.package_digest,
                initial_status: 'WAITING_HUMAN',
                writeback_governance: {
                  tier: 'pr_review_limit',
                  prNumber: candidate.pr_number,
                  prUrl: candidate.pr_url,
                  headSha: selected.sha,
                  reasons: [limitMessage],
                },
              },
              now,
              c,
            )
            if (!opened.ok) throw opened.error
            assertManagedTicketStatusTransition(task.status, 'WAITING_HUMAN', undefined, {
              allowSameNonTerminal: true,
            })
            await c.query(
              `UPDATE managed_ticket_task
             SET status='WAITING_HUMAN',
                 control_generation=$2,
                 pending_decision_id=$3,
                 pending_decision_revision=$4,
                 last_error=$5,
                 lease_token=NULL,
                 lease_until=NULL,
                 handoff=COALESCE(handoff,'{}'::jsonb) || $6::jsonb,
                 updated_at=$7
             WHERE id=$1`,
              [
                task.id,
                nextGeneration,
                opened.value.id,
                opened.value.revision,
                limitMessage,
                JSON.stringify({
                  pr_review_limit_downgrade: {
                    pr_number: candidate.pr_number,
                    pr_url: candidate.pr_url,
                    head_sha: selected.sha,
                    reviewer: selected.author,
                    comment_id: selected.commentId,
                    decision_request_id: opened.value.id,
                    reason: limitMessage,
                  },
                }),
                now,
              ],
            )
            if (workflowNode !== undefined) {
              await c.query(
                `UPDATE managed_workflow_node
               SET status='WAITING_HUMAN', last_error=$2, updated_at=$3
               WHERE id=$1 AND status NOT IN ('ARCHIVED','CANCELLED')`,
                [workflowNode.id, limitMessage, now],
              )
            }
          } else {
            assertManagedTicketStatusTransition(task.status, 'WAITING_HUMAN', undefined, {
              allowSameNonTerminal: true,
            })
            await c.query(
              `UPDATE managed_ticket_task
             SET status='WAITING_HUMAN', last_error=$2, updated_at=$3
             WHERE id=$1`,
              [task.id, limitMessage, now],
            )
            await enqueueManagedTicketWriteback(c, {
              ticketTaskId: task.id,
              event: 'waiting_human',
              now,
              requestId: `${task.pending_decision_id}:pr-rework-limit-${currentRound}`,
              revision: task.pending_decision_revision ?? 1,
              question: `PR #${candidate.pr_number}（${selected.sha.slice(0, 8)}）再次收到 ${selected.author} 的 review:v1 verdict=changes，${limitMessage}。`,
              options: ['批准合并当前 PR（走受控 merge_pr）', '否决并关闭 PR / 取消任务'],
              rationale: limitMessage,
            })
          }
          await ticketEvent(c, task.id, 'ManagedPrReviewReworkLimitReached', {
            prNumber: candidate.pr_number,
            headSha: selected.sha,
            commentId: selected.commentId,
            reviewer: selected.author,
            round: currentRound,
            limit: effectiveLimit,
            reason: limitMessage,
          })
          return {
            taskId: task.id,
            prNumber: candidate.pr_number,
            headSha: selected.sha,
            commentId: selected.commentId,
            reviewer: selected.author,
            outcome: 'limit_reached',
            round: currentRound,
          }
        },
      )

      if (applied.outcome !== 'skipped') {
        outcomes.push(applied)
      }
    }
    return ok(outcomes)
  } catch (error) {
    return err(errorFrom(error, 'CONFLICT', '轮询 managed PR review:v1 返工失败'))
  }
}
