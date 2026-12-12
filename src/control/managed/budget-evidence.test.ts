/**
 * 预算核算一致性 PG16 集成测试（#394 切片 C）：
 * 验证 readTaskBudgetUsage 对已终结且 usage 为 {} 的阶段行标记不可观测（null），
 * 而对 RUNNING / REUSED 阶段的空 {} 保持豁免。
 */

import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { ZERO_USAGE } from '../../contracts/types.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import type { DecisionRequest, TianwenDecision, TianwenProposal } from '../../generated/managed.js'
import { fixtureTicketPackage } from '../../test-support/ticket-test-utils.js'
import { authorizeAction } from './action-authorization.js'
import {
  buildHighAutonomyDelegationPolicy,
  HIGH_AUTONOMY_MAX_ATTEMPTS,
  HIGH_AUTONOMY_MAX_COST_USD,
  HIGH_AUTONOMY_MAX_TOKENS,
  publishHighAutonomyPolicy,
} from './autonomy-policy.js'
import {
  readRootWorkflowBudgetUsageInTx,
  readTaskBudgetUsage,
  reserveRootDispatchBudgetInTx,
  settleRootDispatchBudgetInTx,
} from './budget-evidence.js'
import { acceptDecision } from './decision-acceptor.js'
import { decisionRequestDigest } from './decision-protocol.js'
import {
  openDecisionRequestForTicket,
  publishDelegationPolicy,
  recheckTicketDecisionAuthority,
  resolveTianwenProposal,
  revokeDelegationPolicy,
  submitTianwenProposal,
} from './decision-store.js'
import { readTicketLivenessInTx } from './liveness-store.js'
import { tickTianwenSupervisor } from './tianwen-supervisor.js'
import { claimManagedTicketTask, withManagedTicketClaim } from './ticket-store.js'

const PKG_DIGEST = 'a'.repeat(64)
const BASE_SHA = '0123456789abcdef0123456789abcdef01234567'

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

describe('readTaskBudgetUsage', () => {
  it('已终结阶段含空 {} usage 时如实上报不可观测（null），忽略 RUNNING / REUSED 空行', async () => {
    const repoId = randomUUID()
    const taskWithMissingUsage = randomUUID()
    const taskWithRunningOnly = randomUUID()

    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo(id, provider, remote_url, default_branch, issue_label)
         VALUES ($1, 'github', 'https://github.com/acme/keel-budget-test.git', 'main', 'keel')`,
        [repoId],
      )
      await c.query(`INSERT INTO managed_package(digest, body) VALUES ($1, '{}'::jsonb)`, [
        PKG_DIGEST,
      ])

      for (const taskId of [taskWithMissingUsage, taskWithRunningOnly]) {
        await c.query(
          `INSERT INTO managed_ticket_task(
             id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
             worktree_path, current_stage, status, completion_target, attempts, max_attempts
           ) VALUES ($1, $2, $3, $4, 'budget test', $5, '/tmp/wt-budget', 'execute', 'READY', 'branch_ready', 1, 5)`,
          [taskId, repoId, PKG_DIGEST, `B-${taskId.slice(0, 6)}`, BASE_SHA],
        )
      }

      // taskWithMissingUsage: 1 条有效 billed + 1 条已失败阶段但 usage 为 {}
      await c.query(
        `INSERT INTO managed_ticket_stage(
           id, task_id, stage, attempt, status, package_digest, baseline_commit, input_commit,
           input_digest, usage
         ) VALUES
         ($1, $2, 'execute', 1, 'SUCCEEDED', $3, $4, $4, $5, '{"tokens_in":100,"tokens_out":20,"cost_usd":0.05,"cost_basis":"billed"}'::jsonb),
         ($6, $2, 'verify', 1, 'FAILED', $3, $4, $4, $5, '{}'::jsonb)`,
        [randomUUID(), taskWithMissingUsage, PKG_DIGEST, BASE_SHA, PKG_DIGEST, randomUUID()],
      )

      // taskWithRunningOnly: 1 条有效 billed + 1 条 REUSED({}) + 1 条 RUNNING({}) + 1 条租约崩溃接管 FAILED(owner lease expired, {})
      await c.query(
        `INSERT INTO managed_ticket_stage(
           id, task_id, stage, attempt, status, error, package_digest, baseline_commit, input_commit,
           input_digest, usage
         ) VALUES
         ($1, $2, 'execute', 1, 'FAILED', 'owner lease expired', $3, $4, $4, $5, '{}'::jsonb),
         ($8, $2, 'execute', 2, 'SUCCEEDED', NULL, $3, $4, $4, $5, '{"tokens_in":80,"tokens_out":20,"cost_usd":0.03,"cost_basis":"billed"}'::jsonb),
         ($6, $2, 'verify', 2, 'REUSED', NULL, $3, $4, $4, $5, '{}'::jsonb),
         ($7, $2, 'review', 2, 'RUNNING', NULL, $3, $4, $4, $5, '{}'::jsonb)`,
        [
          randomUUID(),
          taskWithRunningOnly,
          PKG_DIGEST,
          BASE_SHA,
          PKG_DIGEST,
          randomUUID(),
          randomUUID(),
          randomUUID(),
        ],
      )
    })

    const missingResult = await asRole('keel_control', (c) =>
      readTaskBudgetUsage(c, taskWithMissingUsage),
    )
    expect(missingResult).toEqual({ attempts: 1, tokens: null, cost_usd: null })

    const activeResult = await asRole('keel_control', (c) =>
      readTaskBudgetUsage(c, taskWithRunningOnly),
    )
    expect(activeResult).toEqual({ attempts: 1, tokens: 100, cost_usd: 0.03 })
  })

  it('仅上报精确 token 且 cost_usd=null 的订阅型 Harness 如实保留 tokens 并返回 cost_usd=null，ZERO_USAGE 全返回 null', async () => {
    const repoId = randomUUID()
    const codexTaskId = randomUUID()
    const zeroUsageTaskId = randomUUID()
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo(id, provider, remote_url, default_branch, issue_label)
         VALUES ($1, 'github', 'https://github.com/acme/keel-codex-budget.git', 'main', 'keel')`,
        [repoId],
      )
      await c.query(`INSERT INTO managed_package(digest, body) VALUES ($1, '{}'::jsonb)`, [
        PKG_DIGEST,
      ])
      for (const id of [codexTaskId, zeroUsageTaskId]) {
        await c.query(
          `INSERT INTO managed_ticket_task(
             id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
             worktree_path, current_stage, status, completion_target, attempts, max_attempts
           ) VALUES ($1, $2, $3, $4, 'codex budget', $5, '/tmp/wt-codex', 'execute', 'READY', 'branch_ready', 1, 5)`,
          [id, repoId, PKG_DIGEST, `CB-${id.slice(0, 6)}`, BASE_SHA],
        )
      }
      await c.query(
        `INSERT INTO managed_ticket_stage(
           id, task_id, stage, attempt, status, package_digest, baseline_commit, input_commit,
           input_digest, usage
         ) VALUES
         ($1, $2, 'execute', 1, 'SUCCEEDED', $3, $4, $4, $3, '{"tokens_in":10000,"tokens_out":2000,"cost_usd":null,"cost_basis":"unavailable"}'::jsonb),
         ($5, $6, 'execute', 1, 'SUCCEEDED', $3, $4, $4, $3, '{"tokens_in":null,"tokens_out":null,"cost_usd":null,"cost_basis":"unavailable"}'::jsonb)`,
        [randomUUID(), codexTaskId, PKG_DIGEST, BASE_SHA, randomUUID(), zeroUsageTaskId],
      )
    })

    const codexBudget = await asRole('keel_control', (c) => readTaskBudgetUsage(c, codexTaskId))
    expect(codexBudget).toEqual({ attempts: 1, tokens: 12000, cost_usd: null })

    const zeroBudget = await asRole('keel_control', (c) => readTaskBudgetUsage(c, zeroUsageTaskId))
    expect(zeroBudget).toEqual({ attempts: 1, tokens: null, cost_usd: null })
  })
})

describe('#487 所有者总预算派发前检查、未设不封顶、订阅席位与自动恢复', () => {
  it('buildHighAutonomyDelegationPolicy 未配置预算时不注入默认封顶', () => {
    const policy = buildHighAutonomyDelegationPolicy({
      projectId: randomUUID(),
      remoteUrl: 'https://github.com/acme/no-cap.git',
      defaultBranch: 'main',
      owner: 'owner-alice',
      now: '2026-12-01T00:00:00.000Z',
    })
    for (const rule of policy.rules) {
      expect(rule.budget_limits).toEqual({})
    }
  })

  it('派发前按根工作流家族累计花销：到顶仅暂停超限工作流且兄弟不受阻，调高上限后自动恢复', async () => {
    const repoId = randomUUID()
    const rootWfA = randomUUID()
    const childWfA = randomUUID()
    const wfB = randomUUID()
    const taskA1 = randomUUID()
    const taskA2 = randomUUID()
    const taskB = randomUUID()
    const now = '2026-12-01T00:00:00.000Z'

    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo(id, provider, remote_url, default_branch, issue_label, autonomy_preset)
         VALUES ($1, 'github', 'https://github.com/acme/keel-root-budget.git', 'main', 'keel', 'high_autonomy')`,
        [repoId],
      )
      await c.query(`INSERT INTO managed_package(digest, body) VALUES ($1, '{}'::jsonb)`, [
        PKG_DIGEST,
      ])
      for (const wfId of [rootWfA, childWfA, wfB]) {
        await c.query(
          `INSERT INTO managed_workflow(
             id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
             request, scope_paths, completion_target, status, current_graph_version
           ) VALUES ($1, $2, $3, $3, $4, '/tmp/wt-budget', 'test', '["*"]'::jsonb, 'branch_ready', 'READY', 1)`,
          [wfId, repoId, PKG_DIGEST, BASE_SHA],
        )
        await c.query(
          `INSERT INTO managed_workflow_graph(workflow_id, version, plan_digest, plan, status)
           VALUES ($1, 1, $2, '{}'::jsonb, 'COMMITTED')`,
          [wfId, PKG_DIGEST],
        )
      }
      await c.query(
        `INSERT INTO managed_workflow_event(workflow_id, type, payload)
         VALUES
         ($1, 'ManagedWorkflowBound', '{}'::jsonb),
         ($2, 'ManagedWorkflowBound', $3::jsonb),
         ($1, 'ManagedWorkflowPlanned', '{"version":1,"usage":{"tokens_in":200,"tokens_out":100,"cost_usd":1.5,"cost_basis":"billed"}}'::jsonb)`,
        [rootWfA, childWfA, JSON.stringify({ parentWorkflowId: rootWfA })],
      )
      for (const [taskId, wfId, ticketKey, nodeKey, updatedAt] of [
        [taskA1, rootWfA, 'A-1', 'a-1', '2026-12-01T00:00:01Z'],
        [taskA2, childWfA, 'A-2', 'a-2', '2026-12-01T00:00:02Z'],
        [taskB, wfB, 'B-1', 'b-1', '2026-12-01T00:00:03Z'],
      ] as const) {
        await c.query(
          `INSERT INTO managed_ticket_task(
             id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
             worktree_path, current_stage, status, completion_target, attempts, max_attempts, updated_at
           ) VALUES ($1, $2, $3, $4, $4, $5, '/tmp/wt-budget', 'execute', 'READY', 'branch_ready', 0, 5, $6)`,
          [taskId, repoId, PKG_DIGEST, ticketKey, BASE_SHA, updatedAt],
        )
        await c.query(
          `INSERT INTO managed_workflow_node(
             id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
             depends_on, scope_paths, acceptance, status, ticket_task_id
           ) VALUES ($1, $2, 1, $3, $4, $4, 'S', '[]'::jsonb, '["*"]'::jsonb, '["ok"]'::jsonb, 'READY', $5)`,
          [randomUUID(), wfId, nodeKey, ticketKey, taskId],
        )
      }
      // rootWfA: 规划 1.5 + A-1 阶段 2.0 + A-2 监督 1.6 => 总计 5.1 >= maxCostUsd=5.0; B-1 仅花 0.2
      await c.query(
        `INSERT INTO managed_ticket_stage(
           id, task_id, stage, attempt, status, package_digest, baseline_commit, input_commit,
           input_digest, usage
         ) VALUES
         ($1, $2, 'execute', 1, 'SUCCEEDED', $3, $4, $4, $3, '{"tokens_in":500,"tokens_out":200,"cost_usd":2.0,"cost_basis":"billed"}'::jsonb),
         ($5, $6, 'execute', 1, 'SUCCEEDED', $3, $4, $4, $3, '{"tokens_in":50,"tokens_out":50,"cost_usd":0.2,"cost_basis":"billed"}'::jsonb)`,
        [randomUUID(), taskA1, PKG_DIGEST, BASE_SHA, randomUUID(), taskB],
      )
      await c.query(
        `INSERT INTO managed_ticket_event(task_id, type, payload)
         VALUES ($1, 'ManagedSupervisorUsageRecorded', '{"usage":{"tokens_in":300,"tokens_out":100,"cost_usd":1.6,"cost_basis":"billed"}}'::jsonb)`,
        [taskA2],
      )
    })

    // 未配置预算时不封顶（taskA2 仍可被认领，这里先测发布 maxCostUsd=5 后拦截 A1/A2 而放行 B）
    const publishedCap = await publishHighAutonomyPolicy({
      projectId: repoId,
      owner: 'owner-alice',
      now,
      maxCostUsd: 5.0,
    })
    expect(publishedCap.ok).toBe(true)

    const rootUsage = await asRole('keel_control', (c) =>
      readRootWorkflowBudgetUsageInTx(c, { taskId: taskA2 }),
    )
    expect(rootUsage).toMatchObject({
      rootWorkflowId: rootWfA,
      knownCostUsd: 5.1,
      knownTokens: 1400,
    })

    // 认领时暂停 A1/A2 为 OWNER_BUDGET_EXHAUSTED（不递增 attempts），并跨过它们认领独立工作流 B！
    const claimed = await claimManagedTicketTask(now)
    expect(claimed?.task.id).toBe(taskB)
    expect(claimed?.attempt).toBe(1)

    const rowsAfterPause = await asOwner((c) =>
      c.query<{ id: string; status: string; attempts: number; last_error: string | null }>(
        'SELECT id, status, attempts, last_error FROM managed_ticket_task WHERE id = ANY($1::uuid[])',
        [[taskA1, taskA2]],
      ),
    )
    for (const r of rowsAfterPause.rows) {
      expect(r.status).toBe('PAUSED')
      expect(r.attempts).toBe(0)
      expect(r.last_error).toContain('OWNER_BUDGET_EXHAUSTED:')
    }

    // 所有者调高 maxCostUsd 到 20 后，下一次认领自动唤醒并恢复 A1！
    const raised = await publishHighAutonomyPolicy({
      projectId: repoId,
      owner: 'owner-alice',
      now,
      maxCostUsd: 20,
    })
    expect(raised.ok).toBe(true)

    const claimedAfterRaise = await claimManagedTicketTask(now, taskA1)
    expect(claimedAfterRaise?.task.id).toBe(taskA1)
    expect(claimedAfterRaise?.attempt).toBe(1)
  })

  it('订阅席位 cost_usd=null 时仅由 max_tokens 执行封顶与授权放行', async () => {
    const repoId = randomUUID()
    const taskId = randomUUID()
    const now = '2026-12-01T00:00:00.000Z'

    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo(id, provider, remote_url, default_branch, issue_label, autonomy_preset)
         VALUES ($1, 'github', 'https://github.com/acme/keel-token-seat.git', 'main', 'keel', 'high_autonomy')`,
        [repoId],
      )
      await c.query(`INSERT INTO managed_package(digest, body) VALUES ($1, '{}'::jsonb)`, [
        PKG_DIGEST,
      ])
      await c.query(
        `INSERT INTO managed_ticket_task(
           id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
           worktree_path, current_stage, status, completion_target, attempts, max_attempts
         ) VALUES ($1, $2, $3, 'TOK-1', 'token seat', $4, '/tmp/wt-tok', 'execute', 'READY', 'branch_ready', 1, 5)`,
        [taskId, repoId, PKG_DIGEST, BASE_SHA],
      )
      await c.query(
        `INSERT INTO managed_ticket_stage(
           id, task_id, stage, attempt, status, package_digest, baseline_commit, input_commit,
           input_digest, usage
         ) VALUES ($1, $2, 'execute', 1, 'SUCCEEDED', $3, $4, $4, $3, '{"tokens_in":1500,"tokens_out":500,"cost_usd":null,"cost_basis":"unavailable"}'::jsonb)`,
        [randomUUID(), taskId, PKG_DIGEST, BASE_SHA],
      )
    })

    const policy = buildHighAutonomyDelegationPolicy({
      projectId: repoId,
      remoteUrl: 'https://github.com/acme/keel-token-seat.git',
      defaultBranch: 'main',
      owner: 'owner-alice',
      now,
      maxTokens: 3000,
      maxCostUsd: 10,
    })
    expect((await publishDelegationPolicy(policy, 'owner-alice', now)).ok).toBe(true)

    // tokens=2000 < 3000 且 cost_usd=null：action-authorization 与 decision-acceptor 均按 max_tokens 放行
    expect(
      authorizeAction(
        {
          project_id: repoId,
          action: 'push_and_pr',
          environment: 'production',
          reversibility: 'reversible',
          affected_resources: [
            'https://github.com/acme/keel-token-seat.git',
            'branch:ai/1',
            'base:main',
          ],
          available_evidence: ['diff', 'verify', 'review'],
          usage: { tokens: 2000, cost_usd: null },
          now,
        },
        [policy],
      ).ok,
    ).toBe(true)

    const req: DecisionRequest = {
      schema_version: '1.0',
      id: randomUUID(),
      revision: 1,
      idempotency_key: 'budget-test:1',
      project_id: repoId,
      repo_id: repoId,
      decision_key: 'recovery.test',
      kind: 'recovery',
      question: 'continue?',
      options: [
        { id: 'option-1', text: 'continue' },
        { id: 'option-2', text: 'stop' },
      ],
      constraints: [],
      missing_information: [],
      action_category: 'supervisor_recovery',
      impact: {
        environment: 'local',
        reversibility: 'reversible',
        affected_resources: ['stage:execute'],
      },
      input_digest: '',
      status: 'PROCESSING',
      created_at: now,
    }
    const reqWithDigest: DecisionRequest = { ...req, input_digest: decisionRequestDigest(req) }
    const prop: TianwenProposal = {
      schema_version: '1.0',
      request_id: reqWithDigest.id,
      request_revision: 1,
      input_digest: reqWithDigest.input_digest,
      recommendation: 'answer',
      answer_option_id: 'option-1',
      rationale: 'ok',
      claimed_evidence_grade: 'E1',
      basis_refs: [{ kind: 'delegation_policy', id: policy.id, version: policy.version }],
      observed_fact_refs: [],
      assumptions: [],
      alternatives: [],
      unresolved_conflicts: [],
      missing_authority: [],
    }
    const acc = acceptDecision({
      request: reqWithDigest,
      proposal: prop,
      resolution_id: randomUUID(),
      now,
      authenticated_caller: {
        actor_type: 'tianwen',
        authenticated_id: 'tianwen-service',
        source: 'model_proposal',
      },
      decisions: [],
      policy: {
        ...policy,
        rules: policy.rules.map((r) => ({ ...r, default_option_id: 'option-1' })),
      },
      budget_usage: { attempts: 1, tokens: 2000, cost_usd: null },
      control: { state: 'active', task_active: true, budget_available: true },
    })
    expect(acc.ok && acc.value.disposition).toBe('delegated')

    // 降低 max_tokens=2000，则 tokens=2000 立即触发派发前拦截并暂停为 OWNER_BUDGET_EXHAUSTED
    expect(
      (
        await publishHighAutonomyPolicy({
          projectId: repoId,
          owner: 'owner-alice',
          now,
          maxTokens: 2000,
        })
      ).ok,
    ).toBe(true)
    const blockedClaim = await claimManagedTicketTask(now, taskId)
    expect(blockedClaim).toBeNull()
    const paused = (
      await asOwner((c) =>
        c.query<{ status: string; last_error: string | null }>(
          'SELECT status, last_error FROM managed_ticket_task WHERE id=$1',
          [taskId],
        ),
      )
    ).rows[0]
    expect(paused?.status).toBe('PAUSED')
    expect(paused?.last_error).toContain('OWNER_BUDGET_EXHAUSTED:')
  })
})

describe('#505 统一根任务预算、并发预留与内部切片解耦', () => {
  it('三组同任务对照（未配置 / 明确设置 / 历史来源不明）在切片恰好耗尽且超过 100 时验证派发、普通决策、监督恢复与只读对账', async () => {
    const now = '2026-12-01T00:00:00.000Z'

    async function seedExhaustedSliceTask(input: {
      readonly slug: string
      readonly attempts: number
      readonly maxAttempts: number
      readonly costUsd: number
      readonly tokensIn: number
    }) {
      const repoId = randomUUID()
      const wfId = randomUUID()
      const taskId = randomUUID()
      const pkg = fixtureTicketPackage({ ticketId: input.slug, ticketTitle: input.slug })
      const pkgDigest = pkg.content_digest
      await asOwner(async (c) => {
        await c.query(
          `INSERT INTO repo(id, provider, remote_url, default_branch, issue_label, autonomy_preset)
           VALUES ($1, 'github', $2, 'main', 'keel', 'high_autonomy')`,
          [repoId, `https://github.com/acme/${input.slug}.git`],
        )
        await c.query(`INSERT INTO managed_package(digest, body) VALUES ($1, $2::jsonb)`, [
          pkgDigest,
          JSON.stringify(pkg),
        ])
        await c.query(
          `INSERT INTO managed_workflow(
             id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
             request, scope_paths, completion_target, status, current_graph_version, max_attempts
           ) VALUES ($1, $2, $3, $3, $4, '/tmp/wt-505', 'slice test', '["src"]'::jsonb, 'branch_ready', 'READY', 1, 1005)`,
          [wfId, repoId, pkgDigest, BASE_SHA],
        )
        await c.query(
          `INSERT INTO managed_workflow_graph(workflow_id, version, plan_digest, plan, status)
           VALUES ($1, 1, $2, '{}'::jsonb, 'COMMITTED')`,
          [wfId, pkgDigest],
        )
        await c.query(
          `INSERT INTO managed_workflow_event(workflow_id, type, payload)
           VALUES ($1, 'ManagedWorkflowBound', '{}'::jsonb)`,
          [wfId],
        )
        await c.query(
          `INSERT INTO managed_ticket_task(
             id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
             worktree_path, current_stage, status, completion_target, attempts, max_attempts
           ) VALUES ($1, $2, $3, $4, $4, $5, '/tmp/wt-505', 'execute', 'READY', 'branch_ready', $6, $7)`,
          [taskId, repoId, pkgDigest, input.slug, BASE_SHA, input.attempts, input.maxAttempts],
        )
        await c.query(
          `INSERT INTO managed_workflow_node(
             id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
             depends_on, scope_paths, acceptance, status, ticket_task_id
           ) VALUES ($1, $2, 1, 'n1', $3, $3, 'S', '[]'::jsonb, '["src"]'::jsonb, '["ok"]'::jsonb, 'READY', $4)`,
          [randomUUID(), wfId, input.slug, taskId],
        )
        await c.query(
          `INSERT INTO managed_ticket_stage(
             id, task_id, stage, attempt, status, package_digest, baseline_commit, input_commit,
             input_digest, usage
           ) VALUES ($1, $2, 'execute', $3, 'SUCCEEDED', $4, $5, $5, $4, $6::jsonb)`,
          [
            randomUUID(),
            taskId,
            input.attempts,
            pkgDigest,
            BASE_SHA,
            JSON.stringify({
              tokens_in: input.tokensIn,
              tokens_out: 0,
              cost_usd: input.costUsd,
              cost_basis: 'billed',
            }),
          ],
        )
      })
      return { repoId, wfId, taskId, pkgDigest }
    }

    // 对照组 1：未配置任何所有者总上限 + 内部切片已到 100/100（原 100 数据库上界位置）
    const gUnconfigured = await seedExhaustedSliceTask({
      slug: '505-unconfigured',
      attempts: 100,
      maxAttempts: 100,
      costUsd: 1.0,
      tokensIn: 1000,
    })
    const unconfPol = await publishHighAutonomyPolicy({
      projectId: gUnconfigured.repoId,
      owner: 'owner-alice',
      now,
    })
    expect(unconfPol.ok).toBe(true)
    if (!unconfPol.ok) return

    // 仅普通派发：内部切片耗尽时转 PAUSED(ATTEMPT_LIMIT_REACHED) 等天问换策，绝不误判 FAILED
    const unconfClaim = await claimManagedTicketTask(now, gUnconfigured.taskId)
    expect(unconfClaim).toBeNull()
    const unconfPaused = (
      await asOwner((c) =>
        c.query<{ status: string; last_error: string | null }>(
          'SELECT status, last_error FROM managed_ticket_task WHERE id=$1',
          [gUnconfigured.taskId],
        ),
      )
    ).rows[0]
    expect(unconfPaused?.status).toBe('PAUSED')
    expect(unconfPaused?.last_error).toContain('ATTEMPT_LIMIT_REACHED:')

    // 普通天问决策：即使 attempts === max_attempts (100/100)，未设所有者硬预算时仍可正常接纳并扩充切片超过 100
    const unconfReqRes = await openDecisionRequestForTicket(
      {
        task_id: gUnconfigured.taskId,
        repo_id: gUnconfigured.repoId,
        stage: 'execute',
        attempt: 100,
        decision_key: 'design.choice.unconf',
        kind: 'design',
        question: '选择实现路径？',
        options: ['方案 A', '方案 B'],
        action_category: 'workflow_design',
        impact: {
          environment: 'local',
          reversibility: 'reversible',
          affected_resources: ['src/a.ts'],
        },
        workflow_digest: gUnconfigured.pkgDigest,
        constraints: [],
        missing_information: [],
        initial_status: 'PROCESSING',
      },
      now,
    )
    expect(unconfReqRes.ok).toBe(true)
    if (!unconfReqRes.ok) return
    const unconfProp = {
      schema_version: '1.0',
      request_id: unconfReqRes.value.id,
      request_revision: unconfReqRes.value.revision,
      input_digest: unconfReqRes.value.input_digest,
      recommendation: 'answer',
      answer_option_id: unconfReqRes.value.options[0]?.id ?? 'option-1',
      rationale: '内部切片耗尽不应阻断合法技术决策',
      claimed_evidence_grade: 'E1',
      basis_refs: [
        { kind: 'delegation_policy', id: unconfPol.value.id, version: unconfPol.value.version },
      ],
      observed_fact_refs: [],
      assumptions: ['改动限于节点局部文件'],
      alternatives: [],
      unresolved_conflicts: [],
      missing_authority: [],
      validation_plan: 'pnpm test',
      rollback_plan: 'git checkout -- src/a.ts',
    } as unknown as TianwenProposal
    const submittedUnconf = await submitTianwenProposal(unconfReqRes.value.id, 1, unconfProp, now)
    expect(submittedUnconf.ok).toBe(true)
    if (!submittedUnconf.ok) return
    const resolvedOk = await resolveTianwenProposal(
      unconfReqRes.value.id,
      1,
      submittedUnconf.value,
      randomUUID(),
      now,
    )
    expect(resolvedOk.ok && resolvedOk.value.disposition).toBe('delegated')
    if (resolvedOk.ok) {
      await asOwner((c) =>
        c.query(
          `INSERT INTO managed_ticket_event(task_id, type, payload) VALUES($1, 'ManagedTicketDecisionDelegated', $2::jsonb)`,
          [
            gUnconfigured.taskId,
            JSON.stringify({ proposal: unconfProp, resolution: resolvedOk.value }),
          ],
        ),
      )
      // resolveTianwenProposal 自动将 high_autonomy 耗尽切片 100/100 扩充至 104
      const extendedRow = (
        await asOwner((c) =>
          c.query<{ max_attempts: number }>(
            'SELECT max_attempts FROM managed_ticket_task WHERE id=$1',
            [gUnconfigured.taskId],
          ),
        )
      ).rows[0]
      expect(extendedRow?.max_attempts).toBe(104)
    }

    // 监督恢复：模拟切片 104/104 后天问恢复并顺延至 108，突破数据库 100 限制
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET attempts=104, max_attempts=104, status='PAUSED', pending_decision_id=NULL,
             pending_decision_revision=NULL, last_error='ATTEMPT_LIMIT_REACHED: slice 104'
         WHERE id=$1`,
        [gUnconfigured.taskId],
      ),
    )
    const supUnconf = await tickTianwenSupervisor(
      {
        now: () => now,
        decide: async (input) => {
          const parsed = JSON.parse(
            input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
          ) as { request: { options: readonly { id: string; text: string }[] } }
          const reworkOpt = parsed.request.options.find((o) => o.text.startsWith('rework:'))
          return {
            ok: true,
            value: {
              usage: ZERO_USAGE,
              output: {
                recommendation: 'answer',
                answer_option_id: reworkOpt?.id,
                operator_summary: '继续恢复',
                rationale: '切片超过 100 仍无显式上限，继续返工',
                basis_refs: [
                  {
                    kind: 'delegation_policy',
                    id: unconfPol.value.id,
                    version: unconfPol.value.version,
                  },
                ],
                assumptions: [],
                alternatives: [],
                unresolved_conflicts: [],
                missing_authority: [],
                validation_plan: 'rerun',
                rollback_plan: 'git reset',
                supervision_plan: {
                  fault_class: 'stalled_execution',
                  root_cause_code: 'slice.exhausted',
                  diagnosis: '内部切片到达 104',
                  guidance: 'continue',
                  expected_effect: 'resume',
                  rescue_budget: { max_rescue_attempts: 2, max_extra_stage_attempts: 4 },
                  rollback_method: 'none',
                  recommended_action: 'rework',
                },
              } as unknown as TianwenDecision,
            },
          }
        },
      },
      { taskId: gUnconfigured.taskId },
    )
    expect(supUnconf).toEqual({ ok: true, value: expect.objectContaining({ status: 'READY' }) })
    const afterExtendClaim = await claimManagedTicketTask(now, gUnconfigured.taskId)
    expect(afterExtendClaim?.attempt).toBe(105)
    expect(afterExtendClaim?.task.max_attempts).toBe(108)

    // 对照组 2：明确设置所有者预算（$2.00 / maxAttempts=10）并在耗尽前后核对只读对账与拦停
    const gExplicit = await seedExhaustedSliceTask({
      slug: '505-explicit',
      attempts: 10,
      maxAttempts: 10,
      costUsd: 2.1,
      tokensIn: 5000,
    })
    const expPol = await publishHighAutonomyPolicy({
      projectId: gExplicit.repoId,
      owner: 'owner-alice',
      now,
      maxCostUsd: 2.0,
      maxAttempts: 10,
    })
    expect(expPol.ok).toBe(true)
    const expClaim = await claimManagedTicketTask(now, gExplicit.taskId)
    expect(expClaim).toBeNull()
    const expState = (
      await asOwner((c) =>
        c.query<{ status: string; last_error: string | null }>(
          'SELECT status, last_error FROM managed_ticket_task WHERE id=$1',
          [gExplicit.taskId],
        ),
      )
    ).rows[0]
    expect(expState?.status).toBe('PAUSED')
    expect(expState?.last_error).toContain('OWNER_BUDGET_EXHAUSTED:')

    // 对照组 3：历史来源不明策略（含 24/4M/$50，不可静默撤销）
    const gHistorical = await seedExhaustedSliceTask({
      slug: '505-historical',
      attempts: HIGH_AUTONOMY_MAX_ATTEMPTS,
      maxAttempts: HIGH_AUTONOMY_MAX_ATTEMPTS,
      costUsd: 1.0,
      tokensIn: 2000,
    })
    const histPol = await publishHighAutonomyPolicy({
      projectId: gHistorical.repoId,
      owner: 'legacy-owner',
      now,
      maxAttempts: HIGH_AUTONOMY_MAX_ATTEMPTS,
      maxTokens: HIGH_AUTONOMY_MAX_TOKENS,
      maxCostUsd: HIGH_AUTONOMY_MAX_COST_USD,
    })
    expect(histPol.ok).toBe(true)
    const histClaim = await claimManagedTicketTask(now, gHistorical.taskId)
    expect(histClaim).toBeNull()
    const histState = (
      await asOwner((c) =>
        c.query<{ status: string; last_error: string | null }>(
          'SELECT status, last_error FROM managed_ticket_task WHERE id=$1',
          [gHistorical.taskId],
        ),
      )
    ).rows[0]
    // 历史显式/遗留限制（24次）未被静默放宽，准确拦停为 OWNER_BUDGET_EXHAUSTED
    expect(histState?.status).toBe('PAUSED')
    expect(histState?.last_error).toContain('OWNER_BUDGET_EXHAUSTED:')

    // 即使全部预算/切片耗尽，只读对账（liveness 投影与已授权决策重检）依然正常可执行，绝不报错
    const livenessReads = await asRole('keel_control', async (c) => {
      const expLiv = await readTicketLivenessInTx(c, gExplicit.taskId, now)
      const histLiv = await readTicketLivenessInTx(c, gHistorical.taskId, now)
      return [expLiv, histLiv] as const
    })
    expect(livenessReads[0]?.liveness_state).toBeDefined()
    expect(livenessReads[1]?.liveness_state).toBeDefined()

    // 验证已记录授权的只读 recheckTicketDecisionAuthority 不因无关写入失败
    const resolvedMeta = (
      await asOwner((c) =>
        c.query<{
          id: string
          context_digest: string
        }>('SELECT id, context_digest FROM managed_decision_resolution WHERE request_id=$1', [
          unconfReqRes.value.id,
        ]),
      )
    ).rows[0]
    if (resolvedMeta !== undefined) {
      const rechecked = await recheckTicketDecisionAuthority(
        gUnconfigured.taskId,
        {
          request_id: unconfReqRes.value.id,
          request_revision: 1,
          resolution_id: resolvedMeta.id,
          digest: resolvedMeta.context_digest,
        },
        now,
      )
      expect(rechecked).toBe(true)
    }
  })

  it('10 单并发竞争不超明确成本/尝试上限，并隔离阻塞兄弟工作流', async () => {
    const repoId = randomUUID()
    const rootWf = randomUUID()
    const childWf = randomUUID()
    const siblingWf = randomUUID()
    const seedTask = randomUUID()
    const siblingTask = randomUUID()
    const raceTasks: string[] = Array.from({ length: 10 }, () => randomUUID())
    const now = '2026-12-01T01:00:00.000Z'

    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo(id, provider, remote_url, default_branch, issue_label, autonomy_preset)
         VALUES ($1, 'github', 'https://github.com/acme/keel-10-race.git', 'main', 'keel', 'high_autonomy')`,
        [repoId],
      )
      await c.query(`INSERT INTO managed_package(digest, body) VALUES ($1, '{}'::jsonb)`, [
        PKG_DIGEST,
      ])
      for (const wfId of [rootWf, childWf, siblingWf]) {
        await c.query(
          `INSERT INTO managed_workflow(
             id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
             request, scope_paths, completion_target, status, current_graph_version
           ) VALUES ($1, $2, $3, $3, $4, '/tmp/wt-race', 'race test', '["*"]'::jsonb, 'branch_ready', 'READY', 1)`,
          [wfId, repoId, PKG_DIGEST, BASE_SHA],
        )
        await c.query(
          `INSERT INTO managed_workflow_graph(workflow_id, version, plan_digest, plan, status)
           VALUES ($1, 1, $2, '{}'::jsonb, 'COMMITTED')`,
          [wfId, PKG_DIGEST],
        )
      }
      await c.query(
        `INSERT INTO managed_workflow_event(workflow_id, type, payload)
         VALUES ($1, 'ManagedWorkflowBound', '{}'::jsonb),
                ($2, 'ManagedWorkflowBound', $3::jsonb),
                ($4, 'ManagedWorkflowBound', '{}'::jsonb)`,
        [rootWf, childWf, JSON.stringify({ parentWorkflowId: rootWf }), siblingWf],
      )
      // 种子任务记录 1 条 $0.25 历史阶段样本，总预算上限设为 $1.00 => 仅剩 $0.75，至多并发预留 3 单（总计 <= $1.00）
      await c.query(
        `INSERT INTO managed_ticket_task(
           id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
           worktree_path, current_stage, status, completion_target, attempts, max_attempts, updated_at
         ) VALUES ($1, $2, $3, 'SEED-0', 'seed', $4, '/tmp/wt-race', 'land', 'DONE', 'branch_ready', 1, 10, '2026-12-01T00:00:00Z')`,
        [seedTask, repoId, PKG_DIGEST, BASE_SHA],
      )
      await c.query(
        `INSERT INTO managed_workflow_node(
           id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
           depends_on, scope_paths, acceptance, status, ticket_task_id
         ) VALUES ($1, $2, 1, 'seed', 'SEED-0', 'seed', 'S', '[]'::jsonb, '["*"]'::jsonb, '["ok"]'::jsonb, 'ARCHIVED', $3)`,
        [randomUUID(), rootWf, seedTask],
      )
      await c.query(
        `INSERT INTO managed_ticket_stage(
           id, task_id, stage, attempt, status, package_digest, baseline_commit, input_commit,
           input_digest, usage
         ) VALUES ($1, $2, 'execute', 1, 'SUCCEEDED', $3, $4, $4, $3, '{"tokens_in":500,"tokens_out":200,"cost_usd":0.25,"cost_basis":"billed"}'::jsonb)`,
        [randomUUID(), seedTask, PKG_DIGEST, BASE_SHA],
      )

      // 10 个子票分布于 rootWf（前 5）与 childWf（后 5）
      for (const [idx, tid] of raceTasks.entries()) {
        const targetWf = idx < 5 ? rootWf : childWf
        const ts = `2026-12-01T00:01:${String(idx).padStart(2, '0')}Z`
        await c.query(
          `INSERT INTO managed_ticket_task(
             id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
             worktree_path, current_stage, status, completion_target, attempts, max_attempts, updated_at
           ) VALUES ($1, $2, $3, $4, $4, $5, '/tmp/wt-race', 'execute', 'READY', 'branch_ready', 0, 10, $6)`,
          [tid, repoId, PKG_DIGEST, `R-${idx}`, BASE_SHA, ts],
        )
        await c.query(
          `INSERT INTO managed_workflow_node(
             id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
             depends_on, scope_paths, acceptance, status, ticket_task_id
           ) VALUES ($1, $2, 1, $3, $3, $3, 'S', '[]'::jsonb, '["*"]'::jsonb, '["ok"]'::jsonb, 'READY', $4)`,
          [randomUUID(), targetWf, `r-${idx}`, tid],
        )
      }

      // 独立兄弟工作流排在最后（时间戳最晚），当且仅当并发竞态超额暂缓时仍可被跨过认领！
      await c.query(
        `INSERT INTO managed_ticket_task(
           id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
           worktree_path, current_stage, status, completion_target, attempts, max_attempts, updated_at
         ) VALUES ($1, $2, $3, 'SIB-1', 'sibling', $4, '/tmp/wt-race', 'execute', 'READY', 'branch_ready', 0, 10, '2026-12-01T00:05:00Z')`,
        [siblingTask, repoId, PKG_DIGEST, BASE_SHA],
      )
      await c.query(
        `INSERT INTO managed_workflow_node(
           id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
           depends_on, scope_paths, acceptance, status, ticket_task_id
         ) VALUES ($1, $2, 1, 'sib', 'SIB-1', 'sibling', 'S', '[]'::jsonb, '["*"]'::jsonb, '["ok"]'::jsonb, 'READY', $3)`,
        [randomUUID(), siblingWf, siblingTask],
      )
    })

    const costCapPolicy = await publishHighAutonomyPolicy({
      projectId: repoId,
      owner: 'owner-alice',
      now,
      maxCostUsd: 1.0,
    })
    expect(costCapPolicy.ok).toBe(true)

    // 10 并发竞争同一根工作流家族：仅放行 3 单（3 * 0.25 + 0.25 = $1.00），第 4..10 个被暂缓并允许第 4 个并发认领兄弟任务
    const claims = await Promise.all(
      Array.from({ length: 10 }, () => claimManagedTicketTask(now, undefined, 300)),
    )
    const familyClaims = claims.filter((c) => c !== null && raceTasks.includes(c.task.id))
    const siblingClaims = claims.filter((c) => c?.task.id === siblingTask)
    expect(familyClaims).toHaveLength(3)
    expect(siblingClaims).toHaveLength(1)

    const duringUsage = await asRole('keel_control', (c) =>
      readRootWorkflowBudgetUsageInTx(c, { taskId: raceTasks[9] ?? seedTask, now }),
    )
    expect(duringUsage.knownCostUsd).toBe(0.25)
    expect(duringUsage.activeReservedCostUsd).toBe(0.75)
    expect(duringUsage.activeReservationCount).toBe(3)
    expect(Number((duringUsage.knownCostUsd + duringUsage.activeReservedCostUsd).toFixed(6))).toBe(
      1.0,
    )

    // 3 单完成各结算 $0.25 -> 累计刚好 $1.00，后续所有兄弟子票触及 OWNER_BUDGET_EXHAUSTED 并安全暂停
    for (const cItem of familyClaims) {
      if (cItem === null) continue
      const settled = await withManagedTicketClaim(cItem, async (c) => {
        await c.query(
          `INSERT INTO managed_ticket_stage(
             id, task_id, stage, attempt, status, package_digest, baseline_commit, input_commit,
             input_digest, usage
           ) VALUES ($1, $2, 'execute', $3, 'SUCCEEDED', $4, $5, $5, $4, '{"tokens_in":500,"tokens_out":200,"cost_usd":0.25,"cost_basis":"billed"}'::jsonb)`,
          [randomUUID(), cItem.task.id, cItem.attempt, PKG_DIGEST, BASE_SHA],
        )
        await c.query(
          `UPDATE managed_ticket_task SET status='DONE', lease_token=NULL, lease_until=NULL WHERE id=$1`,
          [cItem.task.id],
        )
      })
      expect(settled.ok).toBe(true)
    }

    const targetRemainingTask = raceTasks[8] ?? seedTask
    const nextFamilyClaim = await claimManagedTicketTask(now, targetRemainingTask)
    expect(nextFamilyClaim).toBeNull()
    const pausedAfterExactCap = (
      await asOwner((c) =>
        c.query<{ status: string; last_error: string | null }>(
          'SELECT status, last_error FROM managed_ticket_task WHERE id=$1',
          [targetRemainingTask],
        ),
      )
    ).rows[0]
    expect(pausedAfterExactCap?.status).toBe('PAUSED')
    expect(pausedAfterExactCap?.last_error).toContain('OWNER_BUDGET_EXHAUSTED:')

    // 单独验证 maxAttempts = 4 时 10 并发认领总尝试次数绝不突破 4
    const attRepoId = randomUUID()
    const attWf = randomUUID()
    const attTasks = Array.from({ length: 10 }, () => randomUUID())
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo(id, provider, remote_url, default_branch, issue_label, autonomy_preset)
         VALUES ($1, 'github', 'https://github.com/acme/keel-10-attempts.git', 'main', 'keel', 'high_autonomy')`,
        [attRepoId],
      )
      await c.query(
        `INSERT INTO managed_workflow(
           id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
           request, scope_paths, completion_target, status, current_graph_version
         ) VALUES ($1, $2, $3, $3, $4, '/tmp/wt-att', 'attempt race', '["*"]'::jsonb, 'branch_ready', 'READY', 1)`,
        [attWf, attRepoId, PKG_DIGEST, BASE_SHA],
      )
      await c.query(
        `INSERT INTO managed_workflow_graph(workflow_id, version, plan_digest, plan, status)
         VALUES ($1, 1, $2, '{}'::jsonb, 'COMMITTED')`,
        [attWf, PKG_DIGEST],
      )
      await c.query(
        `INSERT INTO managed_workflow_event(workflow_id, type, payload)
         VALUES ($1, 'ManagedWorkflowBound', '{}'::jsonb)`,
        [attWf],
      )
      for (const [idx, tid] of attTasks.entries()) {
        await c.query(
          `INSERT INTO managed_ticket_task(
             id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
             worktree_path, current_stage, status, completion_target, attempts, max_attempts
           ) VALUES ($1, $2, $3, $4, $4, $5, '/tmp/wt-att', 'execute', 'READY', 'branch_ready', 0, 10)`,
          [tid, attRepoId, PKG_DIGEST, `A-${idx}`, BASE_SHA],
        )
        await c.query(
          `INSERT INTO managed_workflow_node(
             id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
             depends_on, scope_paths, acceptance, status, ticket_task_id
           ) VALUES ($1, $2, 1, $3, $3, $3, 'S', '[]'::jsonb, '["*"]'::jsonb, '["ok"]'::jsonb, 'READY', $4)`,
          [randomUUID(), attWf, `a-${idx}`, tid],
        )
      }
    })
    const attPol = await publishHighAutonomyPolicy({
      projectId: attRepoId,
      owner: 'owner-alice',
      now,
      maxAttempts: 4,
    })
    expect(attPol.ok).toBe(true)
    const attClaims = await Promise.all(
      attTasks.map((tid) => claimManagedTicketTask(now, tid, 300)),
    )
    expect(attClaims.filter((c) => c !== null)).toHaveLength(4)
  })

  it('未知成本禁止记零；过期预留自动释放；带预算策略撤销、硬截止期及 conservative 负例均生效', async () => {
    const t0 = '2026-12-01T02:00:00.000Z'
    const repoId = randomUUID()
    const taskUnknown = randomUUID()
    const taskExpiredRes = randomUUID()
    const taskDeadline = randomUUID()
    const consRepoId = randomUUID()
    const consTaskId = randomUUID()

    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo(id, provider, remote_url, default_branch, issue_label, autonomy_preset)
         VALUES
         ($1, 'github', 'https://github.com/acme/keel-505-guards.git', 'main', 'keel', 'high_autonomy'),
         ($2, 'github', 'https://github.com/acme/keel-505-cons.git', 'main', 'keel', 'conservative')`,
        [repoId, consRepoId],
      )
      await c.query(`INSERT INTO managed_package(digest, body) VALUES ($1, '{}'::jsonb)`, [
        PKG_DIGEST,
      ])
      for (const [tid, slug, handoff] of [
        [taskUnknown, 'UNK-1', {}],
        [taskExpiredRes, 'EXP-1', {}],
        [taskDeadline, 'DDL-1', { owner_hard_deadline_at: '2026-12-01T02:05:00.000Z' }],
      ] as const) {
        await c.query(
          `INSERT INTO managed_ticket_task(
             id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
             worktree_path, current_stage, status, completion_target, attempts, max_attempts, handoff
           ) VALUES ($1, $2, $3, $4, $4, $5, '/tmp/wt-505-g', 'execute', 'READY', 'branch_ready', 0, 5, $6::jsonb)`,
          [tid, repoId, PKG_DIGEST, slug, BASE_SHA, JSON.stringify(handoff)],
        )
      }
      // taskUnknown 有已终结阶段 cost_usd: null 且未配置 max_tokens => 不得当成 $0 放行
      await c.query(
        `INSERT INTO managed_ticket_stage(
           id, task_id, stage, attempt, status, package_digest, baseline_commit, input_commit,
           input_digest, usage
         ) VALUES ($1, $2, 'execute', 1, 'SUCCEEDED', $3, $4, $4, $3, '{"tokens_in":100,"tokens_out":50,"cost_usd":null,"cost_basis":"unavailable"}'::jsonb)`,
        [randomUUID(), taskUnknown, PKG_DIGEST, BASE_SHA],
      )
      // conservative 负例：切片耗尽且未配置显式策略，依然进入 FAILED
      await c.query(
        `INSERT INTO managed_ticket_task(
           id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
           worktree_path, current_stage, status, completion_target, attempts, max_attempts
         ) VALUES ($1, $2, $3, 'CONS-1', 'conservative slice', $4, '/tmp/wt-505-c', 'execute', 'READY', 'branch_ready', 3, 3)`,
        [consTaskId, consRepoId, PKG_DIGEST, BASE_SHA],
      )
    })

    // 1. Conservative 模式保持原切片 FAILED 行为
    expect(await claimManagedTicketTask(t0, consTaskId)).toBeNull()
    const consRow = (
      await asOwner((c) =>
        c.query<{ status: string }>('SELECT status FROM managed_ticket_task WHERE id=$1', [
          consTaskId,
        ]),
      )
    ).rows[0]
    expect(consRow?.status).toBe('FAILED')

    // 2. 配置 maxCostUsd=1.00 但不配 maxTokens：成本未知任务必须阻断，不能将未知用量记为零
    const costOnlyPol = await publishHighAutonomyPolicy({
      projectId: repoId,
      owner: 'owner-alice',
      now: t0,
      maxCostUsd: 1.0,
    })
    expect(costOnlyPol.ok).toBe(true)
    if (!costOnlyPol.ok) return
    expect(await claimManagedTicketTask(t0, taskUnknown)).toBeNull()
    const unkPaused = (
      await asOwner((c) =>
        c.query<{ status: string; last_error: string | null }>(
          'SELECT status, last_error FROM managed_ticket_task WHERE id=$1',
          [taskUnknown],
        ),
      )
    ).rows[0]
    expect(unkPaused?.status).toBe('PAUSED')
    expect(unkPaused?.last_error).toContain('OWNER_BUDGET_EXHAUSTED:')

    // 3. 过期预留自动释放：写入一条 10s 过期的预留后再推进时钟 30s，新预留可成功释放旧占用
    await asRole('keel_control', async (c) => {
      const resv = await reserveRootDispatchBudgetInTx(c, {
        taskId: taskExpiredRes,
        repoId,
        consumer: 'tianwen_decision',
        leaseToken: 'stale-lease-token',
        leaseSeconds: 10,
        now: t0,
        defaultCostHoldUsd: 1.0,
      })
      expect(resv.kind).toBe('reserved')
      if (resv.kind === 'reserved') {
        const beforeExp = await readRootWorkflowBudgetUsageInTx(c, {
          taskId: taskExpiredRes,
          now: t0,
        })
        expect(beforeExp.activeReservationCount).toBe(1)
        const afterExpIso = '2026-12-01T02:00:30.000Z'
        const afterExp = await readRootWorkflowBudgetUsageInTx(c, {
          taskId: taskExpiredRes,
          now: afterExpIso,
        })
        expect(afterExp.activeReservationCount).toBe(0)
        expect(afterExp.expiredReservationCount).toBe(1)
        await settleRootDispatchBudgetInTx(c, {
          reservationId: resv.reservationId,
          taskId: taskExpiredRes,
          outcome: 'test_cleanup',
          settledAt: afterExpIso,
        })
      }
    })

    // 4. 显式 owner_hard_deadline_at 到期立即拦停
    const afterDeadline = '2026-12-01T02:06:00.000Z'
    expect(await claimManagedTicketTask(afterDeadline, taskDeadline)).toBeNull()
    const ddlRow = (
      await asOwner((c) =>
        c.query<{ status: string; last_error: string | null }>(
          'SELECT status, last_error FROM managed_ticket_task WHERE id=$1',
          [taskDeadline],
        ),
      )
    ).rows[0]
    expect(ddlRow?.status).toBe('PAUSED')
    expect(ddlRow?.last_error).toContain('OWNER_BUDGET_EXHAUSTED:')

    // 5. 撤销带预算的委托策略：既不能把因超限暂停的 taskUnknown 误当“无上限”自动唤醒，也不能再派发 taskExpiredRes
    const revoked = await revokeDelegationPolicy(
      costOnlyPol.value.id,
      'owner-alice',
      'revoke budgeted policy',
      '2026-12-01T02:02:00.000Z',
    )
    expect(revoked.ok).toBe(true)
    expect(await claimManagedTicketTask('2026-12-01T02:02:01.000Z', taskUnknown)).toBeNull()
    expect(await claimManagedTicketTask('2026-12-01T02:02:01.000Z', taskExpiredRes)).toBeNull()
    const postRevokeRows = await asOwner((c) =>
      c.query<{ id: string; status: string }>(
        'SELECT id, status FROM managed_ticket_task WHERE id = ANY($1::uuid[])',
        [[taskUnknown, taskExpiredRes]],
      ),
    )
    for (const r of postRevokeRows.rows) {
      expect(r.status).toBe('PAUSED')
    }
  })
})
