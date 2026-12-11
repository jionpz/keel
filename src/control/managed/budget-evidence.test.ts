/**
 * 预算核算一致性 PG16 集成测试（#394 切片 C）：
 * 验证 readTaskBudgetUsage 对已终结且 usage 为 {} 的阶段行标记不可观测（null），
 * 而对 RUNNING / REUSED 阶段的空 {} 保持豁免。
 */

import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import type { DecisionRequest, TianwenProposal } from '../../generated/managed.js'
import { authorizeAction } from './action-authorization.js'
import { buildHighAutonomyDelegationPolicy, publishHighAutonomyPolicy } from './autonomy-policy.js'
import { readRootWorkflowBudgetUsageInTx, readTaskBudgetUsage } from './budget-evidence.js'
import { acceptDecision } from './decision-acceptor.js'
import { decisionRequestDigest } from './decision-protocol.js'
import { publishDelegationPolicy } from './decision-store.js'
import { claimManagedTicketTask } from './ticket-store.js'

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
