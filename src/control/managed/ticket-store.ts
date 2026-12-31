import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type {
  ManagedTicketStageRecord,
  ManagedTicketStatus,
  ManagedTicketTask,
} from '../../contracts/managed.js'
import type { RequiredCheckFailureSummary } from '../../contracts/required-checks.js'
import { asRole, isDatabaseInfraError } from '../../fact/db.js'
import type { DelegationPolicyVersion } from '../../generated/managed.js'
import { objectRecord, toIsoString } from '../../shared/json-record.js'
import { managedExecutionLeaseSeconds } from '../../shared/managed-limits.js'
import {
  deriveRepoExplicitMaxAttempts,
  deriveRepoOwnerBudgetCaps,
  evaluateOwnerBudgetGate,
  OWNER_BUDGET_EXHAUSTED_PREFIX,
  readReplanBudgetInheritance,
} from './adaptive-rescue-policy.js'
import {
  computeNextAttemptSlice,
  isAnyPolicyRevocationBlocked,
  isBudgetedPolicyRevocationBlocked,
  readRepoAutonomyCapabilitiesInTx,
} from './autonomy-runtime.js'
import {
  readRepoDelegationPoliciesInTx,
  readRootWorkflowBudgetUsageInTx,
  reserveRootDispatchBudgetInTx,
  resolveRootWorkflowIdInTx,
  settleRootDispatchBudgetInTx,
} from './budget-evidence.js'
import { isManualPauseError } from './liveness-policy.js'
import {
  isManagedTicketTerminal,
  type ManagedTicketTrigger,
  resolveTicketTransition,
} from './state-machine.js'
import { lockWorkflowForTaskResumeInTx, syncWorkflowOnTaskResumeInTx } from './workflow-store.js'

export function validateManagedTicketStatusTransition(
  from: ManagedTicketStatus,
  to: ManagedTicketStatus,
  trigger?: ManagedTicketTrigger,
  options: { readonly allowSameNonTerminal?: boolean } = {},
): Result<string | null> {
  if (options.allowSameNonTerminal === true && from === to && !isManagedTicketTerminal(from)) {
    return ok(null)
  }
  const resolution = resolveTicketTransition(from, to, trigger)
  if (!resolution.ok || resolution.ruleId === undefined) {
    return err(makeError('CONFLICT', resolution.reason ?? `非法 ticket 状态转移：${from} -> ${to}`))
  }
  return ok(resolution.ruleId)
}

export function assertManagedTicketStatusTransition(
  from: ManagedTicketStatus,
  to: ManagedTicketStatus,
  trigger?: ManagedTicketTrigger,
  options: { readonly allowSameNonTerminal?: boolean } = {},
): string | null {
  const checked = validateManagedTicketStatusTransition(from, to, trigger, options)
  if (!checked.ok) throw checked.error
  return checked.value
}

export interface ManagedTicketClaim {
  readonly task: ManagedTicketTask
  readonly token: string
  readonly attempt: number
  readonly budgetReservationId?: string | null
}

export async function ticketEvent(
  c: PoolClient,
  taskId: string,
  type: string,
  payload: unknown,
  occurredAt?: string,
): Promise<void> {
  if (occurredAt !== undefined) {
    await c.query(
      'INSERT INTO managed_ticket_event(task_id,type,payload,occurred_at) VALUES($1,$2,$3::jsonb,$4::timestamptz)',
      [taskId, type, JSON.stringify(payload), occurredAt],
    )
    return
  }
  await c.query('INSERT INTO managed_ticket_event(task_id,type,payload) VALUES($1,$2,$3::jsonb)', [
    taskId,
    type,
    JSON.stringify(payload),
  ])
}

export async function getManagedTicketTask(id: string): Promise<ManagedTicketTask | null> {
  const result = await asRole('keel_control', (c) =>
    c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1', [id]),
  )
  return result.rows[0] ?? null
}

export { objectRecord, toIsoString }

export function eventPayload(value: unknown): Record<string, unknown> {
  return objectRecord(value) ?? {}
}

export async function listManagedTicketStages(
  taskId: string,
): Promise<readonly ManagedTicketStageRecord[]> {
  const result = await asRole('keel_control', (c) =>
    c.query<ManagedTicketStageRecord>(
      'SELECT * FROM managed_ticket_stage WHERE task_id=$1 ORDER BY started_at, stage, attempt',
      [taskId],
    ),
  )
  return result.rows
}

export async function listManagedTicketStagesInTx(
  c: PoolClient,
  taskId: string,
): Promise<readonly ManagedTicketStageRecord[]> {
  return (
    await c.query<ManagedTicketStageRecord>(
      'SELECT * FROM managed_ticket_stage WHERE task_id=$1 ORDER BY attempt, stage',
      [taskId],
    )
  ).rows
}

export function expectedInputCommit(
  task: ManagedTicketTask,
  stages: readonly ManagedTicketStageRecord[],
): string {
  const succeeded = stages.filter(
    (record) => record.status === 'SUCCEEDED' || record.status === 'REUSED',
  )
  const last = succeeded[succeeded.length - 1]
  const lastOutput = last?.output_commit ?? task.baseline_commit
  const mergeSync = objectRecord(objectRecord(task.handoff)?.merge_sync)
  const syncedHead =
    typeof mergeSync?.synced_head_sha === 'string' &&
    /^[a-f0-9]{40}$/.test(mergeSync.synced_head_sha)
      ? mergeSync.synced_head_sha
      : null
  const executeAnchor =
    typeof mergeSync?.execute_commit_sha === 'string' &&
    /^[a-f0-9]{40}$/.test(mergeSync.execute_commit_sha)
      ? mergeSync.execute_commit_sha
      : null
  const prevHead =
    typeof mergeSync?.previous_head_sha === 'string' &&
    /^[a-f0-9]{40}$/.test(mergeSync.previous_head_sha)
      ? mergeSync.previous_head_sha
      : null
  if (
    mergeSync?.conflict !== true &&
    syncedHead !== null &&
    (prevHead === lastOutput || executeAnchor === lastOutput)
  ) {
    return syncedHead
  }
  return lastOutput
}

/** 当所有者调高或移除总预算上限后，自动唤醒因 OWNER_BUDGET_EXHAUSTED 暂停的同仓可恢复任务。 */
async function wakeOwnerBudgetExhaustedTasksInTx(
  c: PoolClient,
  now: string,
  options: { readonly taskId?: string } = {},
): Promise<number> {
  const paused = (
    await c.query<ManagedTicketTask>(
      `SELECT *
       FROM managed_ticket_task
       WHERE status = 'PAUSED'
         AND last_error LIKE $1
         AND COALESCE(handoff->'head_drift_rejection'->>'reason', '') <> 'OWNER_BUDGET_EXHAUSTED'
         AND COALESCE(handoff->'ci_rework_blocked'->>'reason', '') <> 'OWNER_BUDGET_EXHAUSTED'
         AND ($2::uuid IS NULL OR id = $2)
       ORDER BY updated_at ASC
       LIMIT 32`,
      [`${OWNER_BUDGET_EXHAUSTED_PREFIX}%`, options.taskId ?? null],
    )
  ).rows
  if (paused.length === 0) return 0

  const policiesByRepo = new Map<string, readonly DelegationPolicyVersion[]>()
  let woken = 0
  for (const row of paused) {
    let policies = policiesByRepo.get(row.repo_id)
    if (policies === undefined) {
      policies = await readRepoDelegationPoliciesInTx(c, row.repo_id)
      policiesByRepo.set(row.repo_id, policies)
    }
    const usage = await readRootWorkflowBudgetUsageInTx(c, { taskId: row.id, now })
    const inheritance = readReplanBudgetInheritance(row.handoff)
    const rescueHistRaw = objectRecord(row.handoff)?.supervision
    const rescueHist = objectRecord(rescueHistRaw)?.rescue_history
    const rescueHistoryCount = Array.isArray(rescueHist) ? rescueHist.length : 0
    const effectiveUsage = {
      ...usage,
      knownAttempts: Math.max(
        usage.knownAttempts,
        (inheritance?.inherited_rescues ?? 0) + rescueHistoryCount,
      ),
      knownCostUsd: Math.max(
        usage.knownCostUsd,
        Number(((usage.costUsd ?? 0) + (inheritance?.inherited_cost_usd ?? 0)).toFixed(6)),
      ),
      knownTokens: Math.max(
        usage.knownTokens,
        (usage.tokens ?? 0) + (inheritance?.inherited_tokens ?? 0),
      ),
    }
    const caps = deriveRepoOwnerBudgetCaps(policies, now, {
      hardDeadlineAt: usage.ownerHardDeadlineAt,
    })
    if (isAnyPolicyRevocationBlocked(caps)) {
      continue
    }
    if (evaluateOwnerBudgetGate(caps, effectiveUsage, now).exhausted) continue
    const wfLock = await lockWorkflowForTaskResumeInTx(c, row.id)
    if (!wfLock.ok) continue
    const parentWf = (
      await c.query<{ status: string; last_error: string | null }>(
        `SELECT w.status, w.last_error
         FROM managed_workflow_node n
         JOIN managed_workflow w
           ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
         WHERE n.ticket_task_id = $1
         LIMIT 1`,
        [row.id],
      )
    ).rows[0]
    if (
      parentWf !== undefined &&
      (['DONE', 'FAILED', 'CANCELLED'].includes(parentWf.status) ||
        (parentWf.status === 'PAUSED' && isManualPauseError(parentWf.last_error)))
    ) {
      continue
    }
    const locked = (
      await c.query<ManagedTicketTask>(
        'SELECT * FROM managed_ticket_task WHERE id=$1 AND status=$2 FOR UPDATE SKIP LOCKED',
        [row.id, 'PAUSED'],
      )
    ).rows[0]
    if (
      locked === undefined ||
      !(locked.last_error ?? '').startsWith(OWNER_BUDGET_EXHAUSTED_PREFIX)
    ) {
      continue
    }
    const autonomyCaps = await readRepoAutonomyCapabilitiesInTx(c, locked.repo_id)
    let nextMaxAttempts: number | null = null
    if (locked.attempts >= locked.max_attempts) {
      const remainingExplicit =
        caps.explicitMaxAttempts === undefined || caps.explicitMaxAttempts === null
          ? null
          : Math.max(0, caps.explicitMaxAttempts - effectiveUsage.knownAttempts)
      nextMaxAttempts = computeNextAttemptSlice({
        attempts: locked.attempts,
        maxAttempts: locked.max_attempts,
        remainingExplicitAttempts: remainingExplicit,
        allowAutoExtend: autonomyCaps.autoExtendAttempts,
      })
      if (nextMaxAttempts === null) continue
    }
    assertManagedTicketStatusTransition(locked.status, 'READY', 'ResumeTicket')
    const nextGen = Number(locked.control_generation) + 1
    await c.query(
      `UPDATE managed_ticket_task
       SET status='READY', control_generation=$2, lease_token=NULL, lease_until=NULL,
           max_attempts=COALESCE($4, max_attempts),
           last_error=NULL, updated_at=$3
       WHERE id=$1`,
      [locked.id, nextGen, now, nextMaxAttempts],
    )
    await syncWorkflowOnTaskResumeInTx(c, locked.id, now)
    await ticketEvent(c, locked.id, 'ManagedTicketResumed', {
      reason: 'owner_budget_available',
      controlGeneration: nextGen,
      ...(nextMaxAttempts === null ? {} : { sliceExtendedTo: nextMaxAttempts }),
    })
    woken++
  }
  return woken
}

/** `leaseSeconds` 必须覆盖认领方单次阶段运行的墙钟上限与清理等待。 */
export async function claimManagedTicketTask(
  now: string,
  taskId?: string,
  leaseSeconds: number = managedExecutionLeaseSeconds(),
  options: {
    readonly respectInfraBackoff?: boolean
    /** 因同类故障局部熔断而暂缓新派发的仓库 UUID 列表（定向 `taskId` 认领不受此过滤影响）。 */
    readonly excludeRepoIds?: readonly string[]
  } = {},
): Promise<ManagedTicketClaim | null> {
  return asRole('keel_control', async (c) => {
    await wakeOwnerBudgetExhaustedTasksInTx(c, now, ...(taskId === undefined ? [] : [{ taskId }]))
    const respectInfraBackoff = Boolean(options.respectInfraBackoff)
    const excludedRepos =
      taskId !== undefined || options.excludeRepoIds === undefined
        ? []
        : options.excludeRepoIds.filter((id) =>
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id),
          )

    const deferredIds: string[] = []
    for (let skipped = 0; skipped < 64; skipped++) {
      const candidates = await c.query<ManagedTicketTask>(
        `WITH running_scopes AS (
           SELECT run_t.repo_id, run_t.id AS task_id, rp.path
           FROM managed_ticket_task run_t
           JOIN managed_workflow_node run_n ON run_n.ticket_task_id = run_t.id
           CROSS JOIN LATERAL jsonb_array_elements_text(run_n.scope_paths) AS rp(path)
           WHERE run_t.status = 'RUNNING'
             AND run_t.lease_until > clock_timestamp()
             AND rp.path <> '*'
         )
         SELECT t.* FROM managed_ticket_task t
         JOIN (
           SELECT
             cand.id,
             ROW_NUMBER() OVER (
               PARTITION BY cand.repo_id
               ORDER BY
                 CASE cand.current_stage
                   WHEN 'land' THEN 0
                   WHEN 'review' THEN 1
                   WHEN 'verify' THEN 2
                   ELSE 3
                 END,
                 COALESCE(
                   CASE
                     WHEN (cand.handoff->'supervision'->>'scheduling_priority') ~ '^-?[0-9]+$'
                     THEN (cand.handoff->'supervision'->>'scheduling_priority')::int
                     ELSE 0
                   END,
                   0
                 ) DESC,
                 CASE
                   WHEN cand.current_stage = 'execute' AND EXISTS (
                     SELECT 1
                     FROM managed_workflow_node cand_n
                     CROSS JOIN LATERAL jsonb_array_elements_text(cand_n.scope_paths) AS cp(path)
                     JOIN running_scopes rs
                       ON rs.repo_id = cand.repo_id
                      AND rs.task_id <> cand.id
                     WHERE cand_n.ticket_task_id = cand.id
                       AND cp.path <> '*'
                       AND (
                         cp.path = rs.path
                         OR starts_with(cp.path, rs.path || '/')
                         OR starts_with(rs.path, cp.path || '/')
                       )
                   ) THEN 1
                   ELSE 0
                 END ASC,
                 cand.updated_at,
                 cand.id
             ) AS repo_rank
           FROM managed_ticket_task cand
           WHERE ($1::uuid IS NULL OR cand.id=$1)
             AND NOT (cand.id = ANY($2::uuid[]))
             AND ($5::uuid[] = '{}'::uuid[] OR NOT (cand.repo_id = ANY($5::uuid[])))
             AND (
               (
                 cand.status='READY'
                 AND NOT COALESCE(
                   cand.handoff ? 'repeated_failure'
                   AND (cand.handoff->'repeated_failure'->>'detected_at_generation') ~ '^[0-9]+$'
                   AND (cand.handoff->'repeated_failure'->>'detected_at_generation')::int = cand.control_generation,
                   false
                 )
                 AND (
                   ($1::uuid IS NOT NULL AND NOT $4::boolean)
                   OR cand.handoff->'infra_backoff'->>'retry_after' IS NULL
                   OR (cand.handoff->'infra_backoff'->>'retry_after')::timestamptz <= $3::timestamptz
                 )
               )
               OR (cand.status='RUNNING' AND cand.lease_until <= clock_timestamp())
             )
         ) fair ON fair.id=t.id
         WHERE NOT (t.id = ANY($2::uuid[]))
         AND ($5::uuid[] = '{}'::uuid[] OR NOT (t.repo_id = ANY($5::uuid[])))
         AND (
           (
             t.status='READY'
             AND NOT COALESCE(
               t.handoff ? 'repeated_failure'
               AND (t.handoff->'repeated_failure'->>'detected_at_generation') ~ '^[0-9]+$'
               AND (t.handoff->'repeated_failure'->>'detected_at_generation')::int = t.control_generation,
               false
             )
             AND (
               ($1::uuid IS NOT NULL AND NOT $4::boolean)
               OR t.handoff->'infra_backoff'->>'retry_after' IS NULL
               OR (t.handoff->'infra_backoff'->>'retry_after')::timestamptz <= $3::timestamptz
             )
           )
           OR (t.status='RUNNING' AND t.lease_until <= clock_timestamp())
         )
         ORDER BY
           fair.repo_rank ASC,
           COALESCE(
             CASE
               WHEN (t.handoff->'supervision'->>'scheduling_priority') ~ '^-?[0-9]+$'
               THEN (t.handoff->'supervision'->>'scheduling_priority')::int
               ELSE 0
             END,
             0
           ) DESC,
           t.updated_at,t.id
         FOR UPDATE OF t SKIP LOCKED LIMIT 1`,
        [taskId ?? null, deferredIds, now, respectInfraBackoff, excludedRepos],
      )
      const task = candidates.rows[0]
      if (task === undefined) return null
      if (task.status === 'RUNNING') {
        await c.query(
          `UPDATE managed_ticket_stage SET status='FAILED',ended_at=$2,error='owner lease expired'
           WHERE task_id=$1 AND status='RUNNING'`,
          [task.id, now],
        )
        const activeWriter = objectRecord(objectRecord(task.handoff)?.active_writer)
        await ticketEvent(c, task.id, 'ManagedTicketLeaseExpired', {
          token: task.lease_token,
          ...(activeWriter === null ? {} : { activeWriter }),
        })
        if (task.lease_token !== null) {
          await settleRootDispatchBudgetInTx(c, {
            taskId: task.id,
            leaseToken: task.lease_token,
            outcome: 'lease_expired',
            settledAt: now,
          })
        }
      }

      const autonomyCaps = await readRepoAutonomyCapabilitiesInTx(c, task.repo_id)

      // 派发新阶段尝试前先串行校验原始根工作流累计用量、撤销/截止期与所有者总预算（未配置则不封顶）
      const rootWfId = await resolveRootWorkflowIdInTx(c, { taskId: task.id })
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `owner_budget:${rootWfId ?? task.id}`,
      ])
      const policies = await readRepoDelegationPoliciesInTx(c, task.repo_id)
      const rootUsage = await readRootWorkflowBudgetUsageInTx(c, { taskId: task.id, now })
      const budgetCaps = deriveRepoOwnerBudgetCaps(policies, now, {
        hardDeadlineAt: rootUsage.ownerHardDeadlineAt,
      })

      if (isBudgetedPolicyRevocationBlocked(budgetCaps)) {
        assertManagedTicketStatusTransition(task.status, 'PAUSED', 'PauseTicket')
        const pauseError = `${OWNER_BUDGET_EXHAUSTED_PREFIX} 委托策略已被所有者撤销且无有效替代版本，停止自动派发`
        const nextGen = Number(task.control_generation) + 1
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED', control_generation=$2, lease_token=NULL, lease_until=NULL,
               last_error=$3, updated_at=$4
           WHERE id=$1`,
          [task.id, nextGen, pauseError, now],
        )
        await ticketEvent(c, task.id, 'ManagedTicketPaused', {
          reason: pauseError,
          code: 'OWNER_BUDGET_EXHAUSTED',
          dimension: 'policy_revoked',
          rootWorkflowId: rootUsage.rootWorkflowId,
          controlGeneration: nextGen,
        })
        if (taskId !== undefined) return null
        continue
      }

      const gate = evaluateOwnerBudgetGate(budgetCaps, rootUsage, now)
      if (gate.exhausted) {
        assertManagedTicketStatusTransition(task.status, 'PAUSED', 'PauseTicket')
        const pauseError = `${OWNER_BUDGET_EXHAUSTED_PREFIX} ${gate.detail}`
        const nextGen = Number(task.control_generation) + 1
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED', control_generation=$2, lease_token=NULL, lease_until=NULL,
               last_error=$3, updated_at=$4
           WHERE id=$1`,
          [task.id, nextGen, pauseError, now],
        )
        await ticketEvent(c, task.id, 'ManagedTicketPaused', {
          reason: pauseError,
          code: 'OWNER_BUDGET_EXHAUSTED',
          dimension: gate.dimension,
          rootWorkflowId: rootUsage.rootWorkflowId,
          knownCostUsd: rootUsage.knownCostUsd,
          knownTokens: rootUsage.knownTokens,
          knownAttempts: rootUsage.knownAttempts,
          maxCostUsd: budgetCaps.maxCostUsd,
          maxTokens: budgetCaps.maxTokens,
          explicitMaxAttempts: budgetCaps.explicitMaxAttempts ?? null,
          hardDeadlineAt: budgetCaps.hardDeadlineAt ?? null,
          controlGeneration: nextGen,
        })
        if (taskId !== undefined) return null
        continue
      }

      if (task.attempts >= task.max_attempts) {
        const explicitMaxAttempts = deriveRepoExplicitMaxAttempts(policies, now)
        const remainingExplicitAttempts =
          explicitMaxAttempts === null ? null : explicitMaxAttempts - rootUsage.knownAttempts
        if (
          autonomyCaps.autoExtendAttempts &&
          (remainingExplicitAttempts === null || remainingExplicitAttempts > 0)
        ) {
          assertManagedTicketStatusTransition(task.status, 'PAUSED', 'PauseTicket')
          const pauseError = `ATTEMPT_LIMIT_REACHED: 阶段尝试次数已达当前切片上限（${task.attempts}/${task.max_attempts}），转交天问切换策略`
          const nextGen = Number(task.control_generation) + 1
          await c.query(
            `UPDATE managed_ticket_task
             SET status='PAUSED', control_generation=$2, lease_token=NULL, lease_until=NULL,
                 last_error=$3, updated_at=$4
             WHERE id=$1`,
            [task.id, nextGen, pauseError, now],
          )
          await ticketEvent(c, task.id, 'ManagedTicketPaused', {
            code: 'ATTEMPT_LIMIT_REACHED',
            reason: pauseError,
            attempts: task.attempts,
            maxAttempts: task.max_attempts,
            knownRootAttempts: rootUsage.knownAttempts,
            explicitMaxAttempts,
            controlGeneration: nextGen,
          })
          if (taskId !== undefined) return null
          continue
        }
        assertManagedTicketStatusTransition(task.status, 'FAILED', 'FailTicket')
        await c.query(
          `UPDATE managed_ticket_task SET status='FAILED',last_error='managed ticket attempt budget exhausted',
             lease_token=NULL,lease_until=NULL,updated_at=$2 WHERE id=$1`,
          [task.id, now],
        )
        await c.query(
          `UPDATE managed_check_target
           SET status='FAILED', failure_kind='BLOCKED',
               last_error='TASK_TERMINAL_PRUNED: managed ticket attempt budget exhausted',
               lease_token=NULL, lease_until=NULL, next_attempt_at=NULL, updated_at=$2
           WHERE task_id=$1 AND status IN ('PENDING','CHECKING')`,
          [task.id, now],
        )
        await ticketEvent(c, task.id, 'ManagedTicketBudgetExhausted', {})
        if (taskId !== undefined) return null
        continue
      }

      const token = randomUUID()
      const reservation = await reserveRootDispatchBudgetInTx(c, {
        taskId: task.id,
        repoId: task.repo_id,
        consumer: 'ticket_stage',
        leaseToken: token,
        leaseSeconds,
        now,
      })
      if (reservation.kind === 'deferred_in_flight') {
        if (taskId !== undefined) return null
        deferredIds.push(task.id)
        continue
      }
      if (reservation.kind === 'exhausted' || reservation.kind === 'policy_revoked') {
        assertManagedTicketStatusTransition(task.status, 'PAUSED', 'PauseTicket')
        const pauseError =
          reservation.kind === 'policy_revoked'
            ? `${OWNER_BUDGET_EXHAUSTED_PREFIX} ${reservation.reason}`
            : `${OWNER_BUDGET_EXHAUSTED_PREFIX} ${reservation.gate.detail}`
        const nextGen = Number(task.control_generation) + 1
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED', control_generation=$2, lease_token=NULL, lease_until=NULL,
               last_error=$3, updated_at=$4
           WHERE id=$1`,
          [task.id, nextGen, pauseError, now],
        )
        await ticketEvent(c, task.id, 'ManagedTicketPaused', {
          reason: pauseError,
          code: 'OWNER_BUDGET_EXHAUSTED',
          dimension:
            reservation.kind === 'policy_revoked' ? 'policy_revoked' : reservation.gate.dimension,
          rootWorkflowId: reservation.usage.rootWorkflowId,
          controlGeneration: nextGen,
        })
        if (taskId !== undefined) return null
        continue
      }

      const attempt = task.attempts + 1
      assertManagedTicketStatusTransition(task.status, 'RUNNING', 'ClaimStage', {
        allowSameNonTerminal: task.status === 'RUNNING',
      })
      const claimed = await c.query<{ lease_until: string }>(
        `UPDATE managed_ticket_task SET status='RUNNING',lease_token=$2,
           lease_until=clock_timestamp() + $4 * interval '1 second',
           attempts=attempts+1,last_error=NULL,updated_at=$3 WHERE id=$1 RETURNING lease_until`,
        [task.id, token, now, leaseSeconds],
      )
      await ticketEvent(c, task.id, 'ManagedTicketAttemptStarted', {
        attempt,
        token,
        stage: task.current_stage,
        ...(reservation.reservationId === null
          ? {}
          : { budgetReservationId: reservation.reservationId }),
      })
      return {
        task: {
          ...task,
          status: 'RUNNING',
          lease_token: token,
          lease_until: claimed.rows[0]?.lease_until ?? null,
          attempts: attempt,
        },
        token,
        attempt,
        budgetReservationId: reservation.reservationId,
      }
    }
    return null
  })
}

const CONTROL_PROBE_INTERVAL_MS = 500
const CONTROL_RETRY_LIMIT_MS = 1500

/** 只对已认领的只读门禁容忍一次可识别的连接暂障；任何写入仍受 withManagedTicketClaim 保护。 */
export function watchManagedTicketOwnership(
  claim: ManagedTicketClaim,
  abort: AbortController,
  readOnlyGate: boolean,
  probe: () => Promise<number | null> = async () => {
    const res = await asRole('keel_control', (c) =>
      c.query<{ remaining_ms: string }>(
        `SELECT extract(epoch FROM (lease_until - clock_timestamp())) * 1000 AS remaining_ms
         FROM managed_ticket_task WHERE id=$1 AND status='RUNNING' AND lease_token=$2
           AND control_generation=$3 AND lease_until > clock_timestamp()`,
        [claim.task.id, claim.token, claim.task.control_generation],
      ),
    )
    return res.rows[0] === undefined ? null : Number(res.rows[0].remaining_ms)
  },
): () => void {
  let waiting = false
  let closed = false
  let retryUntil: number | null = null
  let knownLeaseUntil = performance.now() + (Date.parse(claim.task.lease_until ?? '') - Date.now())
  const uncertain = () =>
    abort.abort(makeError('CONFLICT', '控制面暂时无法核对任务归属，已安全撤回；不是命令超时'))
  const timer = setInterval(() => {
    if (closed || abort.signal.aborted) return
    const started = performance.now()
    if (
      (retryUntil !== null && started >= retryUntil) ||
      (waiting && Number.isFinite(knownLeaseUntil) && started >= knownLeaseUntil)
    ) {
      uncertain()
      return
    }
    if (waiting) return
    waiting = true
    void Promise.resolve()
      .then(probe)
      .then((remaining) => {
        if (closed || abort.signal.aborted) return
        if (remaining === null || !Number.isFinite(remaining) || remaining <= 0) {
          abort.abort(makeError('RUN_CANCELLED', '任务认领已失效或被撤回'))
          return
        }
        knownLeaseUntil = started + remaining
        retryUntil = null
      })
      .catch((error: unknown) => {
        if (closed || abort.signal.aborted) return
        const now = performance.now()
        if (
          readOnlyGate &&
          retryUntil === null &&
          isDatabaseInfraError(error) &&
          knownLeaseUntil > now + CONTROL_PROBE_INTERVAL_MS
        ) {
          retryUntil = Math.min(knownLeaseUntil, now + CONTROL_RETRY_LIMIT_MS)
          return
        }
        uncertain()
      })
      .finally(() => {
        waiting = false
      })
  }, CONTROL_PROBE_INTERVAL_MS)
  timer.unref()
  return () => {
    closed = true
    clearInterval(timer)
  }
}

export async function withManagedTicketClaim<T>(
  claim: ManagedTicketClaim,
  fn: (c: PoolClient) => Promise<T>,
): Promise<Result<T>> {
  return asRole('keel_control', async (c) => {
    const locked = await c.query(
      `SELECT id FROM managed_ticket_task
       WHERE id=$1 AND status='RUNNING' AND lease_token=$2
         AND control_generation=$3 AND lease_until > clock_timestamp()
       FOR UPDATE`,
      [claim.task.id, claim.token, claim.task.control_generation],
    )
    if (locked.rowCount !== 1)
      return err(
        makeError(
          'CONFLICT',
          'managed ticket lease 或 control_generation 已过期或被其他 worker 替代',
        ),
      )
    const value = await fn(c)
    if (claim.budgetReservationId !== undefined && claim.budgetReservationId !== null) {
      const current = (
        await c.query<{ status: string; lease_token: string | null }>(
          'SELECT status, lease_token FROM managed_ticket_task WHERE id=$1',
          [claim.task.id],
        )
      ).rows[0]
      if (
        current === undefined ||
        current.status !== 'RUNNING' ||
        current.lease_token !== claim.token
      ) {
        await settleRootDispatchBudgetInTx(c, {
          reservationId: claim.budgetReservationId,
          taskId: claim.task.id,
          outcome: current?.status ?? 'settled',
        })
      }
    }
    return ok(value)
  })
}

/**
 * 仅在当前 worker 仍持有 RUNNING 认领、control_generation 一致且租约未过期时顺延 `lease_until`，
 * 不复活已过期或已被暂停/控制代次接管的认领。
 */
export async function renewManagedTicketLease(
  taskId: string,
  token: string,
  leaseSeconds: number,
  controlGeneration?: number,
): Promise<boolean> {
  return asRole('keel_control', async (c) => {
    const renewed = await c.query(
      `UPDATE managed_ticket_task
       SET lease_until=clock_timestamp() + $3 * interval '1 second'
       WHERE id=$1 AND status='RUNNING' AND lease_token=$2
         AND ($4::bigint IS NULL OR control_generation=$4)
         AND lease_until > clock_timestamp()`,
      [taskId, token, leaseSeconds, controlGeneration ?? null],
    )
    return renewed.rowCount === 1
  })
}

export async function readLiveConflictBaselineAnchor(
  handoff: unknown,
  workflowNode: {
    readonly workflow_id: string
    readonly workflow_baseline_commit?: string
  } | null,
  taskId?: string,
): Promise<{
  readonly workflowBaselineCommit?: string
  readonly syncedBaseCommit?: string
}> {
  const extractSyncedBase = (h: unknown): string | undefined => {
    const handoffObj = objectRecord(h)
    const mergeSyncObj = objectRecord(handoffObj?.merge_sync)
    const mergeSyncConflictObj = objectRecord(handoffObj?.merge_sync_conflict)
    return typeof mergeSyncConflictObj?.base_sha === 'string' &&
      /^[a-f0-9]{40}$/.test(mergeSyncConflictObj.base_sha)
      ? mergeSyncConflictObj.base_sha
      : typeof mergeSyncObj?.base_sha === 'string' && /^[a-f0-9]{40}$/.test(mergeSyncObj.base_sha)
        ? mergeSyncObj.base_sha
        : undefined
  }
  let syncedBaseCommit = extractSyncedBase(handoff)
  if (workflowNode === null && taskId === undefined) {
    return syncedBaseCommit === undefined ? {} : { syncedBaseCommit }
  }
  const dbAnchor = await asRole('keel_control', async (c) => {
    const wfBaseline =
      workflowNode === null
        ? undefined
        : (
            await c.query<{ baseline_commit: string }>(
              'SELECT baseline_commit FROM managed_workflow WHERE id=$1',
              [workflowNode.workflow_id],
            )
          ).rows[0]?.baseline_commit
    const liveTaskHandoff =
      taskId === undefined
        ? undefined
        : (
            await c.query<{ handoff: unknown }>(
              'SELECT handoff FROM managed_ticket_task WHERE id=$1',
              [taskId],
            )
          ).rows[0]?.handoff
    return { wfBaseline, liveTaskHandoff }
  })
  syncedBaseCommit = extractSyncedBase(dbAnchor.liveTaskHandoff) ?? syncedBaseCommit
  const workflowBaselineCommit = dbAnchor.wfBaseline ?? workflowNode?.workflow_baseline_commit
  return {
    ...(workflowBaselineCommit === undefined ? {} : { workflowBaselineCommit }),
    ...(syncedBaseCommit === undefined ? {} : { syncedBaseCommit }),
  }
}

export interface IntegrationConflictInputEntry {
  readonly node_key: string
  readonly commit_sha: string
  readonly ref: string
  readonly changed_files: readonly string[]
  readonly diff_stat: string
}

export interface IntegrationConflictHandoff {
  readonly failure_code: 'INTEGRATION_MERGE_CONFLICT'
  readonly base_commit: string
  readonly workflow_baseline_commit: string
  readonly conflict_files: readonly string[]
  readonly conflict_fingerprint: string
  readonly inputs: readonly IntegrationConflictInputEntry[]
}

export function integrationConflictForTask(handoff: unknown): IntegrationConflictHandoff | null {
  const entry = objectRecord(objectRecord(handoff)?.integration_conflict)
  if (
    entry === null ||
    entry.failure_code !== 'INTEGRATION_MERGE_CONFLICT' ||
    typeof entry.base_commit !== 'string' ||
    !/^[a-f0-9]{40}$/.test(entry.base_commit) ||
    !Array.isArray(entry.conflict_files) ||
    !Array.isArray(entry.inputs)
  ) {
    return null
  }
  const inputs: IntegrationConflictInputEntry[] = []
  for (const raw of entry.inputs) {
    const rec = objectRecord(raw)
    if (
      rec === null ||
      typeof rec.node_key !== 'string' ||
      typeof rec.commit_sha !== 'string' ||
      !/^[a-f0-9]{40}$/.test(rec.commit_sha) ||
      typeof rec.ref !== 'string'
    ) {
      return null
    }
    inputs.push({
      node_key: rec.node_key,
      commit_sha: rec.commit_sha,
      ref: rec.ref,
      changed_files: Array.isArray(rec.changed_files)
        ? rec.changed_files.filter((x): x is string => typeof x === 'string')
        : [],
      diff_stat: typeof rec.diff_stat === 'string' ? rec.diff_stat : '',
    })
  }
  if (inputs.length === 0) return null
  return {
    failure_code: 'INTEGRATION_MERGE_CONFLICT',
    base_commit: entry.base_commit,
    workflow_baseline_commit:
      typeof entry.workflow_baseline_commit === 'string' &&
      /^[a-f0-9]{40}$/.test(entry.workflow_baseline_commit)
        ? entry.workflow_baseline_commit
        : entry.base_commit,
    conflict_files: entry.conflict_files.filter((x): x is string => typeof x === 'string'),
    conflict_fingerprint:
      typeof entry.conflict_fingerprint === 'string' ? entry.conflict_fingerprint : '',
    inputs,
  }
}

export interface CiReworkHandoff {
  readonly target_id: string
  readonly pr_number: number
  readonly pr_url: string
  readonly head_sha: string
  readonly round: number
  readonly limit: number
  readonly failed_checks: readonly RequiredCheckFailureSummary[]
}

export function ciReworkForInput(handoff: unknown, inputCommit: string): CiReworkHandoff | null {
  const entry = objectRecord(objectRecord(handoff)?.ci_rework)
  if (
    entry === null ||
    typeof entry.target_id !== 'string' ||
    typeof entry.pr_number !== 'number' ||
    typeof entry.pr_url !== 'string' ||
    entry.head_sha !== inputCommit ||
    typeof entry.round !== 'number' ||
    typeof entry.limit !== 'number' ||
    !Array.isArray(entry.failed_checks)
  ) {
    return null
  }
  return entry as unknown as CiReworkHandoff
}

export function buildConflictResolutionProvenance(
  handoff: unknown,
  workflowBaselineCommit?: string,
): Record<string, unknown> {
  const stageConflict = integrationConflictForTask(handoff)
  if (stageConflict === null) return {}
  const syncObj = objectRecord(objectRecord(handoff)?.merge_sync)
  const syncedBaseSha = typeof syncObj?.base_sha === 'string' ? syncObj.base_sha : null
  return {
    conflict_resolution_provenance: {
      conflict_fingerprint: stageConflict.conflict_fingerprint,
      workflow_baseline_commit: workflowBaselineCommit ?? stageConflict.workflow_baseline_commit,
      ...(syncedBaseSha === null ? {} : { synced_base_commit: syncedBaseSha }),
      inputs: stageConflict.inputs.map((entry) => ({
        node_key: entry.node_key,
        commit_sha: entry.commit_sha,
      })),
    },
  }
}
