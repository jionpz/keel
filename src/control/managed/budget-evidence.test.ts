/**
 * 预算核算一致性 PG16 集成测试（#394 切片 C）：
 * 验证 readTaskBudgetUsage 对已终结且 usage 为 {} 的阶段行标记不可观测（null），
 * 而对 RUNNING / REUSED 阶段的空 {} 保持豁免。
 */

import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { readTaskBudgetUsage } from './budget-evidence.js'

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

  it('仅上报精确 token 且 cost_usd=null 的订阅型 Harness 按保守上界折算成本，ZERO_USAGE 仍保持 null 阻断', async () => {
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
    expect(codexBudget).toEqual({ attempts: 1, tokens: 12000, cost_usd: 0.27 })

    const zeroBudget = await asRole('keel_control', (c) => readTaskBudgetUsage(c, zeroUsageTaskId))
    expect(zeroBudget).toEqual({ attempts: 1, tokens: null, cost_usd: null })
  })
})
