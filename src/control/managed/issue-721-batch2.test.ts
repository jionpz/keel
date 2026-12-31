import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { ManagedTicketStageInput } from '../../contracts/managed.js'
import { ZERO_USAGE } from '../../contracts/types.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import type { JstackRoutePlan, TianwenDecision } from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'
import { fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import {
  commitFile,
  happyWorker,
  seedWorkflow,
} from '../../test-support/workflow-runtime-test-utils.js'
import { publishHighAutonomyPolicy } from './autonomy-policy.js'
import { readTaskObservedFacts } from './budget-evidence.js'
import {
  answerManagedTicketDecision,
  getDecisionRequest,
  listDelegationPolicies,
  openDecisionRequestForTicket,
} from './decision-store.js'
import { optionForAction } from './supervisor-handoff.js'
import { compactDiagnosticSnapshotJson } from './task-diagnostic-snapshot.js'
import { resetSupervisorScanCursor, tickTianwenSupervisor } from './tianwen-supervisor.js'
import { resumeManagedTicket } from './ticket-control.js'
import {
  getManagedTicket,
  listManagedTicketStages,
  type ManagedTicketWorker,
  tickManagedTicket,
} from './ticket-runtime.js'
import { diffDigest } from './ticket-workspace.js'
import { tickManagedWorkflow } from './workflow-runtime.js'

const T0 = '2026-12-31T08:00:00.000Z'

function addMinutes(iso: string, minutes: number): string {
  return new Date(Date.parse(iso) + minutes * 60_000).toISOString()
}

async function seedMaterializedSingleNodeWorkflow(options?: {
  readonly autonomyPreset?: 'conservative' | 'high_autonomy'
  readonly completionTarget?: 'branch_ready' | 'pr_ready' | 'merged'
}) {
  const plan = fixtureRoutePlan('XS', 1)
  const seeded = await seedWorkflow(plan, {
    completionTarget: options?.completionTarget ?? 'pr_ready',
  })
  const preset = options?.autonomyPreset ?? 'conservative'
  await asOwner((c) =>
    c.query(`UPDATE repo SET autonomy_preset=$2 WHERE id=$1`, [seeded.repoId, preset]),
  )
  let activePolicyId: string | null = null
  let activePolicyVersion = 1
  if (preset === 'high_autonomy') {
    const published = await publishHighAutonomyPolicy({
      projectId: seeded.repoId,
      owner: 'owner-batch2',
      now: T0,
    })
    if (!published.ok) throw new Error(published.error.detail)
    activePolicyId = published.value.id
    activePolicyVersion = published.value.version
  }
  const worker = happyWorker()
  const t1 = await tickManagedWorkflow(worker, seeded.workflowId, {
    inlineTicket: false,
    now: T0,
  })
  if (!t1.ok) throw new Error(t1.error.detail)
  const nodeRow = (
    await asOwner((c) =>
      c.query<{ id: string; ticket_task_id: string; worktree_path: string }>(
        `SELECT id, ticket_task_id, worktree_path
         FROM managed_workflow_node
         WHERE workflow_id=$1
         ORDER BY created_at ASC LIMIT 1`,
        [seeded.workflowId],
      ),
    )
  ).rows[0]
  if (nodeRow === undefined) throw new Error('missing workflow node')
  return {
    ...seeded,
    nodeId: nodeRow.id,
    taskId: nodeRow.ticket_task_id,
    worktreePath: nodeRow.worktree_path,
    activePolicyId,
    activePolicyVersion,
  }
}

async function seedBoundCheckTargetInDb(input: {
  readonly repoId: string
  readonly taskId: string
  readonly headSha: string
  readonly diffDigest?: string
  readonly status: 'READY' | 'FAILED' | 'CHECKING'
  readonly failureKind?: string | null
  readonly reobserveDeadlineAt?: string | null
  readonly prNumber?: number
}) {
  const policies = await listDelegationPolicies(input.repoId)
  let policyId = policies[0]?.id
  let policyVersion = policies[0]?.version ?? 1
  if (policyId === undefined) {
    const pub = await publishHighAutonomyPolicy({
      projectId: input.repoId,
      owner: 'owner-batch2',
      now: T0,
    })
    if (!pub.ok) throw new Error(pub.error.detail)
    policyId = pub.value.id
    policyVersion = pub.value.version
  }
  const repoRow = (
    await asOwner((c) =>
      c.query<{ remote_url: string; authorization_epoch: string }>(
        'SELECT remote_url, authorization_epoch::text FROM repo WHERE id=$1',
        [input.repoId],
      ),
    )
  ).rows[0]
  const taskRow = (
    await asOwner((c) =>
      c.query<{ control_generation: number }>(
        'SELECT control_generation FROM managed_ticket_task WHERE id=$1',
        [input.taskId],
      ),
    )
  ).rows[0]
  const remoteUrl = repoRow?.remote_url ?? 'https://github.com/acme/repo.git'
  const authEpoch = repoRow?.authorization_epoch ?? '0'
  const controlGen = Number(taskRow?.control_generation ?? 0)
  const existingIntent = (
    await asOwner((c) =>
      c.query<{ id: string; diff_digest: string; head_branch: string }>(
        `SELECT id, diff_digest, head_branch
         FROM managed_action_intent
         WHERE task_id=$1 AND head_sha=$2 AND action='push_and_pr'
         ORDER BY created_at DESC LIMIT 1`,
        [input.taskId, input.headSha],
      ),
    )
  ).rows[0]
  const intentId = existingIntent?.id ?? randomUUID()
  const permitId = randomUUID()
  const targetId = randomUUID()
  const prNum = input.prNumber ?? 88
  const diff = existingIntent?.diff_digest ?? input.diffDigest ?? 'b'.repeat(64)
  const headBranch = existingIntent?.head_branch ?? 'ai/b2-branch'

  await asOwner(async (c) => {
    if (existingIntent === undefined) {
      await c.query(
        `INSERT INTO managed_action_intent(
           id, task_id, project_id, repo_id, action, remote_url,
           base_branch, head_branch, head_sha, diff_digest,
           environment, reversibility, affected_resources, pr_title, pr_body, idempotency_key
         ) VALUES ($1,$2,$3,$3,'push_and_pr',$4,'main',$5,$6,$7,'production','reversible',$8::jsonb,'feat: b2','body',$9)`,
        [
          intentId,
          input.taskId,
          input.repoId,
          remoteUrl,
          headBranch,
          input.headSha,
          diff,
          JSON.stringify([remoteUrl, `branch:${headBranch}`, 'base:main']),
          `intent:${intentId}`,
        ],
      )
    } else {
      await c.query(
        `UPDATE managed_action_outbox SET status='LEASED', updated_at=$2
         WHERE action_intent_id=$1 AND status='PENDING'`,
        [intentId, T0],
      )
      await c.query(
        `UPDATE managed_action_outbox SET status='EXECUTING', updated_at=$2
         WHERE action_intent_id=$1 AND status='LEASED'`,
        [intentId, T0],
      )
      await c.query(
        `UPDATE managed_action_outbox SET status='SUCCEEDED', updated_at=$2
         WHERE action_intent_id=$1 AND status IN ('EXECUTING','UNCERTAIN')`,
        [intentId, T0],
      )
    }
    await c.query(
      `INSERT INTO managed_execution_permit(
         id, action_intent_id, project_id, repo_id, action,
         authorization_kind, authorization_id, authorization_version, authorization_rule_id, authorization_digest,
         expected_sha, diff_digest, target_digest, environment, idempotency_key,
         issued_at, expires_at, status, required_checks, authorization_epoch, task_control_generation
       ) VALUES ($1,$2,$3,$3,'push_and_pr','delegation_policy',$4,$5,'r1',$6,$7,$8,$9,'production',$10,$11::timestamptz,$12::timestamptz,'CONSUMED','["ci/test"]'::jsonb,$13::bigint,$14)`,
      [
        permitId,
        intentId,
        input.repoId,
        policyId,
        policyVersion,
        'c'.repeat(64),
        input.headSha,
        diff,
        'd'.repeat(64),
        `permit:${permitId}`,
        T0,
        addMinutes(T0, 360),
        authEpoch,
        controlGen,
      ],
    )
    await c.query(
      `INSERT INTO managed_check_target(
         id, action_intent_id, permit_id, task_id, project_id, repo_id,
         remote_url, base_branch, head_branch, head_sha, diff_digest,
         authorization_id, authorization_version, pr_number, pr_url, required_checks,
         status, failure_kind, evidence_digest, deadline_at, reobserve_deadline_at,
         last_error, created_at, updated_at
       ) VALUES (
         $1,$2,$3,$4,$5,$5,$6,'main',$7,$8,$9,$10,$11,$12,$13,'["ci/test"]'::jsonb,
         $14,$15,$16,$17::timestamptz,$18::timestamptz,$19,$20::timestamptz,$20::timestamptz
       )`,
      [
        targetId,
        intentId,
        permitId,
        input.taskId,
        input.repoId,
        remoteUrl,
        headBranch,
        input.headSha,
        diff,
        policyId,
        policyVersion,
        prNum,
        `https://github.com/acme/repo/pull/${prNum}`,
        input.status,
        input.failureKind ?? (input.status === 'FAILED' ? 'CHECK_RED' : null),
        input.status === 'READY' ? 'e'.repeat(64) : null,
        addMinutes(T0, 60),
        input.reobserveDeadlineAt ?? null,
        input.status === 'FAILED' ? 'ci/test failed' : null,
        T0,
      ],
    )
  })
  return { intentId, permitId, targetId, policyId, policyVersion }
}

beforeEach(async () => {
  resetSupervisorScanCursor()
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

describe('Issue #721 Batch 2: 监督退避熔断、确定性恢复菜单、归因一致性、接管/返工/超长动作与重验/残缺 SHA 自愈', () => {
  it('#14: compactDiagnosticSnapshotJson 保留全部 fresh: true 观测事实，且监督提案引用旧轮次/无摘要 observed_fact_ref 时自愈对齐放行', async () => {
    const fx = await seedMaterializedSingleNodeWorkflow({
      autonomyPreset: 'high_autonomy',
      completionTarget: 'branch_ready',
    })
    const commit1 = await commitFile(fx.worktreePath, 'src/step1.ts', 'export const v = 1\n')
    const commit2 = await commitFile(fx.worktreePath, 'src/step1.ts', 'export const v = 2\n')
    const pkgDigest =
      (
        await asOwner((c) =>
          c.query<{ package_digest: string }>(
            'SELECT package_digest FROM managed_ticket_task WHERE id=$1',
            [fx.taskId],
          ),
        )
      ).rows[0]?.package_digest ?? 'a'.repeat(64)
    const baseCommit =
      (
        await asOwner((c) =>
          c.query<{ baseline_commit: string }>(
            'SELECT baseline_commit FROM managed_ticket_task WHERE id=$1',
            [fx.taskId],
          ),
        )
      ).rows[0]?.baseline_commit ?? commit1

    // 写入多条旧提交（commit1, fresh=false）与最新提交（commit2, fresh=true）的阶段事实
    await asOwner(async (c) => {
      for (let i = 1; i <= 14; i++) {
        const isLatest = i === 14
        const sha = isLatest ? commit2 : commit1
        const ev = {
          git: {
            baseline_commit: baseCommit,
            input_commit: baseCommit,
            output_commit: sha,
            diff_digest: sha256Text(`diff-${i}`),
            clean: true,
          },
        }
        await c.query(
          `INSERT INTO managed_ticket_stage(
             id, task_id, stage, attempt, status, package_digest, baseline_commit,
             input_commit, output_commit, input_digest, output_digest, evidence_digest,
             result, evidence, usage, ended_at
           ) VALUES ($1,$2,'execute',$3,'SUCCEEDED',$4,$5,$5,$6,$7,$8,$9,'{"stage":"execute","status":"completed","summary":"ok"}'::jsonb,$10::jsonb,'{}'::jsonb,$11)`,
          [
            randomUUID(),
            fx.taskId,
            i,
            pkgDigest,
            baseCommit,
            sha,
            sha256Text(`in-${i}`),
            sha256Text(`out-${i}`),
            sha256Text(`ev-${i}`),
            JSON.stringify(ev),
            addMinutes(T0, i),
          ],
        )
      }
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', current_stage='verify', attempts=14, max_attempts=20,
             last_error='STALE_EVIDENCE: transient gate lag'
         WHERE id=$1`,
        [fx.taskId],
      )
    })

    const facts = await asRole('keel_control', (c) =>
      readTaskObservedFacts(c, fx.taskId, fx.repoId),
    )
    expect(facts.length).toBeGreaterThan(12)
    expect(facts[0]?.fresh).toBe(true)
    expect(facts[0]?.commit_sha).toBe(commit2)

    // 紧预算压缩下，头部全部 fresh: true 事实绝不被 .slice(-6) 裁掉
    const compacted = JSON.parse(
      compactDiagnosticSnapshotJson(
        {
          ticket: { id: fx.taskId },
          observed_facts: facts,
          stage_history: Array.from({ length: 12 }, (_, i) => ({
            attempt: i + 1,
            detail: 'x'.repeat(300),
          })),
        },
        1800,
      ),
    ) as { observed_facts: Array<{ ref: string; fresh: boolean; commit_sha: string }> }
    expect(compacted.observed_facts.some((f) => f.fresh && f.commit_sha === commit2)).toBe(true)
    expect(compacted.observed_facts[0]?.fresh).toBe(true)

    // 天问引用了旧轮次同类别的 stage:execute:<oldUuid>（甚至省略了 @digest），控制面自动对齐唯一 fresh: true 事实并放行 reverify
    const staleExecuteFact = facts.find((f) => !f.fresh && f.ref.startsWith('stage:execute:'))
    expect(staleExecuteFact).toBeDefined()
    const refWithoutDigest = staleExecuteFact?.ref.split('@')[0] ?? 'stage:execute:missing'

    const tick = await tickTianwenSupervisor(
      {
        now: () => addMinutes(T0, 20),
        decide: async (runInput) => {
          const snap = JSON.parse(
            runInput.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
          ) as { request: { options: readonly { id: string; text: string }[] } }
          const opt = optionForAction(snap.request, 'reverify')
          const decision: TianwenDecision = {
            recommendation: 'answer',
            answer_option_id: opt?.id ?? 'option-2',
            rationale: '最新提交已就绪，触发原地重验',
            operator_summary: '工作树干净且最新提交有效，执行原地重验。',
            basis_refs: [
              {
                kind: 'delegation_policy',
                id: fx.activePolicyId ?? randomUUID(),
                version: fx.activePolicyVersion,
              },
            ],
            observed_fact_refs: [refWithoutDigest],
            assumptions: [],
            alternatives: [],
            unresolved_conflicts: [],
            missing_authority: [],
            validation_plan: 're-run verify',
            rollback_plan: 'pause ticket if verify fails',
            supervision_plan: {
              fault_class: 'stalled_execution',
              root_cause_code: 'verify.stale_retry',
              diagnosis: '重跑 verify 即可恢复',
              recommended_action: 'reverify',
              expected_effect: '恢复 READY/verify',
              rescue_budget: { max_rescue_attempts: 2 },
              rollback_method: '维持原提交不改写历史',
            },
          }
          return { ok: true as const, value: { usage: ZERO_USAGE, output: decision } }
        },
      },
      { taskId: fx.taskId },
    )
    expect(tick.ok).toBe(true)
    if (tick.ok) {
      expect(tick.value?.kind).toBe('rescued')
      expect(tick.value?.action).toBe('reverify')
      expect(tick.value?.status).toBe('READY')
    }
  })

  it('#7: 监督提案技术事实待核实被拒后写入明确待核实内容、指数退避冷却期内零 LLM 调用，连续 3 次自动熔断转确定性恢复菜单', async () => {
    const fx = await seedMaterializedSingleNodeWorkflow({
      autonomyPreset: 'high_autonomy',
      completionTarget: 'branch_ready',
    })
    // 先通过真实阶段执行完成 execute + verify，并在 review 阶段因 STAGE_GATE_FAILED 暂停（worktreeKind === 'ready'）
    const baseHappy = happyWorker()
    const pauseAtReviewWorker: ManagedTicketWorker = {
      ...baseHappy,
      run: async (inp: ManagedTicketStageInput) =>
        inp.stage === 'review'
          ? {
              ok: false as const,
              error: {
                kind: 'STAGE_GATE_FAILED',
                detail: 'review gate check pending',
                retryable: false,
              },
              usage: ZERO_USAGE,
            }
          : baseHappy.run(inp),
    }
    const execAndPauseTick = await tickManagedTicket(pauseAtReviewWorker, fx.taskId)
    expect(execAndPauseTick.ok).toBe(true)
    const pausedBeforeSup = await getManagedTicket(fx.taskId)
    expect(pausedBeforeSup.ok && pausedBeforeSup.value.status).toBe('PAUSED')

    let decideCalls = 0
    const bogusReviewRef = `stage:review:00000000-0000-4000-8000-000000000099@${'9'.repeat(64)}`
    const makeUnverifiedRunner = (nowIso: string) => ({
      now: () => nowIso,
      decide: async (runInput: {
        context: { sections: readonly { id: string; content: string }[] }
      }) => {
        decideCalls += 1
        const snap = JSON.parse(
          runInput.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
        ) as { request: { options: readonly { id: string; text: string }[] } }
        const opt = optionForAction(snap.request, 'reverify')
        const decision: TianwenDecision = {
          recommendation: 'answer',
          answer_option_id: opt?.id ?? 'option-2',
          rationale: '尝试重验，但远端制品哈希尚未确认',
          operator_summary: '等待确认远端制品哈希后重验。',
          basis_refs: [
            {
              kind: 'delegation_policy',
              id: fx.activePolicyId ?? randomUUID(),
              version: fx.activePolicyVersion,
            },
          ],
          // 第 1 次测无法核验的 observed_fact_ref 明细；第 2、3 次测 unresolved_conflicts 待核实技术事实明细
          observed_fact_refs: decideCalls === 1 ? [bogusReviewRef] : [],
          assumptions: [],
          alternatives: ['reset_worktree：会丢失当前变更，先不采用'],
          unresolved_conflicts: decideCalls === 1 ? [] : ['远端构建制品 sha256 尚未回传'],
          missing_authority: [],
          validation_plan: '重跑 verify 校验阶段证据',
          rollback_plan: '保持当前工作树提交不改写历史',
          supervision_plan: {
            fault_class: 'stalled_execution',
            root_cause_code: 'artifact.unverified',
            diagnosis: '待核实构建制品',
            recommended_action: 'reverify',
            expected_effect: '重跑验证',
            rescue_budget: { max_rescue_attempts: 2 },
            rollback_method: '不改写代码',
          },
        }
        return { ok: true as const, value: { usage: ZERO_USAGE, output: decision } }
      },
    })

    // 第 1 次拒绝：写入具体未核验的 observed_fact_ref + 2 分钟退避冷却
    const r1 = await tickTianwenSupervisor(makeUnverifiedRunner(T0), { taskId: fx.taskId })
    expect(r1.ok && r1.value?.kind).toBe('rejected')
    expect(r1.ok && r1.value?.status).toBe('PAUSED')
    expect(r1.ok && r1.value?.detail).toContain('无法核验 observed_fact_ref')
    expect(r1.ok && r1.value?.detail).toContain(bogusReviewRef)
    expect(decideCalls).toBe(1)

    // 冷却期内（+1 分钟）：扫描器与锁内双重过滤，零 LLM 调用
    const duringCooldown1 = await tickTianwenSupervisor(makeUnverifiedRunner(addMinutes(T0, 1)), {
      taskId: fx.taskId,
    })
    expect(duringCooldown1.ok && duringCooldown1.value).toBeNull()
    expect(decideCalls).toBe(1)

    // 第 2 次拒绝（+2.5 分钟，冷却到期）：输出明确待核实冲突内容，并升级为 4 分钟指数退避
    const r2 = await tickTianwenSupervisor(makeUnverifiedRunner(addMinutes(T0, 2.5)), {
      taskId: fx.taskId,
    })
    expect(r2.ok && r2.value?.kind).toBe('rejected')
    expect(r2.ok && r2.value?.status).toBe('PAUSED')
    expect(r2.ok && r2.value?.detail).toContain('远端构建制品 sha256 尚未回传')
    expect(decideCalls).toBe(2)

    // 第 2 轮 4 分钟冷却期内（+5 分钟）：仍零 LLM 调用
    const duringCooldown2 = await tickTianwenSupervisor(makeUnverifiedRunner(addMinutes(T0, 5)), {
      taskId: fx.taskId,
    })
    expect(duringCooldown2.ok && duringCooldown2.value).toBeNull()
    expect(decideCalls).toBe(2)

    // 第 3 次同指纹拒绝（+7 分钟）：触发自动熔断转 WAITING_HUMAN，生成带 action_kind 的正向恢复菜单，彻底阻断烧 token 死循环
    const r3 = await tickTianwenSupervisor(makeUnverifiedRunner(addMinutes(T0, 7)), {
      taskId: fx.taskId,
    })
    expect(r3.ok && r3.value?.kind).toBe('escalated')
    expect(r3.ok && r3.value?.status).toBe('WAITING_HUMAN')
    expect(decideCalls).toBe(3)

    const taskAfter = await getManagedTicket(fx.taskId)
    expect(taskAfter.ok && taskAfter.value.status).toBe('WAITING_HUMAN')
    if (
      taskAfter.ok &&
      taskAfter.value.pending_decision_id !== null &&
      taskAfter.value.pending_decision_revision !== null
    ) {
      const req = await getDecisionRequest(
        taskAfter.value.pending_decision_id,
        taskAfter.value.pending_decision_revision,
      )
      expect(req?.options.some((o) => o.action_kind === 'reverify')).toBe(true)
      expect(req?.options.some((o) => o.action_kind === 'rework_execute')).toBe(true)
      expect(req?.options.some((o) => o.action_kind === 'stop_and_wait')).toBe(true)
      expect(req?.options.some((o) => o.text.includes('先不采用'))).toBe(false)
    }
  })

  it('#8 & #12: 救援额度耗尽与平台门禁/错派义务升级人工时严禁把否定 alternatives 当按钮，正向合成 action_kind 且跨子票统一归因为 mechanically_recoverable_fault', async () => {
    const basePlan = fixtureRoutePlan('M', 2)
    const [t1Def, t2Def] = [basePlan.tickets[0], basePlan.tickets[1]]
    if (t1Def === undefined || t2Def === undefined) throw new Error('missing tickets')
    const twoNodePlan: JstackRoutePlan = {
      ...basePlan,
      tickets: [
        { ...t1Def, key: 'sub1', ticket_id: '721-sub1', scope_paths: ['src/a'], depends_on: [] },
        { ...t2Def, key: 'sub2', ticket_id: '721-sub2', scope_paths: ['src/b'], depends_on: [] },
      ],
    }
    const seeded = await seedWorkflow(twoNodePlan, { completionTarget: 'branch_ready' })
    await asOwner((c) =>
      c.query(`UPDATE repo SET autonomy_preset='conservative' WHERE id=$1`, [seeded.repoId]),
    )
    const worker = happyWorker()
    await tickManagedWorkflow(worker, seeded.workflowId, { inlineTicket: false, now: T0 })

    const nodes = (
      await asOwner((c) =>
        c.query<{ node_key: string; ticket_task_id: string; worktree_path: string }>(
          `SELECT node_key, ticket_task_id, worktree_path
           FROM managed_workflow_node
           WHERE workflow_id=$1
           ORDER BY node_key ASC`,
          [seeded.workflowId],
        ),
      )
    ).rows
    const sub1 = nodes.find((n) => n.node_key === 'sub1')
    const sub2 = nodes.find((n) => n.node_key === 'sub2')
    if (sub1 === undefined || sub2 === undefined) throw new Error('missing sub1/sub2')

    // 两张子票均停在 review 阶段报同一类平台门禁/义务分派错误
    await asOwner(async (c) => {
      for (const node of [sub1, sub2]) {
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED', current_stage='review',
               last_error='STAGE_GATE_FAILED: 验收义务 OBL-9 未分派或已删除交付物被判缺失'
           WHERE id=$1`,
          [node.ticket_task_id],
        )
      }
    })

    // 子票 1：天问试图标为 business_tradeoff 并在 alternatives / owner_escalation 塞入否定说明
    const res1 = await tickTianwenSupervisor(
      {
        now: () => T0,
        decide: async () => {
          const decision: TianwenDecision = {
            recommendation: 'defer',
            rationale: '已删除文件被门禁判缺失',
            operator_summary: 'review 门禁误判已删文件缺失，建议改派义务后原地重验。',
            basis_refs: [],
            observed_fact_refs: [],
            assumptions: [],
            alternatives: [
              'reobserve_checks：同一提交未改代码重跑不会变绿，先不采用',
              'switch_diagnostic_profile：非模型问题换配置无效，排除',
            ],
            unresolved_conflicts: ['OBL-9 交付物检查与删除要求矛盾'],
            missing_authority: [],
            supervision_plan: {
              fault_class: 'business_or_redline_stop',
              root_cause_code: 'obligation.misassigned',
              diagnosis: '平台门禁阻塞',
              recommended_action: 'escalate_human',
              expected_effect: '人工改派后恢复',
              rescue_budget: { max_rescue_attempts: 1 },
              rollback_method: '保留现场',
              owner_escalation: {
                kind: 'business_tradeoff',
                question: '如何处理 OBL-9 阻塞？',
                options: ['重跑 CI 不会变绿，先不采用', '换配置重跑无效，不建议', '取消任务'],
                why_owner_needed: '需人工处理义务',
              },
            },
          }
          return { ok: true as const, value: { usage: ZERO_USAGE, output: decision } }
        },
      },
      { taskId: sub1.ticket_task_id },
    )
    expect(res1.ok && res1.value?.status).toBe('WAITING_HUMAN')

    // 子票 2：天问对同一错派义务改用 missing_authority（预算/授权口径）且无 owner_escalation，推荐 reverify
    const res2 = await tickTianwenSupervisor(
      {
        now: () => T0,
        decide: async (runInput) => {
          const snap = JSON.parse(
            runInput.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
          ) as { request: { options: readonly { id: string; text: string }[] } }
          const opt = optionForAction(snap.request, 'reverify')
          const decision: TianwenDecision = {
            recommendation: 'answer',
            answer_option_id: opt?.id ?? 'option-2',
            rationale: '需豁免或改派 OBL-9 后重验',
            operator_summary: '未分派义务阻塞 review，改派后可原地重验。',
            basis_refs: [],
            observed_fact_refs: [],
            assumptions: [],
            alternatives: ['rework：代码无需改动，先不采用返工；重跑不会变绿'],
            unresolved_conflicts: [],
            missing_authority: ['需要授权豁免未分派义务 OBL-9'],
            supervision_plan: {
              fault_class: 'stalled_execution',
              root_cause_code: 'obligation.unassigned',
              diagnosis: '义务未分派',
              recommended_action: 'reverify',
              expected_effect: '原地重验通过',
              rescue_budget: { max_rescue_attempts: 1 },
              rollback_method: '保留现场',
            },
          }
          return { ok: true as const, value: { usage: ZERO_USAGE, output: decision } }
        },
      },
      { taskId: sub2.ticket_task_id },
    )
    expect(res2.ok && res2.value?.status).toBe('WAITING_HUMAN')

    // 校验两张子票：1) 归因完全一致且均为 mechanically_recoverable_fault（绝非 real_business_tradeoff）；
    // 2) 动作类别统一为 ticket.gate.technical_recovery；3) 无任何否定文案按钮，全部携带结构化 action_kind 且包含 reverify！
    for (const sub of [sub1, sub2]) {
      const t = await getManagedTicket(sub.ticket_task_id)
      if (!t.ok || !t.value.pending_decision_id || !t.value.pending_decision_revision) {
        throw new Error('missing pending decision')
      }
      const req = await getDecisionRequest(
        t.value.pending_decision_id,
        t.value.pending_decision_revision,
      )
      expect(req?.action_category).toBe('ticket.gate.technical_recovery')
      expect(req?.options.some((o) => /(?:不会变绿|先不采用|无效|不建议|排除)/.test(o.text))).toBe(
        false,
      )
      expect(req?.options.every((o) => typeof o.action_kind === 'string')).toBe(true)
      expect(req?.options.some((o) => o.action_kind === 'reverify')).toBe(true)

      const attrEv = (
        await asOwner((c) =>
          c.query<{ payload: { attribution: string; ownerOnly: boolean } }>(
            `SELECT payload FROM managed_ticket_event
             WHERE task_id=$1 AND type='ManagedHumanEscalationAttributed'
             ORDER BY seq DESC LIMIT 1`,
            [sub.ticket_task_id],
          ),
        )
      ).rows[0]
      expect(attrEv?.payload.attribution).toBe('mechanically_recoverable_fault')
      expect(attrEv?.payload.ownerOnly).toBe(false)
    }

    // 再校验 #8：保守模式救援预算 1/1 耗尽时直接生成的决策卡同样具备完整带 action_kind 的正向恢复动作
    const fxExhausted = await seedMaterializedSingleNodeWorkflow({
      autonomyPreset: 'conservative',
      completionTarget: 'branch_ready',
    })
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', current_stage='review',
             last_error='STALE_EVIDENCE: previous check lag',
             handoff=$2::jsonb
         WHERE id=$1`,
        [
          fxExhausted.taskId,
          JSON.stringify({
            supervision: {
              rescue_history: Array.from({ length: 6 }, (_, idx) => ({
                request_id: randomUUID(),
                fault_fingerprint: `fp-${idx}`,
                action: 'rework',
                effective: false,
                tracked_at: T0,
              })),
            },
          }),
        ],
      ),
    )
    const exhTick = await tickTianwenSupervisor(
      {
        now: () => T0,
        decide: async () => {
          throw new Error('exhausted branch must not call LLM')
        },
      },
      { taskId: fxExhausted.taskId },
    )
    expect(exhTick.ok && exhTick.value?.kind).toBe('budget_exhausted')
    const exhTask = await getManagedTicket(fxExhausted.taskId)
    if (
      !exhTask.ok ||
      exhTask.value.pending_decision_id === null ||
      exhTask.value.pending_decision_revision === null
    ) {
      throw new Error('missing exhausted decision')
    }
    const exhReq = await getDecisionRequest(
      exhTask.value.pending_decision_id,
      exhTask.value.pending_decision_revision,
    )
    expect(exhReq?.options.some((o) => o.action_kind === 'reverify')).toBe(true)
    expect(exhReq?.options.some((o) => o.action_kind === 'rework_execute')).toBe(true)
    expect(exhReq?.options.some((o) => o.action_kind === 'stop_and_wait')).toBe(true)
  })

  it('#16: 人工接管 PROCESSING 监督决策选 adopt_commit / reobserve_checks 时携带标准 action_kind、结清 RUNNING stage 与陈旧 active_writer，后续执行不报 ACTIVE_WRITER_RUNNING', async () => {
    const fx = await seedMaterializedSingleNodeWorkflow({
      autonomyPreset: 'conservative',
      completionTarget: 'branch_ready',
    })
    // 在工作树提交一个合法的范围内新 commit（模拟 execute 已产出提交但超时遗留陈旧已退出 PID 的 active_writer）
    const newCommit = await commitFile(fx.worktreePath, 'src/adopted.ts', 'export const ok = 1\n')
    const pkgDigest = (
      await asOwner((c) =>
        c.query<{ package_digest: string; baseline_commit: string }>(
          'SELECT package_digest, baseline_commit FROM managed_ticket_task WHERE id=$1',
          [fx.taskId],
        ),
      )
    ).rows[0] ?? { package_digest: 'a'.repeat(64), baseline_commit: newCommit }

    // 使用一个已退出的不存在高 PID（999991），并同时插入一条遗留 RUNNING stage 记录
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO managed_ticket_stage(
           id, task_id, stage, attempt, status, package_digest,
           baseline_commit, input_commit, input_digest
         ) VALUES ($1,$2,'execute',1,'RUNNING',$3,$4,$4,$5)`,
        [
          randomUUID(),
          fx.taskId,
          pkgDigest.package_digest,
          pkgDigest.baseline_commit,
          sha256Text('lingering-running'),
        ],
      )
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', current_stage='execute', attempts=1,
             last_error='RUN_TIMEOUT: execute timed out after commit',
             handoff=$2::jsonb
         WHERE id=$1`,
        [
          fx.taskId,
          JSON.stringify({
            active_writer: {
              stage_id: randomUUID(),
              attempt: 1,
              pid: 999_991,
              pgid: 999_991,
              workspace_path: fx.worktreePath,
              started_at: T0,
              exited_confirmed: false,
            },
          }),
        ],
      )
    })

    // 模拟天问监督启动了 PROCESSING 请求并持有活跃租约（此时监督决策尚未返回，操作员执行 --takeover-processing 接管！）
    let capturedProcessingReqId = ''
    let capturedProcessingRev = 1
    let takeoverCompleted = false

    const supervisorPromise = tickTianwenSupervisor(
      {
        now: () => T0,
        decide: async (runInput) => {
          const snap = JSON.parse(
            runInput.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
          ) as {
            request: {
              id: string
              revision: number
              options: readonly { id: string; text: string; action_kind?: string }[]
            }
          }
          capturedProcessingReqId = snap.request.id
          capturedProcessingRev = snap.request.revision
          // 校验初始创建的 PROCESSING 监督请求即携带标准 action_kind！
          const adoptOpt = snap.request.options.find((o) => o.text.startsWith('adopt_commit:'))
          expect(adoptOpt?.action_kind).toBe('adopt_commit')

          // 操作员在 PROCESSING 期间强制接管并选择 adopt_commit！
          const answered = await answerManagedTicketDecision(
            capturedProcessingReqId,
            capturedProcessingRev,
            adoptOpt?.id ?? 'option-4',
            addMinutes(T0, 1),
            { takeoverProcessing: true },
          )
          expect(answered.ok).toBe(true)
          if (answered.ok) {
            expect(answered.value.taskStatus).toBe('READY')
          }
          takeoverCompleted = true

          const fallbackDecision: TianwenDecision = {
            recommendation: 'defer',
            rationale: '已被人工接管',
            operator_summary: '已被人工接管',
            basis_refs: [],
            observed_fact_refs: [],
            assumptions: [],
            alternatives: [],
            unresolved_conflicts: [],
            missing_authority: ['taken over'],
          }
          return { ok: true as const, value: { usage: ZERO_USAGE, output: fallbackDecision } }
        },
      },
      { taskId: fx.taskId },
    )
    await supervisorPromise
    expect(takeoverCompleted).toBe(true)

    // 接管后：1) current_stage 直接推进到 verify（而非停在 execute！）；2) active_writer 已彻底剥离；3) 遗留 RUNNING stage 已结清
    const afterTakeover = await getManagedTicket(fx.taskId)
    expect(afterTakeover.ok).toBe(true)
    if (!afterTakeover.ok) return
    expect(afterTakeover.value.status).toBe('READY')
    expect(afterTakeover.value.current_stage).toBe('verify')
    expect(
      (afterTakeover.value.handoff as Record<string, unknown> | null)?.active_writer,
    ).toBeUndefined()

    const runningCount = (
      await asOwner((c) =>
        c.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM managed_ticket_stage WHERE task_id=$1 AND status='RUNNING'`,
          [fx.taskId],
        ),
      )
    ).rows[0]?.cnt
    expect(runningCount).toBe(0)

    // 紧接着 1 秒内 worker 认领执行 verify/review，绝不报 ACTIVE_WRITER_RUNNING！
    const nextTick = await tickManagedTicket(happyWorker(), fx.taskId)
    expect(nextTick.ok).toBe(true)
    const afterNextTick = await getManagedTicket(fx.taskId)
    expect(afterNextTick.ok ? (afterNextTick.value.last_error ?? '') : '').not.toContain(
      'ACTIVE_WRITER_RUNNING',
    )
    expect(afterNextTick.ok && afterNextTick.value.status).not.toBe('PAUSED')

    // 子场景 B：接管 PROCESSING 监督决策选择 reobserve_checks（即使此前自动重观测已用过一次窗口），直接进入 CHECKING
    const fxReobs = await seedMaterializedSingleNodeWorkflow({
      autonomyPreset: 'high_autonomy',
      completionTarget: 'pr_ready',
    })
    // 跑通 execute + verify/review 生成真实 diff/verify/review 证据（pr_ready 在 local repo 的 land 阶段停在非终态）
    const workerReobs = happyWorker()
    await tickManagedTicket(workerReobs, fxReobs.taskId)
    await tickManagedTicket(workerReobs, fxReobs.taskId)
    const verifyStageRow = (
      await asOwner((c) =>
        c.query<{ output_commit: string; diff_digest: string }>(
          `SELECT output_commit, evidence->'git'->>'diff_digest' AS diff_digest
           FROM managed_ticket_stage
           WHERE task_id=$1 AND stage='verify' AND status='SUCCEEDED'
           ORDER BY attempt DESC LIMIT 1`,
          [fxReobs.taskId],
        ),
      )
    ).rows[0]
    if (verifyStageRow === undefined) throw new Error('missing succeeded verify stage')
    const seededTarget = await seedBoundCheckTargetInDb({
      repoId: fxReobs.repoId,
      taskId: fxReobs.taskId,
      headSha: verifyStageRow.output_commit,
      diffDigest: verifyStageRow.diff_digest,
      status: 'FAILED',
      failureKind: 'CHECK_RED',
      reobserveDeadlineAt: null,
    })
    const reobsSupReq = await openDecisionRequestForTicket(
      {
        task_id: fxReobs.taskId,
        repo_id: fxReobs.repoId,
        stage: 'execute',
        attempt: 3,
        decision_key: 'supervisor.rescue.takeover-reobs',
        kind: 'recovery',
        question: '远端检查已人工重跑，请选择恢复动作',
        options: [
          'reobserve_checks: 重新观测当前绑定 PR 的 required checks',
          'isolate_cancel: 停止并隔离当前故障任务',
        ],
        action_category: 'supervisor_recovery',
        impact: {
          environment: 'local',
          reversibility: 'partially_reversible',
          affected_resources: [`supervisor:task:${fxReobs.taskId}`],
        },
        workflow_digest: afterTakeover.value.package_digest,
        initial_status: 'PROCESSING',
      },
      T0,
    )
    expect(reobsSupReq.ok).toBe(true)
    if (!reobsSupReq.ok) return
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET status='WAITING_HUMAN', current_stage='execute',
             pending_decision_id=$2, pending_decision_revision=$3,
             lease_token=$4, lease_until=$5::timestamptz
         WHERE id=$1`,
        [
          fxReobs.taskId,
          reobsSupReq.value.id,
          reobsSupReq.value.revision,
          randomUUID(),
          addMinutes(T0, 10),
        ],
      ),
    )
    const ansReobs = await answerManagedTicketDecision(
      reobsSupReq.value.id,
      reobsSupReq.value.revision,
      'option-1',
      addMinutes(T0, 2),
      { takeoverProcessing: true },
    )
    expect(ansReobs.ok).toBe(true)
    if (ansReobs.ok) {
      expect(ansReobs.value.taskStatus).toBe('CHECKING')
    }
    const targetAfter = (
      await asOwner((c) =>
        c.query<{ status: string; failure_kind: string | null }>(
          'SELECT status, failure_kind FROM managed_check_target WHERE id=$1',
          [seededTarget.targetId],
        ),
      )
    ).rows[0]
    expect(targetAfter?.status).toBe('CHECKING')
    expect(targetAfter?.failure_kind).toBeNull()
  })

  it('#23: 检查已 READY 的票在普通救援/返工上限决策选返工时，绝不注入伪造空失败检查的 ci_rework 且事件记为 human_decision_rework', async () => {
    const fx = await seedMaterializedSingleNodeWorkflow({
      autonomyPreset: 'conservative',
      completionTarget: 'pr_ready',
    })
    const commitSha = await commitFile(fx.worktreePath, 'src/ready.ts', 'export const ok = true\n')
    await seedBoundCheckTargetInDb({
      repoId: fx.repoId,
      taskId: fx.taskId,
      headSha: commitSha,
      status: 'READY',
    })
    const taskBefore = await getManagedTicket(fx.taskId)
    if (!taskBefore.ok) throw new Error(taskBefore.error.detail)

    const req = await openDecisionRequestForTicket(
      {
        task_id: fx.taskId,
        repo_id: fx.repoId,
        stage: 'review',
        attempt: 3,
        decision_key: 'ticket.rework.limit.normal',
        kind: 'recovery',
        question: '评审返工次数已达上限，请选择处置方式',
        options: ['回到 execute 阶段继续返工修改代码（rework）', '取消并停止当前任务'],
        option_specs: [
          {
            text: '回到 execute 阶段继续返工修改代码（rework）',
            control_effect: 'approve_once',
            action_kind: 'rework_execute',
          },
          {
            text: '取消并停止当前任务',
            control_effect: 'stop_and_wait',
            action_kind: 'stop_and_wait',
          },
        ],
        action_category: 'ticket.gate.technical_recovery',
        impact: {
          environment: 'local',
          reversibility: 'partially_reversible',
          affected_resources: [`task:${fx.taskId}`],
        },
        workflow_digest: taskBefore.value.package_digest,
        initial_status: 'WAITING_HUMAN',
      },
      T0,
    )
    expect(req.ok).toBe(true)
    if (!req.ok) return
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET status='WAITING_HUMAN', current_stage='review',
             pending_decision_id=$2, pending_decision_revision=$3
         WHERE id=$1`,
        [fx.taskId, req.value.id, req.value.revision],
      ),
    )

    const answered = await answerManagedTicketDecision(
      req.value.id,
      req.value.revision,
      'option-1',
      addMinutes(T0, 1),
    )
    expect(answered.ok).toBe(true)

    const after = await getManagedTicket(fx.taskId)
    expect(after.ok).toBe(true)
    if (!after.ok) return
    expect(after.value.status).toBe('READY')
    expect(after.value.current_stage).toBe('execute')
    const handoffObj = (after.value.handoff ?? {}) as Record<string, unknown>
    expect(handoffObj.ci_rework).toBeUndefined()
    expect(handoffObj.rework_envelope).toBeUndefined()

    const reworkEv = (
      await asOwner((c) =>
        c.query<{ payload: { reason: string } }>(
          `SELECT payload FROM managed_ticket_event
           WHERE task_id=$1 AND type='ManagedTicketReworkRequested'
           ORDER BY seq DESC LIMIT 1`,
          [fx.taskId],
        ),
      )
    ).rows[0]
    expect(reworkEv?.payload.reason).toBe('human_decision_rework')
  })

  it('#28: 阶段输出超 128 字符（最长 500 字符）的 requested_action.action 时规范化 action_category 成功建单；建单冲突时原子结束阶段并转 PAUSED 释放租约', async () => {
    const fx = await seedMaterializedSingleNodeWorkflow({
      autonomyPreset: 'conservative',
      completionTarget: 'branch_ready',
    })
    const longRequestedAction =
      '请求对当前远端 GitHub Actions 工作流执行同 SHA 重观测并核对分片矩阵构建产物（' +
      'run-id=9876543210, matrix=[ubuntu-latest, macos-14], shard=1..8, ' +
      '说明：本地代码无需新增提交，仅外部镜像源限流恢复后需要重新拉取状态确认全部必检转绿' +
      '）'.padEnd(260, '！')
    expect(longRequestedAction.length).toBeGreaterThan(180)
    expect(longRequestedAction.length).toBeLessThanOrEqual(500)

    const baseWorker = happyWorker()
    const longActionWorker: ManagedTicketWorker = {
      ...baseWorker,
      run: async (input: ManagedTicketStageInput) => ({
        ok: true as const,
        value: {
          usage: ZERO_USAGE,
          output: {
            schema_version: '1.0',
            stage: input.stage,
            status: 'blocked',
            summary: 'CI 基础设施限流恢复，请求外部动作确认',
            requested_action: {
              action: longRequestedAction,
              reason: '非代码故障，请求重观测远端检查',
            },
          },
        },
      }),
    }

    const tick = await tickManagedTicket(longActionWorker, fx.taskId)
    expect(tick.ok).toBe(true)
    const after = await getManagedTicket(fx.taskId)
    expect(after.ok).toBe(true)
    if (!after.ok) return
    expect(after.value.status).toBe('WAITING_HUMAN')
    expect(after.value.lease_token).toBeNull()
    expect(after.value.pending_decision_id).not.toBeNull()

    const createdReq = await getDecisionRequest(
      after.value.pending_decision_id ?? '',
      after.value.pending_decision_revision ?? 1,
    )
    expect(createdReq).not.toBeNull()
    expect((createdReq?.action_category.length ?? 999) <= 128).toBe(true)
    expect(createdReq?.action_category).toBe('ticket.ci.reobserve_request')
    expect(createdReq?.question).toContain('run-id=9876543210')

    // 子场景 B：若建单事务仍遇冲突（例如数据库已存在另一条未绑定挂起请求），必须原子将 stage 置 FAILED、task 置 PAUSED 并释放租约
    const fxConflict = await seedMaterializedSingleNodeWorkflow({
      autonomyPreset: 'conservative',
      completionTarget: 'branch_ready',
    })
    const conflictTaskBefore = await getManagedTicket(fxConflict.taskId)
    if (!conflictTaskBefore.ok) throw new Error(conflictTaskBefore.error.detail)
    await openDecisionRequestForTicket(
      {
        task_id: fxConflict.taskId,
        repo_id: fxConflict.repoId,
        stage: 'review',
        attempt: 99,
        decision_key: 'preexisting.unlinked.open',
        kind: 'recovery',
        question: '预先存在的未链接活跃请求',
        options: ['继续', '停止'],
        action_category: 'ticket_stage',
        impact: {
          environment: 'local',
          reversibility: 'reversible',
          affected_resources: [`task:${fxConflict.taskId}`],
        },
        workflow_digest: conflictTaskBefore.value.package_digest,
        initial_status: 'WAITING_HUMAN',
      },
      T0,
    )

    const conflictTick = await tickManagedTicket(longActionWorker, fxConflict.taskId)
    expect(conflictTick.ok).toBe(true)
    const afterConflict = await getManagedTicket(fxConflict.taskId)
    expect(afterConflict.ok).toBe(true)
    if (!afterConflict.ok) return
    expect(afterConflict.value.status).toBe('PAUSED')
    expect(afterConflict.value.lease_token).toBeNull()
    expect(afterConflict.value.lease_until).toBeNull()
    expect(afterConflict.value.last_error).toContain('DECISION_REQUEST_CREATE_FAILED')
    const conflictStages = await listManagedTicketStages(fxConflict.taskId)
    expect(conflictStages.every((s) => s.status !== 'RUNNING')).toBe(true)
  })

  it('#41: 已绑定历史 PR 的票返工产出新提交后在 review 停于 WAITING_HUMAN（或误选返工报未产生新提交）时，ticket-resume --reverify 原地恢复至 READY/verify', async () => {
    const fx = await seedMaterializedSingleNodeWorkflow({
      autonomyPreset: 'conservative',
      completionTarget: 'pr_ready',
    })
    const baseWorker = happyWorker()

    // 第 1 轮产出 commit1 并模拟历史上已为 commit1 开过 PR（绑定 managed_check_target）
    let firstExecuteSha = ''
    const round1Worker: ManagedTicketWorker = {
      ...baseWorker,
      run: async (input: ManagedTicketStageInput) => {
        if (input.stage === 'execute') {
          firstExecuteSha = await commitFile(
            input.workspace_path,
            'src/pr41.ts',
            'export const step = 1\n',
          )
          return {
            ok: true as const,
            value: {
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: 'round 1 commit',
                commit: firstExecuteSha,
                worktree_head: firstExecuteSha,
              },
            },
          }
        }
        if (input.stage === 'verify') {
          return {
            ok: true as const,
            value: {
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'verify ok',
                worktree_head: input.input_commit,
                checks: [
                  {
                    command: 'pnpm test',
                    exit_code: 0,
                    passed: true,
                    output_digest: sha256Text('ok'),
                    output_excerpt: 'ok',
                  },
                ],
              },
            },
          }
        }
        // review 阶段暂停
        return {
          ok: true as const,
          value: {
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'review',
              status: 'blocked',
              summary: '阻塞义务待改派',
            },
          },
        }
      },
    }

    // 先绑定历史旧 PR（指向 baseline，模拟开过旧 PR 后进入返工产出了新提交 firstExecuteSha 并在 review 停在 WAITING_HUMAN）
    const initialTask = await getManagedTicket(fx.taskId)
    if (!initialTask.ok) throw new Error(initialTask.error.detail)
    await seedBoundCheckTargetInDb({
      repoId: fx.repoId,
      taskId: fx.taskId,
      headSha: initialTask.value.baseline_commit,
      status: 'FAILED',
      failureKind: 'CHECK_RED',
    })

    // 跑 execute（产出新提交 firstExecuteSha），再跑 verify+review（review 进入 WAITING_HUMAN）
    const tExec = await tickManagedTicket(round1Worker, fx.taskId)
    expect(tExec.ok).toBe(true)
    const tGate = await tickManagedTicket(round1Worker, fx.taskId)
    expect(tGate.ok).toBe(true)

    const pausedAtReview = await getManagedTicket(fx.taskId)
    expect(pausedAtReview.ok).toBe(true)
    if (!pausedAtReview.ok) return
    expect(pausedAtReview.value.status).toBe('WAITING_HUMAN')
    const waitReqId = pausedAtReview.value.pending_decision_id
    expect(waitReqId).not.toBeNull()

    // 1) 直接在 WAITING_HUMAN 态执行 ticket-resume --reverify：必须取消挂起决策并原地恢复到 READY / verify！
    const resumedFromWaiting = await resumeManagedTicket(fx.taskId, addMinutes(T0, 5), {
      mode: 'reverify',
    })
    expect(resumedFromWaiting.ok).toBe(true)
    if (resumedFromWaiting.ok) {
      expect(resumedFromWaiting.value.status).toBe('READY')
      expect(resumedFromWaiting.value.stage).toBe('verify')
    }
    if (waitReqId !== null) {
      const cancelledReq = await getDecisionRequest(waitReqId, 1)
      expect(cancelledReq?.status).toBe('CANCELLED')
    }

    // 2) 再模拟用户曾误点返工回到 execute 导致报「STAGE_GATE_FAILED: execute 未产生新提交」暂停，随后执行 --reverify 仍能找回已接纳的 firstExecuteSha 直入 verify！
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET status='READY', current_stage='execute',
             handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb
         WHERE id=$1`,
        [
          fx.taskId,
          JSON.stringify({
            supervisor_guidance: {
              diagnosis: 'older guidance',
              recorded_at: addMinutes(T0, 6),
            },
          }),
        ],
      ),
    )
    const noNewCommitWorker: ManagedTicketWorker = {
      ...baseWorker,
      run: async () => ({
        ok: true as const,
        value: {
          usage: ZERO_USAGE,
          output: {
            schema_version: '1.0',
            stage: 'execute',
            status: 'completed',
            summary: 'no code change needed after obligation reassigned',
            commit: firstExecuteSha,
            worktree_head: firstExecuteSha,
          },
        },
      }),
    }
    const tNoCommit = await tickManagedTicket(noNewCommitWorker, fx.taskId)
    expect(tNoCommit.ok && tNoCommit.value?.status).toBe('PAUSED')
    const afterNoCommit = await getManagedTicket(fx.taskId)
    expect(afterNoCommit.ok && afterNoCommit.value.last_error).toContain('execute 未产生新提交')

    const resumedAfterNoCommit = await resumeManagedTicket(fx.taskId, addMinutes(T0, 8), {
      mode: 'reverify',
    })
    expect(resumedAfterNoCommit.ok).toBe(true)
    if (resumedAfterNoCommit.ok) {
      expect(resumedAfterNoCommit.value.status).toBe('READY')
      expect(resumedAfterNoCommit.value.stage).toBe('verify')
    }
  })

  it('#42: review 回填 38 位漏字提交号（及 verify 短前缀）在干净未变工作树下自动修正归位放行；误填不同 40 位旧 SHA 时自动触发 1 次重审', async () => {
    const fx = await seedMaterializedSingleNodeWorkflow({
      autonomyPreset: 'conservative',
      completionTarget: 'branch_ready',
    })
    const baseWorker = happyWorker()
    let deliveredSha = ''

    const truncatedShaWorker: ManagedTicketWorker = {
      ...baseWorker,
      run: async (input: ManagedTicketStageInput) => {
        if (input.stage === 'execute') {
          deliveredSha = await commitFile(
            input.workspace_path,
            'src/sha42.ts',
            'export const answer = 42\n',
          )
          return {
            ok: true as const,
            value: {
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: 'implemented feature',
                commit: deliveredSha,
                worktree_head: deliveredSha,
              },
            },
          }
        }
        if (input.stage === 'verify') {
          // 模拟 verify 仅回填 12 位短 SHA 前缀
          return {
            ok: true as const,
            value: {
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'checks passed',
                worktree_head: input.input_commit.slice(0, 12),
                checks: [
                  {
                    command: 'pnpm test',
                    exit_code: 0,
                    passed: true,
                    output_digest: sha256Text('pass'),
                    output_excerpt: 'pass',
                  },
                ],
              },
            },
          }
        }
        // 模拟 #42 真实线上故障：review 回填的 40 位 SHA 中间漏抄了 2 位（仅 38 位），工作树干净且无漂移！
        const typo38Sha = `${input.input_commit.slice(0, 19)}${input.input_commit.slice(21)}`
        expect(typo38Sha).toHaveLength(38)
        const d = await diffDigest(input.workspace_path, input.baseline_commit, input.input_commit)
        if (!d.ok) throw new Error(d.error.detail)
        return {
          ok: true as const,
          value: {
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'review',
              status: 'completed',
              summary: 'LGTM',
              review: {
                reviewed_commit: typo38Sha,
                diff_digest: d.value,
                findings: [],
              },
            },
          },
        }
      },
    }

    // execute -> parallel verify + review -> deterministic land -> DONE（全程零 STALE_EVIDENCE 暂停！）
    const step1 = await tickManagedTicket(truncatedShaWorker, fx.taskId)
    expect(step1.ok).toBe(true)
    const step2 = await tickManagedTicket(truncatedShaWorker, fx.taskId)
    expect(step2.ok).toBe(true)

    const doneTask = await getManagedTicket(fx.taskId)
    expect(doneTask.ok && doneTask.value.status).toBe('DONE')

    const stages = await listManagedTicketStages(fx.taskId)
    const reviewStage = stages.find((s) => s.stage === 'review' && s.status === 'SUCCEEDED')
    expect(reviewStage).toBeDefined()
    const normAudit = (reviewStage?.evidence as Record<string, unknown> | null)
      ?.normalized_commit_refs as Array<{ field: string; normalized_to: string }> | undefined
    expect(normAudit?.[0]?.field).toBe('review.reviewed_commit')
    expect(normAudit?.[0]?.normalized_to).toBe(deliveredSha)

    // 子场景 B：若 review 误填了一个完全不同但合法的 40 位旧 SHA（如 baseline_commit），第 1 次自动重排 READY 重跑 review，第 2 次填对即通过！
    const fx42b = await seedMaterializedSingleNodeWorkflow({
      autonomyPreset: 'conservative',
      completionTarget: 'branch_ready',
    })
    const standaloneId = fx42b.taskId

    let reviewCalls = 0
    const retry40Worker: ManagedTicketWorker = {
      ...baseWorker,
      run: async (input: ManagedTicketStageInput) => {
        if (input.stage === 'execute') {
          const sha = await commitFile(input.workspace_path, 'src/a42b.ts', 'export const a = 1\n')
          return {
            ok: true as const,
            value: {
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: 'updated a',
                commit: sha,
                worktree_head: sha,
              },
            },
          }
        }
        if (input.stage === 'verify') {
          return {
            ok: true as const,
            value: {
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'verify ok',
                worktree_head: input.input_commit,
                checks: [
                  {
                    command: 'pnpm test',
                    exit_code: 0,
                    passed: true,
                    output_digest: sha256Text('ok'),
                    output_excerpt: 'ok',
                  },
                ],
              },
            },
          }
        }
        reviewCalls += 1
        const d = await diffDigest(input.workspace_path, input.baseline_commit, input.input_commit)
        if (!d.ok) throw new Error(d.error.detail)
        return {
          ok: true as const,
          value: {
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'review',
              status: 'completed',
              summary: 'review done',
              review: {
                // 第 1 次误填合法 40 位旧 baseline_commit，第 2 次填正确 input_commit
                reviewed_commit: reviewCalls === 1 ? input.baseline_commit : input.input_commit,
                diff_digest: d.value,
                findings: [],
              },
            },
          },
        }
      },
    }

    await tickManagedTicket(retry40Worker, standaloneId) // execute
    // autonomous_cycle 内第 1 次 review 误填 40 位旧 SHA 自动触发 1 次非暂停重审，第 2 次 review 通过并直达 DONE！
    const reviewAndLand = await tickManagedTicket(retry40Worker, standaloneId)
    expect(reviewAndLand.ok && reviewAndLand.value?.status).toBe('DONE')
    expect(reviewCalls).toBe(2)
    const retryStages = await listManagedTicketStages(standaloneId)
    expect(
      retryStages.some(
        (s) => s.stage === 'review' && s.status === 'FAILED' && s.error === 'STALE_EVIDENCE',
      ),
    ).toBe(true)
    expect(retryStages.some((s) => s.stage === 'review' && s.status === 'SUCCEEDED')).toBe(true)
    const finalStandalone = await getManagedTicket(standaloneId)
    expect(finalStandalone.ok && finalStandalone.value.status).toBe('DONE')
  })
})
