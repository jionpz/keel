/**
 * 副作用执行器 —— 把 transition() 返回的**描述**变成真实动作。
 *
 * transition() 刻意只返回 SideEffect[] 的描述（ADR-0003 硬约束），
 * 这让它可重放；代价是必须有人来执行这些描述。就是这里。
 *
 * 两条纪律：
 *
 * 1. **每个副作用都必须幂等**。事件投递是 at-least-once，
 *    一次重放就会重复开 PR（docs/04-state-machine.md §5）。
 *
 * 2. **未落地的副作用记录为意图，不静默跳过**。
 *    静默跳过会让事件流声称「做过了」而实际没有 ——
 *    那比不做更糟，因为它污染了唯一的事实来源。
 */

import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { PullRequestGateway } from '../../contracts/git-provider.js'
import type { PolicyEngine } from '../../contracts/policy-engine.js'
import { commitArtifactOn } from '../../fact/artifact-store.js'
import { branchFor, type GitWorkspace, type PreparedProject } from '../../fact/git-workspace.js'
import { commitPolicyFromRow } from '../../shared/commit-policy.js'
import type { Stage } from '../../shared/ids.js'
import { TIMER_DURATIONS } from '../../shared/timers.js'
import {
  PULL_REQUEST_BODY_MAX_LENGTH,
  pullRequestBody,
  pullRequestTitle,
} from '../pr-description.js'
import { loadLegacyPullRequestFacts } from '../pr-description-facts.js'
import type { SideEffect, TransitionEvent } from '../transition/types.js'
import { loadPolicyFacts } from './facts.js'

/** 工作区绑定 —— 定义在这里而不是 driver.ts：effects 是使用方，定义在这里不会成环 */
export interface WorkspaceBinding {
  readonly git: GitWorkspace
  readonly repoId: string
  /** 开工前解析好的项目与基线；worktree 从这个 baseSha 长出来 */
  readonly project: PreparedProject
}

export interface EffectContext {
  readonly taskId: string
  /** 该 Task 的 trace_id（O2），由 driver 在同一事务内 ensure 后传入，贯穿所有事件写入 */
  readonly traceId: string
  readonly event: TransitionEvent
  readonly transitionId: string
  /** 时间由外部注入 —— 控制平面不读时钟 */
  readonly now: string
  readonly policy: PolicyEngine
  /**
   * 工作区管理。**可选**：不传时 CreateBranch / CleanWorkspace 退回记录意图。
   *
   * 保持可选是为了让 driver 的单元测试不必准备 git 仓库 ——
   * 但真实编排必须传，否则事件流里会是 SideEffectIntent 而不是真做了。
   */
  readonly workspace?: WorkspaceBinding
  /**
   * Git 托管方网关。**可选**：不传时 CreatePullRequest 退回记录意图。
   * 真实编排要关闭 v0.1 最后空缺时必须传。
   */
  readonly github?: PullRequestGateway
  /**
   * 人工裁决 TTL 的毫秒数。**可选**：
   * - 未传 → 用 `TIMER_DURATIONS.human_review_ttl`（24h）
   * - `null` → 关闭调度，`StartTimer(human_review_ttl)` 记 skipped、不插行
   *
   * 由 `WorkflowDriver` 从 CLI 解析后透传。转移函数仍然只返回描述，不读 env ——
   * env 只影响这里落库的 `due_at`，而 `due_at` 是数据，不是转移结果。
   */
  readonly humanReviewTtlMs?: number | null
}

export interface AppliedEffect {
  readonly kind: SideEffect['kind']
  readonly outcome: 'applied' | 'skipped' | 'intent'
  readonly detail: string
}

/**
 * StartTimer(issue #24,方案 A):Task 级 TTL 持久化。
 *
 * due_at = 注入 now + 期限。幂等:同 (task_id, kind) 至多一个 pending
 * (部分唯一索引),重复启动 DO NOTHING → skipped。
 *
 * `human_review_ttl` 的期限可由 `ctx.humanReviewTtlMs` 覆盖;`null` 表示关闭调度,
 * 如实记 skipped 而不是插一条「不会到期」的假 timer。
 */
async function startTimer(
  c: PoolClient,
  ctx: EffectContext,
  effect: SideEffect & { kind: 'StartTimer' },
): Promise<AppliedEffect> {
  const durationMs =
    effect.timer === 'human_review_ttl'
      ? ctx.humanReviewTtlMs === undefined
        ? TIMER_DURATIONS.human_review_ttl
        : ctx.humanReviewTtlMs
      : TIMER_DURATIONS[effect.timer]
  if (durationMs === null) {
    return { kind: 'StartTimer', outcome: 'skipped', detail: 'human_review_ttl 已关闭' }
  }
  const due = new Date(new Date(ctx.now).getTime() + durationMs).toISOString()
  const ins = await c.query(
    `INSERT INTO timer (id, task_id, run_id, kind, due_at, state)
     VALUES ($1,$2,NULL,$3,$4,'pending')
     ON CONFLICT (task_id, kind) WHERE state = 'pending' DO NOTHING`,
    [randomUUID(), ctx.taskId, effect.timer, due],
  )
  if (ins.rowCount === 0) {
    return { kind: 'StartTimer', outcome: 'skipped', detail: '该 timer 已 pending' }
  }
  return { kind: 'StartTimer', outcome: 'applied', detail: `due ${due}` }
}

/**
 * CancelTimer:离开等 TTL 的状态时取消 pending timer。
 * 0 行更新(已 fired/无)→ skipped —— 已 fire 的由对应 ConsumeTimer 吃掉,重放安全。
 */
async function cancelTimer(
  c: PoolClient,
  ctx: EffectContext,
  effect: SideEffect & { kind: 'CancelTimer' },
): Promise<AppliedEffect> {
  const r = await c.query(
    `UPDATE timer SET state='cancelled', updated_at=$3
     WHERE task_id=$1 AND kind=$2 AND state='pending'`,
    [ctx.taskId, effect.timer, ctx.now],
  )
  if (r.rowCount === 0) {
    return { kind: 'CancelTimer', outcome: 'skipped', detail: `无 pending ${effect.timer}` }
  }
  return { kind: 'CancelTimer', outcome: 'applied', detail: `已取消 ${effect.timer}` }
}

/**
 * ConsumeTimer(T-008 / T-028):收割到期 timer,置 fired。
 *
 * **必须在 advance 同一事务内执行**(方案 A:claim 只锁不标;fired 属于
 * 转移的原子性) —— 失败回滚则仍 pending,崩溃可重投。
 * 0 行(未到期/已 fired)→ skipped:重放或误投不重复收割。
 */
async function consumeTimer(
  c: PoolClient,
  ctx: EffectContext,
  effect: SideEffect & { kind: 'ConsumeTimer' },
): Promise<AppliedEffect> {
  const r = await c.query(
    `UPDATE timer SET state='fired', fired_at=$3, updated_at=$3
     WHERE task_id=$1 AND kind=$2 AND state='pending' AND due_at <= $3`,
    [ctx.taskId, effect.timer, ctx.now],
  )
  if (r.rowCount === 0) {
    return {
      kind: 'ConsumeTimer',
      outcome: 'skipped',
      detail: `无到期 pending ${effect.timer}`,
    }
  }
  return { kind: 'ConsumeTimer', outcome: 'applied', detail: `${effect.timer} 已 fire` }
}

/**
 * 把 feedback 关联到 task（T-007 澄清答复、T-001 创建）。
 *
 * **只有事件携带 `feedbackId` 时才落地**：那说明调用方手上真有一条 feedback 行
 * （`keel answer` 先以 `keel_ingress` 写入，再进本事务）。历史调用
 * （例如 e2e 里直接 `advance(ClarificationReceived)` 模拟人工回答）没有反馈行，
 * 假装链接成功会让事件流声称做了没做的事 —— 这种情形维持记录意图。
 *
 * T-001 不经这里（`driver.intake` 自己写 `SideEffectApplied`）。
 *
 * 幂等：`task_feedback` 主键 `(task_id, feedback_id)`，重放走 `ON CONFLICT DO NOTHING`。
 */
async function linkFeedback(c: PoolClient, ctx: EffectContext): Promise<AppliedEffect> {
  const feedbackId = ctx.event.type === 'ClarificationReceived' ? ctx.event.feedbackId : undefined
  if (feedbackId === undefined) return recordIntent(c, ctx, { kind: 'LinkFeedback' })

  const ins = await c.query(
    `INSERT INTO task_feedback (task_id, feedback_id) VALUES ($1,$2)
     ON CONFLICT DO NOTHING`,
    [ctx.taskId, feedbackId],
  )
  const outcome = ins.rowCount === 0 ? 'skipped' : 'applied'
  await emit(
    c,
    ctx,
    outcome === 'applied' ? 'SideEffectApplied' : 'SideEffectSkipped',
    { kind: 'LinkFeedback', feedback_id: feedbackId, dedupe_key: feedbackId },
    ctx.now,
  )
  return { kind: 'LinkFeedback', outcome, detail: feedbackId }
}

/** 写一条事件。所有副作用记录都走事件流 —— 不另建表 */
async function emit(
  c: PoolClient,
  ctx: Pick<EffectContext, 'taskId' | 'traceId'>,
  type: string,
  payload: Record<string, unknown>,
  occurredAt: string,
): Promise<number> {
  const r = await c.query<{ seq: string }>(
    `INSERT INTO event (task_id, type, payload, trace_id, occurred_at)
     VALUES ($1, $2, $3::jsonb, $4, $5) RETURNING seq`,
    [ctx.taskId, type, JSON.stringify(payload), ctx.traceId, occurredAt],
  )
  return Number(r.rows[0]?.seq)
}

/**
 * 通知类副作用的幂等判重。
 *
 * 依据是**事件流本身**，不新建一张 side_effect_log 表 ——
 * 副作用的施加记录本来就该在事件流里，
 * 否则「这个 Task 到底发生了什么」的答案会散在两个地方。
 */
async function alreadyApplied(
  c: PoolClient,
  taskId: string,
  kind: string,
  dedupeKey: string,
): Promise<boolean> {
  const r = await c.query<{ n: string }>(
    `SELECT count(*) AS n FROM event
     WHERE task_id = $1 AND type = 'SideEffectApplied'
       AND payload->>'kind' = $2 AND payload->>'dedupe_key' = $3`,
    [taskId, kind, dedupeKey],
  )
  return Number(r.rows[0]?.n ?? 0) > 0
}

/** 解析 CreateRun 的 stage：'SAME' 取自事件携带的 stage */
function resolveStage(effect: SideEffect & { kind: 'CreateRun' }, event: TransitionEvent): Stage {
  if (effect.stage !== 'SAME') return effect.stage
  if ('stage' in event) return event.stage
  throw new Error(`CreateRun 要求 stage='SAME'，但事件 ${event.type} 不携带 stage`)
}

async function createRun(
  c: PoolClient,
  ctx: EffectContext,
  effect: SideEffect & { kind: 'CreateRun' },
): Promise<AppliedEffect> {
  const stage = resolveStage(effect, ctx.event)

  const prev = await c.query<{ n: string }>(
    'SELECT count(*) AS n FROM run WHERE task_id = $1 AND stage = $2',
    [ctx.taskId, stage],
  )
  const attempt = effect.attempt === 'first' ? 1 : Number(prev.rows[0]?.n ?? 0) + 1

  // 幂等键与 docs/04-state-machine.md §5.1 一致：(task_id, stage, attempt)
  const key = `${ctx.taskId}/${stage}/${attempt}`

  const ins = await c.query(
    `INSERT INTO run (id, task_id, stage, role, attempt, status, idempotency_key)
     VALUES ($1,$2,$3,$4,$5,'PENDING',$6)
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [randomUUID(), ctx.taskId, stage, roleFor(stage), attempt, key],
  )

  if (ins.rowCount === 0) {
    // 同键已存在有两种完全不同的含义，只记「跳过」会让它们长得一模一样：
    // - PENDING / RUNNING → 真重放：那次派发还在，本来就没活干
    // - SUCCEEDED / FAILED / TIMEOUT / CANCELLED → **派发丢失**：表里用了 firstRun 而该阶段
    //   其实能二次进入（见 transition.test.ts 的 ALLOWED_FIRST_RUN），或者 attempt 算错。
    //   Task 会静默停在原状态，所以至少让「为什么停在这里」能从事件流直接答出来。
    const existing = await c.query<{ status: string }>(
      'SELECT status FROM run WHERE idempotency_key = $1',
      [key],
    )
    const existingStatus = existing.rows[0]?.status ?? null
    await emit(
      c,
      ctx,
      'SideEffectSkipped',
      { kind: 'CreateRun', idempotency_key: key, existing_status: existingStatus },
      ctx.now,
    )
    return {
      kind: 'CreateRun',
      outcome: 'skipped',
      detail: `${key} 已存在（${existingStatus ?? 'unknown'}）`,
    }
  }

  await emit(c, ctx, 'RunCreated', { stage, attempt, idempotency_key: key }, ctx.now)
  return { kind: 'CreateRun', outcome: 'applied', detail: key }
}

function roleFor(stage: Stage): string {
  const map: Record<Stage, string> = {
    pm: 'PM',
    brainstorm: 'PM',
    critic: 'Critic',
    rfc_draft: 'PM',
    develop: 'Developer',
    qa: 'QA',
    review: 'Reviewer',
    revise: 'Developer',
  }
  return map[stage]
}

async function evaluatePolicy(
  c: PoolClient,
  ctx: EffectContext,
  effect: SideEffect & { kind: 'EvaluatePolicy' },
): Promise<AppliedEffect> {
  const point = effect.point as Parameters<PolicyEngine['evaluate']>[0]
  // capability_request 判定点的 capability fact 来自触发事件（如 CapabilityRequested）
  const capability = 'capability' in ctx.event ? ctx.event.capability : undefined
  const facts = await loadPolicyFacts(c, ctx.taskId, point, {
    ...(capability === undefined ? {} : { capability }),
  })
  const decision = ctx.policy.evaluate(point, facts, ctx.now)
  if (!decision.ok) {
    throw new Error(`Policy 求值失败：${decision.error.detail}`)
  }

  const seq = await emit(
    c,
    ctx,
    'PolicyEvaluated',
    {
      point,
      decision: decision.value.decision,
      default_applied: decision.value.default_applied,
    },
    ctx.now,
  )
  await commitArtifactOn(c, {
    id: randomUUID(),
    taskId: ctx.taskId,
    kind: 'policy_decision',
    key: point,
    body: decision.value,
    producedByRun: null,
    committedAtSeq: seq,
    supersedes: null,
  })
  return {
    kind: 'EvaluatePolicy',
    outcome: 'applied',
    detail: `${point} → ${decision.value.decision}`,
  }
}

async function freezeRfc(c: PoolClient, ctx: EffectContext): Promise<AppliedEffect> {
  const r = await c.query<{ n: string }>(
    `SELECT count(*) AS n FROM event
     WHERE task_id = $1 AND type = 'SideEffectApplied' AND payload->>'kind' = 'FreezeRfc'`,
    [ctx.taskId],
  )
  if (Number(r.rows[0]?.n ?? 0) > 0) {
    return { kind: 'FreezeRfc', outcome: 'skipped', detail: 'RFC 已冻结' }
  }
  await emit(c, ctx, 'SideEffectApplied', { kind: 'FreezeRfc', dedupe_key: 'rfc' }, ctx.now)
  return { kind: 'FreezeRfc', outcome: 'applied', detail: 'RFC 已冻结' }
}

async function notifyOnce(
  c: PoolClient,
  ctx: EffectContext,
  kind: SideEffect['kind'],
  dedupeKey: string,
  payload: Record<string, unknown>,
): Promise<AppliedEffect> {
  if (await alreadyApplied(c, ctx.taskId, kind, dedupeKey)) {
    await emit(c, ctx, 'SideEffectSkipped', { kind, dedupe_key: dedupeKey }, ctx.now)
    return { kind, outcome: 'skipped', detail: dedupeKey }
  }
  await emit(c, ctx, 'SideEffectApplied', { kind, dedupe_key: dedupeKey, ...payload }, ctx.now)
  return { kind, outcome: 'applied', detail: dedupeKey }
}

/**
 * v0.1 尚未落地的副作用：记录意图。
 *
 * **不静默跳过** —— 那会让事件流声称做过了而实际没有。
 * 子任务 7 接入真实 git 时，把对应分支换成真实实现，事件流语义不变。
 */
async function recordIntent(
  c: PoolClient,
  ctx: EffectContext,
  effect: SideEffect,
): Promise<AppliedEffect> {
  await emit(
    c,
    ctx,
    'SideEffectIntent',
    {
      kind: effect.kind,
      transition: ctx.transitionId,
      params: effect,
    },
    ctx.now,
  )
  return { kind: effect.kind, outcome: 'intent', detail: '已记录意图，尚未落地' }
}

/**
 * 建分支 —— 幂等：worktree 已存在则复用。
 *
 * 分支名由 task_id 决定（非随机），这是重放安全的前提。
 *
 * 基线证据（base_ref / base_sha / fetched_at）记在这次转移的事件里：
 * PR 从哪个 commit 长出来，必须能从事件流直接回答，不能回头去猜
 * 「当时的 origin/main 是哪一条」。worktree 已存在时，基线是**当初**
 * 那一次 prepare 定下的 —— 本次 prepare 可能已经 fetch 到更新的 commit，
 * 但那条分支没有跟着移动，所以证据也必须沿用旧的。
 */
async function createBranch(c: PoolClient, ctx: EffectContext): Promise<AppliedEffect> {
  if (ctx.workspace === undefined) {
    await emit(
      c,
      ctx,
      'SideEffectIntent',
      {
        kind: 'CreateBranch',
        transition: ctx.transitionId,
        note: '未注入 workspace，仅记录意图',
      },
      ctx.now,
    )
    return { kind: 'CreateBranch', outcome: 'intent', detail: '未注入 workspace' }
  }
  const { git, project } = ctx.workspace
  const wt = await git.ensureWorktree(project, ctx.taskId)
  if (!wt.ok) throw new Error(`建 worktree 失败：${wt.error.detail}`)

  // 基线只在新分支从本次 baseSha 长出来时才是本次的。
  // worktree 被清理后重建时，worktree 是新的，分支不是 —— 证据必须沿用旧的。
  const evidence = wt.value.branchCreated
    ? { base_ref: project.baseRef, base_sha: project.baseSha, fetched_at: project.fetchedAt }
    : await baselineOfExistingBranch(c, ctx.taskId, project)

  await emit(
    c,
    ctx,
    'SideEffectApplied',
    {
      kind: 'CreateBranch',
      dedupe_key: wt.value.branch,
      branch: wt.value.branch,
      worktree: wt.value.path,
      ...evidence,
      reused: !wt.value.branchCreated,
    },
    ctx.now,
  )
  return { kind: 'CreateBranch', outcome: 'applied', detail: wt.value.branch }
}

/**
 * 复用已有 worktree 时的基线证据。
 *
 * 读最近一条 CreateBranch 事件，而不是用本次 project.baseSha ——
 * 后者是「现在 origin/<base> 在哪」，前者才是「这条分支从哪长出来」。
 *
 * 老 task（本功能之前创建、没有该事件）如实写 `base_sha: null`；
 * 编造一个 SHA 会让事件流看起来比实际更可信。
 */
async function baselineOfExistingBranch(
  c: PoolClient,
  taskId: string,
  project: PreparedProject,
): Promise<{ base_ref: string; base_sha: string | null; fetched_at: string | null }> {
  const r = await c.query<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM event
     WHERE task_id = $1 AND type = 'SideEffectApplied' AND payload->>'kind' = 'CreateBranch'
     ORDER BY seq DESC LIMIT 1`,
    [taskId],
  )
  const prev = r.rows[0]?.payload
  if (prev === undefined) {
    return { base_ref: project.baseRef, base_sha: null, fetched_at: null }
  }
  return {
    base_ref: typeof prev.base_ref === 'string' ? prev.base_ref : project.baseRef,
    base_sha: typeof prev.base_sha === 'string' ? prev.base_sha : null,
    fetched_at: typeof prev.fetched_at === 'string' ? prev.fetched_at : null,
  }
}

/**
 * 清理工作区。分支保留在裸仓库里 —— 移除的是工作树，不是历史。
 *
 * 失败**不回滚终态**：S-DONE / S-REJECTED 是已经成立的事实，
 * 清理只是副作用。但也不能写成 `SideEffectApplied` —— 那会让事件流
 * 声称「已清理」而磁盘上还留着工作树。如实写 `SideEffectIntent`，
 * 失败原因进 payload，供运维重试。
 */
async function cleanWorkspace(c: PoolClient, ctx: EffectContext): Promise<AppliedEffect> {
  if (ctx.workspace === undefined) return recordIntent(c, ctx, { kind: 'CleanWorkspace' })

  const removed = await ctx.workspace.git.remove(ctx.workspace.project, ctx.taskId)
  if (!removed.ok) {
    const reason = removed.error.detail
    await emit(
      c,
      ctx,
      'SideEffectIntent',
      {
        kind: 'CleanWorkspace',
        transition: ctx.transitionId,
        dedupe_key: ctx.taskId,
        reason,
      },
      ctx.now,
    )
    return { kind: 'CleanWorkspace', outcome: 'intent', detail: reason }
  }

  await emit(
    c,
    ctx,
    'SideEffectApplied',
    {
      kind: 'CleanWorkspace',
      dedupe_key: ctx.taskId,
    },
    ctx.now,
  )
  return { kind: 'CleanWorkspace', outcome: 'applied', detail: '已移除 worktree' }
}

/**
 * 保留现场（T-041，S-FAILED）。
 *
 * **刻意什么都不做** —— 但要如实记下路径，否则没人知道现场在哪。
 * 不可恢复失败的判定标准很窄，一旦触发就说明有需要人看的东西。
 */
async function preserveWorkspace(c: PoolClient, ctx: EffectContext): Promise<AppliedEffect> {
  const path = ctx.workspace?.git.preservePath(ctx.taskId) ?? '(未注入 workspace)'
  await emit(
    c,
    ctx,
    'SideEffectApplied',
    {
      kind: 'PreserveWorkspace',
      dedupe_key: ctx.taskId,
      preserved_at: path,
    },
    ctx.now,
  )
  return { kind: 'PreserveWorkspace', outcome: 'applied', detail: `保留现场：${path}` }
}

/**
 * 创建 PR —— 幂等：先 push 分支，再交给 PullRequestGateway。
 *
 * 未注入 github / workspace 时退回记录意图，不假装成功。
 */
async function createPullRequest(c: PoolClient, ctx: EffectContext): Promise<AppliedEffect> {
  if (ctx.github === undefined || ctx.workspace === undefined) {
    await emit(
      c,
      ctx,
      'SideEffectIntent',
      {
        kind: 'CreatePullRequest',
        transition: ctx.transitionId,
        note: '未注入 github provider / workspace，仅记录意图',
      },
      ctx.now,
    )
    return { kind: 'CreatePullRequest', outcome: 'intent', detail: '未注入 github provider' }
  }

  const { git, repoId, project } = ctx.workspace
  const repo = await c.query<{
    remote_url: string
    default_branch: string
    title: string
    commit_message_template: string | null
    commit_message_check: string | null
    commit_types: string[] | null
    commit_scopes: string[] | null
  }>(
    `SELECT r.remote_url, r.default_branch, t.title,
       r.commit_message_template, r.commit_message_check, r.commit_types, r.commit_scopes
     FROM repo r JOIN task t ON t.repo_id = r.id
     WHERE r.id = $1 AND t.id = $2`,
    [repoId, ctx.taskId],
  )
  const row = repo.rows[0]
  if (row === undefined) throw new Error(`找不到 repo/task：${repoId}/${ctx.taskId}`)

  const headBranch = branchFor(ctx.taskId)
  const push = await git.push(project, ctx.taskId, row.remote_url)
  if (!push.ok) throw new Error(`push 失败：${push.error.detail}`)

  const feedback = await c.query<{ external_ref: string }>(
    `SELECT DISTINCT f.external_ref
     FROM task_feedback tf
     JOIN feedback f ON f.id = tf.feedback_id
     WHERE tf.task_id = $1 AND f.source = 'github'
     ORDER BY f.external_ref`,
    [ctx.taskId],
  )
  const policyResult = commitPolicyFromRow(row)
  const policy = policyResult.ok ? policyResult.value : undefined
  const facts = await loadLegacyPullRequestFacts(c, {
    taskId: ctx.taskId,
    issueTitle: row.title,
    fallbackChanges: `分支 ${headBranch} 已包含本次改动（基线 ${project.baseSha.slice(0, 7)}）。`,
  })
  const body = pullRequestBody({
    taskId: ctx.taskId,
    sections: facts.sections,
    remoteUrl: row.remote_url,
    externalRefs: feedback.rows.map((entry) => entry.external_ref),
    maxBodyLength: PULL_REQUEST_BODY_MAX_LENGTH,
  })
  const title = pullRequestTitle({
    issueTitle: row.title,
    ...(policy === undefined ? {} : { policy }),
    ...(facts.developCommitMessage === undefined
      ? {}
      : { commitMessage: facts.developCommitMessage }),
  })

  const pr = await ctx.github.createPullRequest({
    repoId,
    remoteUrl: row.remote_url,
    baseBranch: project.baseBranch || row.default_branch,
    headBranch,
    title,
    body,
  })
  if (!pr.ok) throw new Error(`创建 PR 失败：${pr.error.detail}`)

  const dedupeKey = headBranch
  if (pr.value.created) {
    await emit(
      c,
      ctx,
      'SideEffectApplied',
      {
        kind: 'CreatePullRequest',
        dedupe_key: dedupeKey,
        pr_number: pr.value.number,
        pr_url: pr.value.url,
        head_branch: headBranch,
      },
      ctx.now,
    )
    return { kind: 'CreatePullRequest', outcome: 'applied', detail: `PR #${pr.value.number}` }
  }

  await emit(
    c,
    ctx,
    'SideEffectSkipped',
    {
      kind: 'CreatePullRequest',
      dedupe_key: dedupeKey,
      pr_number: pr.value.number,
      pr_url: pr.value.url,
      head_branch: headBranch,
    },
    ctx.now,
  )
  return { kind: 'CreatePullRequest', outcome: 'skipped', detail: `复用 PR #${pr.value.number}` }
}

export async function applyEffects(
  c: PoolClient,
  ctx: EffectContext,
  effects: readonly SideEffect[],
): Promise<AppliedEffect[]> {
  const applied: AppliedEffect[] = []

  for (const e of effects) {
    switch (e.kind) {
      case 'CreateRun':
        applied.push(await createRun(c, ctx, e))
        break
      case 'EvaluatePolicy':
        applied.push(await evaluatePolicy(c, ctx, e))
        break
      case 'FreezeRfc':
        applied.push(await freezeRfc(c, ctx))
        break
      case 'NotifyHuman':
        applied.push(
          await notifyOnce(c, ctx, e.kind, `${ctx.transitionId}/${e.reason}`, { reason: e.reason }),
        )
        break
      case 'AskUser':
        applied.push(await notifyOnce(c, ctx, e.kind, ctx.transitionId, {}))
        break
      case 'CreateBranch':
        applied.push(await createBranch(c, ctx))
        break
      case 'CleanWorkspace':
        applied.push(await cleanWorkspace(c, ctx))
        break
      case 'PreserveWorkspace':
        applied.push(await preserveWorkspace(c, ctx))
        break
      case 'CreatePullRequest':
        applied.push(await createPullRequest(c, ctx))
        break
      case 'StartTimer':
        applied.push(await startTimer(c, ctx, e))
        break
      case 'CancelTimer':
        applied.push(await cancelTimer(c, ctx, e))
        break
      case 'ConsumeTimer':
        applied.push(await consumeTimer(c, ctx, e))
        break
      case 'CancelPendingRuns': {
        const cancelled = await c.query(
          `UPDATE run SET status='CANCELLED', ended_at=$2
           WHERE task_id=$1 AND status IN ('PENDING','CLAIMED')`,
          [ctx.taskId, ctx.now],
        )
        const count = cancelled.rowCount ?? 0
        await emit(c, ctx, 'SideEffectApplied', { kind: e.kind, cancelled: count }, ctx.now)
        applied.push({ kind: e.kind, outcome: 'applied', detail: String(count) })
        break
      }
      // CreateTask 只出现在 T-001，而 T-001 不经 applyEffects（见 driver.intake）。
      // 走到这里说明有人把它加进了别的转移 —— 编程错误，不是可预期失败。
      case 'CreateTask':
        throw new Error('CreateTask 只能经 driver.intake 执行')
      case 'LinkFeedback':
        applied.push(await linkFeedback(c, ctx))
        break
      // 以下 v0.1 只记录意图：真实 git / 会话取消属后续子任务。
      case 'CancelRun':
      case 'RecordReason':
      case 'MaybeAutoMerge':
        applied.push(await recordIntent(c, ctx, e))
        break
    }
  }

  return applied
}
