import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { err, type KeelError, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ManagedTicketDecisionRunner, ManagedTicketTask } from '../../contracts/managed.js'
import type { Context, ContextSection, Usage } from '../../contracts/types.js'
import { ZERO_USAGE } from '../../contracts/types.js'
import { asRole } from '../../fact/db.js'
import type {
  DecisionRequest,
  DecisionResolution,
  JstackTicketPackage,
  ManagedTicketStageResult,
  TianwenDecision,
  TianwenProposal,
} from '../../generated/managed.js'
import { MANAGED_SCHEMAS } from '../../generated/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { managedExecutionLeaseSeconds } from '../../shared/managed-limits.js'
import { readTaskObservedFacts } from './budget-evidence.js'
import { validateTianwenDecision } from './decision-protocol.js'
import {
  decisionContinues,
  escalateDecisionRequestInTx,
  getDecisionRequest,
  listDelegationPoliciesInTx,
  resolveTianwenProposalInTx,
  submitTianwenProposalInTx,
} from './decision-store.js'
import { SCOPE_FOLLOWUP_ERROR_PREFIX } from './escalation-policy.js'
import {
  type ProjectDecisionRetrieval,
  retrieveActiveProjectDecisionsInTx,
} from './project-decision-query.js'
import {
  classifyTianwenFailure,
  DEFAULT_TIANWEN_FAILOVER_POLICY,
  decideFailoverAction,
  isTransientTianwenFailure,
  readTianwenFailoverState,
  selectAuthorizedFailoverProfiles,
  type TianwenFailoverPolicy,
  type TianwenFailoverState,
  type TianwenFailureCategory,
} from './tianwen-failover-policy.js'
import { validateTicketPackage } from './ticket-protocol.js'
import {
  applyApprovedScopeExpansionInTx,
  extractCandidateScopePaths,
  spawnControlledScopeFollowupWorkflowInTx,
} from './ticket-scope.js'
import {
  assertManagedTicketStatusTransition,
  listManagedTicketStagesInTx,
  objectRecord,
  ticketEvent,
} from './ticket-store.js'

export interface TicketTianwenFailoverSummary {
  readonly deferred: boolean
  readonly failureCategory?: TianwenFailureCategory
  readonly nextRetryAt?: string | null
  readonly isolatedReason?: string | null
  readonly attemptCount: number
  readonly costUsd: number
  readonly selectedRoute?: string
  readonly switchedFrom?: readonly string[]
}

export interface TicketTianwenResult {
  readonly taskId: string
  readonly requestId: string
  readonly revision: number
  readonly status: 'READY' | 'WAITING_HUMAN' | 'CANCELLED' | 'PAUSED'
  readonly disposition: DecisionResolution['disposition'] | null
  readonly rationale: string | null
  readonly failover?: TicketTianwenFailoverSummary
}

function isKeelError(value: unknown): value is KeelError {
  return (
    typeof value === 'object' &&
    value !== null &&
    'kind' in value &&
    'detail' in value &&
    typeof (value as { kind?: unknown }).kind === 'string' &&
    typeof (value as { detail?: unknown }).detail === 'string'
  )
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function section(id: string, content: string, source: string): ContextSection {
  return {
    id,
    content,
    source_ref: source,
    source_kind: 'fixed',
    priority: 'required',
    tokens: Math.ceil(content.length / 4),
  }
}

async function loadTicketPackage(
  c: PoolClient,
  task: ManagedTicketTask,
): Promise<JstackTicketPackage> {
  const row = await c.query<{ body: unknown }>('SELECT body FROM managed_package WHERE digest=$1', [
    task.package_digest,
  ])
  const parsed = validateTicketPackage(row.rows[0]?.body)
  if (!parsed.ok) throw parsed.error
  if (parsed.value.package.content_digest !== task.package_digest)
    throw makeError('PROTOCOL_ERROR', 'ticket 工作流包摘要与绑定不符')
  return parsed.value.package
}

function lastBlockedResult(
  stages: Awaited<ReturnType<typeof listManagedTicketStagesInTx>>,
): ManagedTicketStageResult | null {
  const record = [...stages].reverse().find((stage) => stage.status === 'MUST_STOP')
  return record?.result === null || record?.result === undefined
    ? null
    : (record.result as ManagedTicketStageResult)
}

function tianwenInstruction(): string {
  return (
    '你是天问，本项目的用户代表。你只能提交候选提案，不能自签授权、不能自报证据等级、' +
    '不能声称用户已批准。只有项目明确决定或项目委托策略能支撑自动接纳；' +
    '当 delegation_policies 中存在覆盖当前请求 kind、action_category、environment、reversibility 与资源范围的 delegated 规则时，' +
    '若建议继续（recommendation="answer"），必须在 basis_refs 中引用该策略的 id 与 version、保持 missing_authority 为空，' +
    '并在无默认选项时填写可验证的 validation_plan 与可逆 rollback_plan；' +
    '没有可验证依据时把缺口写入 missing_authority，交由真实人工答复。' +
    '必须填写 operator_summary：用 1–3 句简明中文人话（不超过 200 字）直接告诉人工操作者' +
    '卡点原因、为何需要人工拍板以及建议选哪项或下一步怎么做；' +
    'operator_summary 禁止堆砌内部表名、状态枚举值或协议字段名（如 workflow_scope_expansion、MUST_STOP、delegation_policies、missing_authority）。' +
    '将完整审计依据、规则引用与事实对照写入 rationale；若 rationale 同时给操作者阅读，首段同样保持简明中文结论，详细依据空一行写在第二段。' +
    '不能操作文件或直接询问用户。只输出一个符合给定 JSON Schema 的 TianwenDecision 对象。'
  )
}

async function buildTianwenContext(
  c: PoolClient,
  task: ManagedTicketTask,
  ticketPackage: JstackTicketPackage,
  request: DecisionRequest,
): Promise<{ readonly context: Context; readonly memory: ProjectDecisionRetrieval }> {
  const stages = await listManagedTicketStagesInTx(c, task.id)
  const policies = await listDelegationPoliciesInTx(c, task.repo_id)
  const observedFacts = await readTaskObservedFacts(c, task.id, task.repo_id)
  const memory = await retrieveActiveProjectDecisionsInTx(c, {
    project_id: task.repo_id,
    query: [
      request.question,
      request.decision_key,
      request.action_category,
      ...request.constraints,
      ...request.missing_information,
    ].join('\n'),
    decision_key: request.decision_key,
    kind: request.kind,
    action_category: request.action_category,
    impact: request.impact,
    budget_entries: 8,
    budget_tokens: 4000,
  })
  if (!memory.ok) throw memory.error
  const snapshot = JSON.stringify({
    ticket: ticketPackage.ticket,
    package_digest: task.package_digest,
    completion_target: ticketPackage.completion_target,
    stage: task.current_stage,
    worktree: task.worktree_path,
    request,
    project_memory: memory.value,
    delegation_policies: policies,
    observed_facts: observedFacts,
    stage_history: stages.map((stage) => ({
      stage: stage.stage,
      attempt: stage.attempt,
      status: stage.status,
      summary:
        stage.result !== null && typeof stage.result === 'object' && 'summary' in stage.result
          ? (stage.result as { summary?: unknown }).summary
          : null,
      error: stage.error,
    })),
    blocked_result: lastBlockedResult(stages),
  })
  const sections = [
    section('role', tianwenInstruction(), 'fixed:managed/tianwen-v1'),
    section('workflow', ticketPackage.instructions.route, 'managed-ticket:route'),
    section('stages', ticketPackage.instructions.stages, 'managed-ticket:stages'),
    ...(ticketPackage.instructions.must_stop === undefined
      ? []
      : [section('must_stop', ticketPackage.instructions.must_stop, 'managed-ticket:must-stop')]),
    {
      ...section('facts', snapshot, `managed-ticket:${task.id}/decision:${request.id}`),
      source_kind: 'artifact' as const,
    },
    section(
      'output',
      `只输出一个符合此 JSON Schema 的 JSON 对象：\n${JSON.stringify(MANAGED_SCHEMAS.tianwen_decision)}`,
      'fixed:managed/tianwen-output-v1',
    ),
  ]
  return {
    context: {
      context_id: randomUUID(),
      recipe_id: 'managed-ticket/tianwen',
      recipe_version: '1',
      sections,
      total_tokens: sections.reduce((total, entry) => total + entry.tokens, 0),
      dropped: [],
    },
    memory: memory.value,
  }
}

function proposalFrom(request: DecisionRequest, decision: TianwenDecision): TianwenProposal {
  return {
    schema_version: '1.0',
    request_id: request.id,
    request_revision: request.revision,
    input_digest: request.input_digest,
    recommendation: decision.recommendation,
    ...(decision.answer_option_id === undefined
      ? {}
      : { answer_option_id: decision.answer_option_id }),
    ...(decision.operator_summary === undefined
      ? {}
      : { operator_summary: decision.operator_summary }),
    rationale: decision.rationale,
    claimed_evidence_grade: 'E0',
    basis_refs: decision.basis_refs,
    observed_fact_refs: decision.observed_fact_refs ?? [],
    assumptions: decision.assumptions,
    alternatives: decision.alternatives,
    unresolved_conflicts: decision.unresolved_conflicts,
    missing_authority: decision.missing_authority,
    ...(decision.validation_plan === undefined
      ? {}
      : { validation_plan: decision.validation_plan }),
    ...(decision.rollback_plan === undefined ? {} : { rollback_plan: decision.rollback_plan }),
    ...(decision.supervision_plan === undefined
      ? {}
      : { supervision_plan: decision.supervision_plan }),
  }
}

async function lockClaimedTianwenTask(
  c: PoolClient,
  taskId: string,
  requestId: string,
  revision: number,
  attemptId: string,
): Promise<Result<true>> {
  const locked = await c.query(
    `SELECT id FROM managed_ticket_task
     WHERE id=$1
       AND status='WAITING_HUMAN'
       AND pending_decision_id=$2
       AND pending_decision_revision=$3
       AND lease_token=$4
       AND lease_until > clock_timestamp()
     FOR UPDATE`,
    [taskId, requestId, revision, attemptId],
  )
  if (locked.rowCount !== 1) {
    return err(makeError('CONFLICT', '天问执行租约已失效或决策已变化'))
  }
  return ok(true)
}

async function clearClaimedTianwenLease(
  c: PoolClient,
  taskId: string,
  attemptId: string,
  now: string,
): Promise<void> {
  await c.query(
    `UPDATE managed_ticket_task
     SET lease_token=NULL,lease_until=NULL,updated_at=$3
     WHERE id=$1 AND status='WAITING_HUMAN' AND lease_token=$2`,
    [taskId, attemptId, now],
  )
}

function withTicketValidationFeedback(context: Context, feedback: string): Context {
  const trimmed = feedback.trim().slice(0, 1200)
  const tokenEstimate = Math.ceil(trimmed.length / 4)
  if (context.total_tokens + tokenEstimate > 60_000) return context
  return {
    ...context,
    total_tokens: context.total_tokens + tokenEstimate,
    sections: [
      ...context.sections.filter((s) => s.id !== 'tianwen_validation_feedback'),
      {
        id: 'tianwen_validation_feedback',
        content: trimmed,
        source_ref: 'control:ticket-tianwen:validation-feedback',
        source_kind: 'fixed',
        priority: 'required',
        tokens: tokenEstimate,
      },
    ],
  }
}

async function finalizeUnavailable(
  c: PoolClient,
  task: ManagedTicketTask,
  request: DecisionRequest,
  reason: string,
  usage: Usage,
  now: string,
  attemptId?: string,
  failoverState?: TianwenFailoverState,
): Promise<Result<TicketTianwenResult>> {
  if (attemptId !== undefined) {
    const claimed = await lockClaimedTianwenTask(
      c,
      task.id,
      request.id,
      request.revision,
      attemptId,
    )
    if (!claimed.ok) return claimed
  }
  const escalated = await escalateDecisionRequestInTx(
    c,
    request.id,
    request.revision,
    `天问提案不可用：${reason}`,
    now,
  )
  if (!escalated.ok) return escalated
  if (failoverState !== undefined) {
    await c.query(
      `UPDATE managed_ticket_task
       SET handoff=COALESCE(handoff,'{}'::jsonb) || jsonb_build_object('tianwen_failover', $2::jsonb),
           updated_at=$3
       WHERE id=$1`,
      [task.id, JSON.stringify(failoverState), now],
    )
  }
  if (attemptId !== undefined) {
    await clearClaimedTianwenLease(c, task.id, attemptId, now)
  }
  await ticketEvent(c, task.id, 'ManagedTicketTianwenUnavailable', {
    requestId: request.id,
    requestRevision: request.revision,
    reason,
    usage,
    ...(failoverState?.isolated_reason === null || failoverState?.isolated_reason === undefined
      ? {}
      : { isolatedReason: failoverState.isolated_reason }),
  })
  return ok({
    taskId: task.id,
    requestId: request.id,
    revision: request.revision,
    status: 'WAITING_HUMAN',
    disposition: escalated.value.disposition,
    rationale: escalated.value.rationale,
  })
}

export interface RunTicketTianwenOptions {
  readonly leaseSeconds?: number
  readonly allowedProfiles?: readonly string[]
  readonly failoverPolicy?: Partial<TianwenFailoverPolicy>
  readonly now?: () => string
}

type ClaimedTianwenInput =
  | { readonly kind: 'immediate'; readonly result: Result<TicketTianwenResult> }
  | {
      readonly kind: 'claimed'
      readonly attemptId: string
      readonly task: ManagedTicketTask
      readonly request: DecisionRequest
      readonly context: Context
    }

async function claimTianwenInput(
  requestId: string,
  revision: number,
  leaseSeconds: number,
  now: string,
): Promise<ClaimedTianwenInput> {
  return asRole('keel_control', async (c) => {
    const request = await getDecisionRequest(requestId, revision, c)
    if (request === null) throw makeError('NOT_FOUND', '找不到 ticket decision request')
    if (request.managed_ticket_task_id === undefined)
      throw makeError('CONFLICT', '该请求不属于 managed ticket task')
    if (request.status !== 'PROCESSING')
      throw makeError('CONFLICT', `decision request 当前是 ${request.status}，不接受天问提案`)
    const taskRow = (
      await c.query<ManagedTicketTask & { readonly lease_active: boolean }>(
        `SELECT *,
           (lease_token IS NOT NULL AND lease_until > clock_timestamp()) AS lease_active
         FROM managed_ticket_task WHERE id=$1 FOR UPDATE`,
        [request.managed_ticket_task_id],
      )
    ).rows[0]
    if (taskRow === undefined) throw makeError('NOT_FOUND', '找不到 managed ticket task')
    const { lease_active: leaseActive, ...task } = taskRow
    if (
      task.status !== 'WAITING_HUMAN' ||
      task.pending_decision_id !== request.id ||
      task.pending_decision_revision !== request.revision
    )
      throw makeError('CONFLICT', 'ticket task 不在等待该决策')
    if (leaseActive) {
      throw makeError('CONFLICT', '天问决策已由其他执行者认领')
    }
    const ticketPackage = await loadTicketPackage(c, task)
    const built = await buildTianwenContext(c, task, ticketPackage, request)
    if (built.context.total_tokens > 60000) {
      throw makeError('CONTEXT_BUDGET_EXCEEDED', 'ticket 天问上下文超预算')
    }
    if (built.memory.escalation_reason !== null) {
      const escalated = await finalizeUnavailable(
        c,
        task,
        request,
        `项目记忆无法完整重建：${built.memory.escalation_reason}`,
        ZERO_USAGE,
        now,
      )
      if (escalated.ok) {
        await ticketEvent(c, task.id, 'ManagedTicketTianwenMemoryEscalated', {
          requestId,
          requestRevision: revision,
          escalationReason: built.memory.escalation_reason,
          referencedDecisionIds: built.memory.decision_ids,
        })
      }
      return { kind: 'immediate', result: escalated }
    }
    if (task.lease_token !== null) {
      await ticketEvent(c, task.id, 'ManagedTicketTianwenLeaseExpired', {
        requestId,
        requestRevision: revision,
        previousAttemptId: task.lease_token,
      })
    }
    const attemptId = randomUUID()
    await c.query(
      `UPDATE managed_ticket_task
       SET lease_token=$2,lease_until=clock_timestamp() + $3 * interval '1 second',updated_at=$4
       WHERE id=$1`,
      [task.id, attemptId, leaseSeconds, now],
    )
    await ticketEvent(c, task.id, 'ManagedTicketTianwenStarted', {
      requestId,
      requestRevision: revision,
      attemptId,
    })
    return { kind: 'claimed', attemptId, task, request, context: built.context }
  })
}

async function renewTianwenLease(
  taskId: string,
  attemptId: string,
  leaseSeconds: number,
): Promise<boolean> {
  return asRole('keel_control', async (c) => {
    const res = await c.query(
      `UPDATE managed_ticket_task
       SET lease_until=clock_timestamp() + $3 * interval '1 second'
       WHERE id=$1 AND status='WAITING_HUMAN' AND lease_token=$2 AND lease_until > clock_timestamp()`,
      [taskId, attemptId, leaseSeconds],
    )
    return res.rowCount === 1
  })
}

export async function runTicketTianwen(
  decide: ManagedTicketDecisionRunner,
  requestId: string,
  revision: number,
  options: RunTicketTianwenOptions = {},
): Promise<Result<TicketTianwenResult>> {
  const nowFn = options.now ?? (() => new Date().toISOString())
  const now = nowFn()
  const failoverPolicy: TianwenFailoverPolicy = {
    ...DEFAULT_TIANWEN_FAILOVER_POLICY,
    ...(options.failoverPolicy ?? {}),
  }
  const leaseSeconds = options.leaseSeconds ?? managedExecutionLeaseSeconds()
  let claimed: ClaimedTianwenInput
  try {
    claimed = await claimTianwenInput(requestId, revision, leaseSeconds, now)
  } catch (error) {
    return err(isKeelError(error) ? error : makeError('CONFLICT', errorMessage(error)))
  }
  if (claimed.kind === 'immediate') return claimed.result

  const { attemptId, task, request, context } = claimed
  const failoverKey = sha256CanonicalJson({ request_id: request.id, revision: request.revision })
  const rawPrevFailover = readTianwenFailoverState(objectRecord(task.handoff)?.tianwen_failover)
  const prevFailover = rawPrevFailover?.idempotency_key === failoverKey ? rawPrevFailover : null
  const authorizedProfiles = selectAuthorizedFailoverProfiles({
    allowedProfiles: options.allowedProfiles ?? [],
    ...(prevFailover === null ? {} : { cooldownByRoute: prevFailover.cooldown_until_by_route }),
    nowIso: now,
  })
  const cooldownRoutes = Object.entries(prevFailover?.cooldown_until_by_route ?? {})
    .filter(([, until]) => Date.parse(until) > Date.parse(now))
    .map(([route]) => route)

  const renewIntervalMs = Math.max(1_000, Math.floor((leaseSeconds * 1_000) / 3))
  const renewTimer = setInterval(() => {
    void renewTianwenLease(task.id, attemptId, leaseSeconds).catch(() => undefined)
  }, renewIntervalMs)
  renewTimer.unref?.()

  let outcome: Awaited<ReturnType<ManagedTicketDecisionRunner>> = {
    ok: false,
    error: makeError('HARNESS_UNAVAILABLE', '未执行天问决策'),
    usage: ZERO_USAGE,
  }
  let checked: ReturnType<typeof validateTianwenDecision> | null = null
  let roundCostUsd = 0
  let roundUsage: Usage = ZERO_USAGE
  let roundTryCount = 0
  let formatRetriesThisTurn = 0
  const switchedFromSet: string[] = []
  const failedRoutesSet: string[] = []
  let finalSelectedRoute: string | undefined

  const invokeOnce = async (
    ctx: Context,
    opts: {
      readonly preferredProfiles: readonly string[]
      readonly validationFeedback?: string
      readonly formatAttempt?: number
    },
  ): Promise<Awaited<ReturnType<ManagedTicketDecisionRunner>>> => {
    const idx = roundTryCount++
    try {
      return await decide({
        attempt_id: idx === 0 ? attemptId : `${attemptId}-r${idx}`,
        task_id: task.id,
        repo_id: task.repo_id,
        workspace_path: task.worktree_path,
        context: ctx,
        failover: {
          ...(opts.preferredProfiles.length > 0
            ? { preferred_profiles: opts.preferredProfiles }
            : {}),
          ...(cooldownRoutes.length > 0 ? { cooldown_routes: cooldownRoutes } : {}),
          ...(opts.validationFeedback === undefined
            ? {}
            : { validation_feedback: opts.validationFeedback }),
          ...(opts.formatAttempt === undefined ? {} : { format_attempt: opts.formatAttempt }),
        },
      })
    } catch (error) {
      return {
        ok: false,
        error: makeError('HARNESS_UNAVAILABLE', errorMessage(error)),
        usage: ZERO_USAGE,
      }
    }
  }

  const recordOutcome = (res: Awaited<ReturnType<ManagedTicketDecisionRunner>>) => {
    const u = res.ok ? res.value.usage : res.usage
    roundUsage = {
      tokens_in: (roundUsage.tokens_in ?? 0) + (u.tokens_in ?? 0),
      tokens_out: (roundUsage.tokens_out ?? 0) + (u.tokens_out ?? 0),
      cost_usd: Number(((roundUsage.cost_usd ?? 0) + (u.cost_usd ?? 0)).toFixed(6)),
      cost_basis:
        roundUsage.cost_basis === 'billed' || u.cost_basis === 'billed' ? 'billed' : 'estimated',
    }
    roundCostUsd = roundUsage.cost_usd ?? 0
    const meta = res.ok ? res.value.route_meta : res.route_meta
    if (meta !== undefined) {
      finalSelectedRoute = meta.selected_route
      for (const s of meta.switched_from) {
        if (!switchedFromSet.includes(s)) switchedFromSet.push(s)
      }
      for (const att of meta.attempts) {
        if (!att.ok && !failedRoutesSet.includes(att.route)) failedRoutesSet.push(att.route)
      }
    }
  }

  try {
    let currentCtx = context
    let profileCursor = 0
    let remainingProfiles = authorizedProfiles

    for (let guard = 0; guard < 16; guard++) {
      outcome = await invokeOnce(currentCtx, {
        preferredProfiles: remainingProfiles,
        ...(formatRetriesThisTurn > 0 ? { formatAttempt: formatRetriesThisTurn } : {}),
      })
      recordOutcome(outcome)

      if (outcome.ok) {
        checked = validateTianwenDecision(outcome.value.output)
        if (checked.ok) break

        const projectedCost = (prevFailover?.total_cost_usd ?? 0) + roundCostUsd
        if (
          formatRetriesThisTurn < failoverPolicy.maxFormatRetriesPerTurn &&
          projectedCost < failoverPolicy.maxCostUsd
        ) {
          formatRetriesThisTurn++
          switchedFromSet.push(finalSelectedRoute ?? 'primary(schema_retry)')
          currentCtx = withTicketValidationFeedback(
            context,
            `上轮决策未通过 Schema 校验：${checked.error.detail}。请仅输出严格符合 schema 的 JSON。`,
          )
          continue
        }
        break
      }

      const category = classifyTianwenFailure(outcome.error)
      const hasRouteMeta = outcome.route_meta !== undefined
      const projectedCost = (prevFailover?.total_cost_usd ?? 0) + roundCostUsd

      if (
        !hasRouteMeta &&
        isTransientTianwenFailure(category) &&
        profileCursor < authorizedProfiles.length &&
        projectedCost < failoverPolicy.maxCostUsd
      ) {
        const nextProfile = authorizedProfiles[profileCursor++]
        if (nextProfile !== undefined) {
          switchedFromSet.push(
            profileCursor === 1 ? 'primary' : (authorizedProfiles[profileCursor - 2] ?? 'primary'),
          )
          failedRoutesSet.push(
            profileCursor === 1 ? 'primary' : (authorizedProfiles[profileCursor - 2] ?? 'primary'),
          )
          remainingProfiles = [nextProfile]
          finalSelectedRoute = `profile:${nextProfile}`
          continue
        }
      }

      if (
        !hasRouteMeta &&
        category === 'format_or_schema_invalid' &&
        formatRetriesThisTurn < failoverPolicy.maxFormatRetriesPerTurn &&
        projectedCost < failoverPolicy.maxCostUsd
      ) {
        formatRetriesThisTurn++
        switchedFromSet.push(finalSelectedRoute ?? 'primary(protocol_retry)')
        currentCtx = withTicketValidationFeedback(
          context,
          `上轮输出格式失败：${outcome.error.detail}。请严格仅输出有效 JSON。`,
        )
        continue
      }
      break
    }
  } finally {
    clearInterval(renewTimer)
  }

  const settleNow = nowFn()
  if (!outcome.ok || checked === null || !checked.ok) {
    const failureError = !outcome.ok
      ? outcome.error
      : makeError(
          'SCHEMA_VIOLATION',
          checked?.ok === false ? checked.error.detail : '未知天问决策校验失败',
        )
    const category = classifyTianwenFailure(failureError)
    const failoverDecision = decideFailoverAction({
      previousState: prevFailover,
      idempotencyKey: failoverKey,
      category,
      detail: failureError.detail,
      roundCostUsd,
      failedRoutes:
        failedRoutesSet.length > 0 ? failedRoutesSet : [finalSelectedRoute ?? 'primary'],
      originalError: task.last_error,
      nowIso: settleNow,
      policy: failoverPolicy,
    })

    if (failoverDecision.decision === 'retry_after_cooldown') {
      return asRole('keel_control', async (c) => {
        const claimedLock = await lockClaimedTianwenTask(
          c,
          task.id,
          request.id,
          request.revision,
          attemptId,
        )
        if (!claimedLock.ok) return claimedLock
        await c.query(
          `UPDATE managed_ticket_task
           SET lease_token=NULL, lease_until=NULL,
               handoff=COALESCE(handoff,'{}'::jsonb) || jsonb_build_object('tianwen_failover', $2::jsonb),
               updated_at=$3
           WHERE id=$1`,
          [task.id, JSON.stringify(failoverDecision.nextState), settleNow],
        )
        await ticketEvent(c, task.id, 'ManagedTicketTianwenFailoverScheduled', {
          requestId: request.id,
          requestRevision: request.revision,
          category,
          detail: failureError.detail.slice(0, 400),
          attemptCount: failoverDecision.nextState.attempt_count,
          nextRetryAt: failoverDecision.nextRetryAt,
          backoffMs: failoverDecision.backoffMs,
          costUsd: failoverDecision.nextState.total_cost_usd,
          switchedFrom: switchedFromSet,
        })
        return ok({
          taskId: task.id,
          requestId: request.id,
          revision: request.revision,
          status: 'WAITING_HUMAN',
          disposition: null,
          rationale: `天问决策模型临时故障（${category}），已安排冷却至 ${failoverDecision.nextRetryAt} 后自动重试`,
          failover: {
            deferred: true,
            failureCategory: category,
            nextRetryAt: failoverDecision.nextRetryAt,
            attemptCount: failoverDecision.nextState.attempt_count,
            costUsd: failoverDecision.nextState.total_cost_usd,
            ...(finalSelectedRoute === undefined ? {} : { selectedRoute: finalSelectedRoute }),
            ...(switchedFromSet.length === 0 ? {} : { switchedFrom: switchedFromSet }),
          },
        })
      })
    }

    return asRole('keel_control', (c) =>
      finalizeUnavailable(
        c,
        task,
        request,
        outcome.ok ? failureError.detail : `${outcome.error.kind}: ${outcome.error.detail}`,
        roundUsage,
        settleNow,
        attemptId,
        failoverDecision.nextState,
      ),
    )
  }

  return asRole('keel_control', async (c) => {
    const claimedLock = await lockClaimedTianwenTask(c, task.id, requestId, revision, attemptId)
    if (!claimedLock.ok) return claimedLock
    const currentRequest = await getDecisionRequest(requestId, revision, c)
    if (currentRequest === null || currentRequest.status !== 'PROCESSING')
      return err(makeError('CONFLICT', 'decision request 已发生变化'))
    const proposal = proposalFrom(currentRequest, checked.value)
    const submitted = await submitTianwenProposalInTx(
      c,
      currentRequest.id,
      currentRequest.revision,
      proposal,
      settleNow,
    )
    if (!submitted.ok)
      return finalizeUnavailable(
        c,
        task,
        currentRequest,
        submitted.error.detail,
        roundUsage,
        settleNow,
        attemptId,
      )
    await c.query('SAVEPOINT keel_ticket_before_resolve')
    const resolved = await resolveTianwenProposalInTx(
      c,
      currentRequest.id,
      currentRequest.revision,
      submitted.value,
      randomUUID(),
      settleNow,
    )
    if (!resolved.ok)
      return finalizeUnavailable(
        c,
        task,
        currentRequest,
        resolved.error.detail,
        roundUsage,
        settleNow,
        attemptId,
      )
    const resolution = resolved.value
    const failoverMeta: TicketTianwenFailoverSummary = {
      deferred: false,
      attemptCount: (prevFailover?.attempt_count ?? 0) + 1,
      costUsd: Number(((prevFailover?.total_cost_usd ?? 0) + roundCostUsd).toFixed(6)),
      ...(finalSelectedRoute === undefined ? {} : { selectedRoute: finalSelectedRoute }),
      ...(switchedFromSet.length === 0 ? {} : { switchedFrom: switchedFromSet }),
    }
    if (resolution.disposition === 'delegated' || resolution.disposition === 'human_confirmed') {
      const answerOption = currentRequest.options.find(
        (option) => option.id === resolution.answer_option_id,
      )
      const mustStop = task.last_error === 'MUST_STOP' || task.last_error === 'UNAUTHORIZED_ACTION'
      const shouldContinue =
        answerOption !== undefined && decisionContinues(answerOption.text, mustStop)
      const nextGeneration = Number(task.control_generation) + 1
      const boundScopeOption = currentRequest.constraints.find((cEntry) =>
        cEntry.startsWith('scope_expansion_option_id:'),
      )
      const wantsRepoFollowup =
        shouldContinue &&
        answerOption !== undefined &&
        currentRequest.constraints.includes('scope_expansion:repo_followup_eligible') &&
        (boundScopeOption === undefined ||
          boundScopeOption.slice('scope_expansion_option_id:'.length) === answerOption.id)
      if (wantsRepoFollowup && answerOption !== undefined) {
        const rawPathEntry = currentRequest.constraints.find((cEntry) =>
          cEntry.startsWith('scope_expansion_paths:'),
        )
        let candidatePaths: readonly string[] = []
        if (rawPathEntry !== undefined) {
          try {
            const parsed = JSON.parse(
              rawPathEntry.slice('scope_expansion_paths:'.length),
            ) as unknown
            if (Array.isArray(parsed)) {
              candidatePaths = parsed.filter((item): item is string => typeof item === 'string')
            }
          } catch {
            candidatePaths = []
          }
        }
        if (candidatePaths.length === 0) {
          candidatePaths = extractCandidateScopePaths(
            currentRequest.impact.affected_resources,
            task.worktree_path,
          )
        }
        const activePolicies = await listDelegationPoliciesInTx(c, task.repo_id)
        const spawned = await spawnControlledScopeFollowupWorkflowInTx(c, {
          task,
          rawPaths: candidatePaths,
          activePolicies,
          now: settleNow,
          rationale: proposal.rationale,
        })
        if (!spawned.ok) {
          await c.query('ROLLBACK TO SAVEPOINT keel_ticket_before_resolve')
          const escalated = await escalateDecisionRequestInTx(
            c,
            currentRequest.id,
            currentRequest.revision,
            spawned.error.detail,
            settleNow,
          )
          await clearClaimedTianwenLease(c, task.id, attemptId, settleNow)
          await ticketEvent(c, task.id, 'ManagedTicketDecisionEscalated', {
            requestId: currentRequest.id,
            requestRevision: currentRequest.revision,
            proposal,
            resolution: escalated.ok ? escalated.value : resolution,
            reason: spawned.error.detail,
            usage: roundUsage,
          })
          return ok({
            taskId: task.id,
            requestId: currentRequest.id,
            revision: currentRequest.revision,
            status: 'WAITING_HUMAN',
            disposition: escalated.ok ? escalated.value.disposition : 'owner_required',
            rationale: spawned.error.detail,
            failover: failoverMeta,
          })
        }
        assertManagedTicketStatusTransition(task.status, 'PAUSED', 'PauseTicket')
        const existingSupervision = objectRecord(objectRecord(task.handoff)?.supervision) ?? {}
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED', pending_decision_id=NULL, pending_decision_revision=NULL,
               control_generation=control_generation+1, lease_token=NULL, lease_until=NULL,
               last_error=$3, updated_at=$2,
               handoff=(COALESCE(handoff,'{}'::jsonb) - 'tianwen_failover') || $4::jsonb
           WHERE id=$1`,
          [
            task.id,
            settleNow,
            `${SCOPE_FOLLOWUP_ERROR_PREFIX}${spawned.value.childWorkflowId}`,
            JSON.stringify({
              supervision: {
                ...existingSupervision,
                scope_followup: {
                  child_workflow_id: spawned.value.childWorkflowId,
                  parent_workflow_id: spawned.value.parentWorkflowId,
                  requested_paths: spawned.value.requestedPaths,
                  repo_default_scope_paths: spawned.value.repoDefaultScopePaths,
                  created_at: settleNow,
                },
              },
              last_decision: {
                request_id: resolution.request_id,
                request_revision: resolution.request_revision,
                resolution_id: resolution.id,
                digest: resolution.context_digest,
                control_generation: nextGeneration,
                child_workflow_id: spawned.value.childWorkflowId,
              },
            }),
          ],
        )
        await ticketEvent(c, task.id, 'ManagedTicketDecisionDelegated', {
          requestId: currentRequest.id,
          requestRevision: currentRequest.revision,
          proposal,
          resolution,
          taskStatus: 'PAUSED',
          childWorkflowId: spawned.value.childWorkflowId,
          scopeExpansionPaths: spawned.value.requestedPaths,
          usage: roundUsage,
          ...(switchedFromSet.length > 0 ? { failover: failoverMeta } : {}),
        })
        return ok({
          taskId: task.id,
          requestId: currentRequest.id,
          revision: currentRequest.revision,
          status: 'PAUSED',
          disposition: resolution.disposition,
          rationale: `已创建受控扩圈子工作流 ${spawned.value.childWorkflowId}（路径：${spawned.value.requestedPaths.join(', ')}）`,
          failover: failoverMeta,
        })
      }

      let expandedScopePaths: readonly string[] | null = null
      if (shouldContinue && answerOption !== undefined) {
        const expanded = await applyApprovedScopeExpansionInTx(
          c,
          task,
          currentRequest,
          answerOption,
          nextGeneration,
        )
        if (!expanded.ok) {
          return expanded
        }
        expandedScopePaths = expanded.value
      }
      const taskStatus = shouldContinue ? 'READY' : 'CANCELLED'
      assertManagedTicketStatusTransition(
        task.status,
        taskStatus,
        shouldContinue ? 'DecisionAccepted' : 'CancelTicket',
      )
      await c.query(
        `UPDATE managed_ticket_task SET status=$2,pending_decision_id=NULL,
           pending_decision_revision=NULL,control_generation=control_generation+1,
           lease_token=NULL,lease_until=NULL,last_error=$4,updated_at=$3,
           handoff=(COALESCE(handoff,'{}'::jsonb) - 'tianwen_failover') || $5::jsonb WHERE id=$1`,
        [
          task.id,
          taskStatus,
          settleNow,
          shouldContinue ? null : 'STOPPED_BY_DECISION',
          JSON.stringify({
            last_decision: {
              request_id: resolution.request_id,
              request_revision: resolution.request_revision,
              resolution_id: resolution.id,
              digest: resolution.context_digest,
              control_generation: nextGeneration,
              ...(expandedScopePaths === null ? {} : { expanded_scope_paths: expandedScopePaths }),
            },
          }),
        ],
      )
      await ticketEvent(c, task.id, 'ManagedTicketDecisionDelegated', {
        requestId: currentRequest.id,
        requestRevision: currentRequest.revision,
        proposal,
        resolution,
        taskStatus,
        ...(expandedScopePaths === null ? {} : { expandedScopePaths }),
        usage: roundUsage,
        ...(switchedFromSet.length > 0 ? { failover: failoverMeta } : {}),
      })
      return ok({
        taskId: task.id,
        requestId: currentRequest.id,
        revision: currentRequest.revision,
        status: taskStatus,
        disposition: resolution.disposition,
        rationale: resolution.rationale,
        failover: failoverMeta,
      })
    }
    await c.query(
      `UPDATE managed_ticket_task
       SET handoff=COALESCE(handoff,'{}'::jsonb) - 'tianwen_failover'
       WHERE id=$1`,
      [task.id],
    )
    await clearClaimedTianwenLease(c, task.id, attemptId, settleNow)
    await ticketEvent(c, task.id, 'ManagedTicketDecisionEscalated', {
      requestId: currentRequest.id,
      requestRevision: currentRequest.revision,
      proposal,
      resolution,
      usage: roundUsage,
    })
    return ok({
      taskId: task.id,
      requestId: currentRequest.id,
      revision: currentRequest.revision,
      status: 'WAITING_HUMAN',
      disposition: resolution.disposition,
      rationale: resolution.rationale,
      failover: failoverMeta,
    })
  })
}

export async function tickPendingTicketTianwen(
  decide: ManagedTicketDecisionRunner,
  taskId?: string,
  options: RunTicketTianwenOptions = {},
): Promise<Result<TicketTianwenResult | null>> {
  const explicitNow = options.now === undefined ? null : options.now()
  const pending = await asRole('keel_control', async (c) => {
    const row = await c.query<{ id: string; revision: number }>(
      `SELECT r.id,r.revision
       FROM managed_decision_request r
       JOIN managed_ticket_task t ON t.id=r.managed_ticket_task_id
       WHERE r.status='PROCESSING' AND t.status='WAITING_HUMAN'
          AND r.action_category <> 'supervisor_recovery'
          AND r.id=t.pending_decision_id AND r.revision=t.pending_decision_revision
          AND (t.lease_token IS NULL OR t.lease_until <= COALESCE($2::timestamptz, clock_timestamp()))
          AND NULLIF(t.handoff->'tianwen_failover'->>'isolated_at', '') IS NULL
          AND (
            NULLIF(t.handoff->'tianwen_failover'->>'next_retry_at', '') IS NULL
            OR (t.handoff->'tianwen_failover'->>'next_retry_at')::timestamptz <= COALESCE($2::timestamptz, clock_timestamp())
          )
          AND ($1::uuid IS NULL OR t.id=$1)
       ORDER BY r.created_at LIMIT 1`,
      [taskId ?? null, explicitNow],
    )
    return row.rows[0] ?? null
  })
  if (pending === null) return ok(null)
  const result = await runTicketTianwen(decide, pending.id, pending.revision, options)
  if (
    !result.ok &&
    result.error.kind === 'CONFLICT' &&
    result.error.detail.includes('已由其他执行者认领')
  ) {
    return ok(null)
  }
  return result
}
