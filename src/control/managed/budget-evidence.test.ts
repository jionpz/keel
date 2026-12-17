/**
 * 预算核算一致性 PG16 集成测试（#394 切片 C）：
 * 验证 readTaskBudgetUsage 对已终结且 usage 为 {} 的阶段行标记不可观测（null），
 * 而对 RUNNING / REUSED 阶段的空 {} 保持豁免。
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeError } from '../../contracts/errors.js'
import type { ManagedTicketStageRunner } from '../../contracts/managed.js'
import { ZERO_USAGE } from '../../contracts/types.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import type { DecisionRequest, TianwenDecision, TianwenProposal } from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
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
import { resumeManagedTicket } from './ticket-control.js'
import {
  createManagedTicketTask,
  getManagedTicket,
  type ManagedTicketWorker,
  tickManagedTicket,
} from './ticket-runtime.js'
import { claimManagedTicketTask, withManagedTicketClaim } from './ticket-store.js'
import { diffDigest } from './ticket-workspace.js'
import {
  commitManagedWorkflowPlan,
  createManagedWorkflow,
  getManagedWorkflowProjection,
  type ManagedWorkflowWorker,
  retryManagedWorkflow,
  tickManagedWorkflow,
} from './workflow-runtime.js'
import { claimManagedWorkflow } from './workflow-store.js'

vi.setConfig({ testTimeout: 30_000 })

const execFileAsync = promisify(execFile)

async function runGit537(cwd: string, ...args: string[]): Promise<string> {
  const result = await execFileAsync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
  })
  return result.stdout.trim()
}

async function commitGitFile537(cwd: string, path: string, body: string): Promise<string> {
  await mkdir(dirname(join(cwd, path)), { recursive: true })
  await writeFile(join(cwd, path), body)
  await runGit537(cwd, 'add', path)
  await runGit537(cwd, 'commit', '-m', `update ${path}`)
  return runGit537(cwd, 'rev-parse', 'HEAD')
}

const TEST_TOOLS_537 = [
  'read',
  'grep',
  'find',
  'ls',
  'edit',
  'write',
  'bash',
  'Agent',
  'web_search',
  'fetch_content',
]

function buildHappyWorker537(): ManagedTicketWorker {
  return {
    harness: 'pi',
    toolInventory: TEST_TOOLS_537,
    run: async (input) => {
      if (input.stage === 'execute') {
        const safe = input.package.ticket.id.replace(/[^A-Za-z0-9._-]/g, '-')
        const commit = await commitGitFile537(input.workspace_path, `src/${safe}.txt`, `${safe}\n`)
        return {
          ok: true as const,
          value: {
            output: {
              schema_version: '1.0',
              stage: 'execute',
              status: 'completed',
              summary: 'execute completed',
              commit,
              worktree_head: commit,
            },
            usage: { tokens_in: 120, tokens_out: 30, cost_usd: 0.02, cost_basis: 'billed' },
          },
        }
      }
      const current = await runGit537(input.workspace_path, 'rev-parse', 'HEAD')
      if (input.stage === 'verify') {
        return {
          ok: true as const,
          value: {
            output: {
              schema_version: '1.0',
              stage: 'verify',
              status: 'completed',
              summary: 'verify completed',
              worktree_head: current,
              checks: [
                {
                  command: 'git status --porcelain',
                  exit_code: 0,
                  passed: true,
                  output_digest: sha256Text('clean'),
                  output_excerpt: 'clean',
                },
              ],
            },
            usage: ZERO_USAGE,
          },
        }
      }
      if (input.stage === 'review') {
        const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
        if (!digest.ok) throw new Error(digest.error.detail)
        return {
          ok: true as const,
          value: {
            output: {
              schema_version: '1.0',
              stage: 'review',
              status: 'completed',
              summary: 'review completed',
              review: {
                reviewed_commit: current,
                diff_digest: digest.value,
                findings: [],
              },
            },
            usage: ZERO_USAGE,
          },
        }
      }
      const branch = await runGit537(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
      return {
        ok: true as const,
        value: {
          output: {
            schema_version: '1.0',
            stage: 'land',
            status: 'completed',
            summary: 'land completed',
            land: {
              branch,
              commit: current,
              action_intent: {
                kind: 'push_and_pr',
                remote: 'origin',
                pr_title: `ticket ${input.package.ticket.id}`,
                pr_body: '537 fixture',
              },
            },
            requested_action: {
              action: 'push fixture branch to origin and open a pull request',
              reason: 'branch_ready test completion',
            },
          },
          usage: ZERO_USAGE,
        },
      }
    },
  }
}

async function seedGitTicketFor537(options: {
  readonly ticketId: string
  readonly maxAttempts?: number
  readonly withWorkflow?: boolean
  readonly importPlan?: boolean
}): Promise<{
  base: string
  repoDir: string
  repoId: string
  taskId: string
  workflowId?: string
  headSha: string
  pkgDigest: string
}> {
  const base = await mkdtemp(join(tmpdir(), 'keel-537-'))
  const repoDir = join(base, 'repo')
  await runGit537(base, 'init', '-b', 'main', repoDir)
  await runGit537(repoDir, 'config', 'user.name', 'Keel Test')
  await runGit537(repoDir, 'config', 'user.email', 'keel@example.test')
  await mkdir(join(repoDir, 'src'), { recursive: true })
  await writeFile(join(repoDir, 'src', 'README.md'), '# fixture\n')
  await runGit537(repoDir, 'add', '-A')
  await runGit537(repoDir, 'commit', '-m', 'initial')
  const headSha = await runGit537(repoDir, 'rev-parse', 'HEAD')

  const repoId = randomUUID()
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(id, provider, remote_url, default_branch, local_path, autonomy_preset)
       VALUES($1, 'local', $2, 'main', $3, 'high_autonomy')`,
      [repoId, `file://${repoDir}`, repoDir],
    ),
  )

  if (options.withWorkflow === true) {
    const worktreeRoot = join(base, 'worktrees')
    const routePackagePath = join(base, 'route-package.json')
    await writeFile(
      routePackagePath,
      JSON.stringify(fixtureRoutePackage({ completionTarget: 'branch_ready' })),
    )
    const createdWf = await createManagedWorkflow(
      repoId,
      routePackagePath,
      '[Epic] deliver 537 fixture',
      {
        scopePaths: ['src'],
        worktreeRoot,
      },
    )
    if (!createdWf.ok) throw new Error(createdWf.error.detail)
    if (options.importPlan !== false) {
      const committed = await commitManagedWorkflowPlan(createdWf.value, fixtureRoutePlan('S', 1))
      if (!committed.ok) throw new Error(committed.error.detail)
      const wfRow = await asRole('keel_control', (c) =>
        c.query<{ id: string }>('SELECT id FROM managed_workflow WHERE id=$1', [createdWf.value]),
      )
      expect(wfRow.rowCount).toBe(1)
      // 物化单节点以便同时覆盖 workflow-level 与 ticket-level 预算恢复
      const happy = buildHappyWorker537()
      const mat = await tickManagedWorkflow(happy, createdWf.value, { inlineTicket: false })
      if (!mat.ok) throw new Error(mat.error.detail)
      const nodeRow = (
        await asRole('keel_control', (c) =>
          c.query<{ ticket_task_id: string; base_commit: string; package_digest: string }>(
            `SELECT n.ticket_task_id, t.baseline_commit AS base_commit, t.package_digest
             FROM managed_workflow_node n
             JOIN managed_ticket_task t ON t.id = n.ticket_task_id
             WHERE n.workflow_id=$1 AND n.graph_version=1 LIMIT 1`,
            [createdWf.value],
          ),
        )
      ).rows[0]
      if (nodeRow === undefined) throw new Error('expected materialized workflow node')
      if (options.maxAttempts !== undefined) {
        await asOwner((c) =>
          c.query('UPDATE managed_ticket_task SET max_attempts=$2 WHERE id=$1', [
            nodeRow.ticket_task_id,
            options.maxAttempts,
          ]),
        )
      }
      return {
        base,
        repoDir,
        repoId,
        taskId: nodeRow.ticket_task_id,
        workflowId: createdWf.value,
        headSha: nodeRow.base_commit,
        pkgDigest: nodeRow.package_digest,
      }
    }
    return {
      base,
      repoDir,
      repoId,
      taskId: '',
      workflowId: createdWf.value,
      headSha,
      pkgDigest: PKG_DIGEST,
    }
  }

  await runGit537(repoDir, 'checkout', '-b', `ai/${options.ticketId.toLowerCase()}`)
  const packagePath = join(base, 'ticket-package.json')
  const pkg = fixtureTicketPackage({
    ticketId: options.ticketId,
    completionTarget: 'branch_ready',
  })
  await writeFile(packagePath, JSON.stringify(pkg))
  const created = await createManagedTicketTask(repoId, packagePath, repoDir)
  if (!created.ok) throw new Error(created.error.detail)
  if (options.maxAttempts !== undefined) {
    await asOwner((c) =>
      c.query('UPDATE managed_ticket_task SET max_attempts=$2 WHERE id=$1', [
        created.value,
        options.maxAttempts,
      ]),
    )
  }
  return {
    base,
    repoDir,
    repoId,
    taskId: created.value,
    headSha,
    pkgDigest: pkg.content_digest,
  }
}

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

    const settledUsage = await asRole('keel_control', (c) =>
      readRootWorkflowBudgetUsageInTx(c, { taskId: seedTask, now }),
    )
    expect(settledUsage).toMatchObject({
      knownCostUsd: 1,
      activeReservedCostUsd: 0,
      activeReservationCount: 0,
    })

    const admitted = new Set(familyClaims.map((claim) => claim?.task.id))
    expect(admitted.size).toBe(3)
    const remaining = raceTasks.filter((id) => !admitted.has(id))
    expect(remaining).toHaveLength(7)
    const readRemaining = async () =>
      (
        await asOwner((c) =>
          c.query<{ id: string; status: string; attempts: number; last_error: string | null }>(
            'SELECT id, status, attempts, last_error FROM managed_ticket_task WHERE id=ANY($1::uuid[]) ORDER BY id',
            [remaining],
          ),
        )
      ).rows
    const ready = await readRemaining()
    expect(ready.map((task) => task.id)).toEqual([...remaining].sort())
    for (const task of ready) {
      expect(task).toMatchObject({ status: 'READY', attempts: 0 })
      expect(await claimManagedTicketTask(now, task.id)).toBeNull()
    }
    const paused = await readRemaining()
    expect(paused.map((task) => task.id)).toEqual([...remaining].sort())
    for (const task of paused) {
      expect(task).toMatchObject({ status: 'PAUSED', attempts: 0 })
      expect(task.last_error).toContain('OWNER_BUDGET_EXHAUSTED:')
    }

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

describe('#537 瞬态未接纳不扣业务尝试、最后一格先结算、retry 与自动唤醒', () => {
  it('显式 max_attempts=6，23 次已证实未接纳 429 后恢复成功，最后一格先结算且 4 类负例不越权', async () => {
    const tBase = Date.parse('2026-12-01T08:00:00.000Z')
    const dirsToCleanup: string[] = []
    try {
      // 1) 正例：显式 max_attempts=6，连续 23 次零执行 429 后第 24 次完成 4 阶段直到 DONE，0 人工决策
      const fixA = await seedGitTicketFor537({ ticketId: 'S537-23X', maxAttempts: 6 })
      dirsToCleanup.push(fixA.base)
      await publishHighAutonomyPolicy({
        projectId: fixA.repoId,
        owner: 'owner-alice',
        now: new Date(tBase).toISOString(),
        maxAttempts: 6,
      })

      let clockMs = tBase
      let executeCalls = 0
      const happy = buildHappyWorker537()
      const recoveryWorker: ManagedTicketWorker = {
        ...happy,
        run: async (input: Parameters<ManagedTicketStageRunner>[0]) => {
          if (input.stage === 'execute') {
            executeCalls += 1
            if (executeCalls <= 23) {
              return {
                ok: false as const,
                error: makeError(
                  'HARNESS_UNAVAILABLE',
                  'HTTP 429 rate limit exceeded, Retry-After: 5',
                ),
                usage: ZERO_USAGE,
              }
            }
          }
          return happy.run(input)
        },
      }

      for (let i = 0; i < 32; i += 1) {
        const res = await tickManagedTicket(recoveryWorker, fixA.taskId, {
          now: new Date(clockMs).toISOString(),
        })
        expect(res.ok).toBe(true)
        if (res.ok && res.value?.status === 'DONE') break
        clockMs += 360_000
      }

      const taskA = await getManagedTicket(fixA.taskId)
      expect(taskA.ok ? taskA.value : null).toMatchObject({ status: 'DONE', last_error: null })
      expect(taskA.ok && taskA.value.status).toBe('DONE')
      expect(executeCalls).toBe(24)
      expect(taskA.ok ? taskA.value.attempts : 0).toBe(24)
      await asRole('keel_control', async (c) => {
        const usage = await readRootWorkflowBudgetUsageInTx(c, { taskId: fixA.taskId })
        expect(usage.rawAttempts).toBe(24)
        expect(usage.exemptedAttempts).toBe(23)
        expect(usage.knownAttempts).toBe(1)
        const decisions = await c.query(
          'SELECT id FROM managed_decision_request WHERE managed_ticket_task_id=$1',
          [fixA.taskId],
        )
        expect(decisions.rowCount).toBe(0)
      })

      // 2) 最后一格对照（5/6 已结算真实尝试）：
      // 2a) 第 6 格遇已证实未接纳 429 -> 先结算豁免再判门禁，退避后第 7 次（第 6 个有效槽）仍能恢复推进
      const seedFiveRealAttempts = async (taskId: string, pkgDigest: string, headSha: string) => {
        await asOwner(async (c) => {
          await c.query('UPDATE managed_ticket_task SET attempts=5, max_attempts=6 WHERE id=$1', [
            taskId,
          ])
          for (let att = 1; att <= 5; att += 1) {
            await c.query(
              `INSERT INTO managed_ticket_stage(
                 id, task_id, stage, attempt, status, error, package_digest, baseline_commit,
                 input_commit, input_digest, usage
               ) VALUES ($1, $2, 'execute', $3, 'FAILED', 'RUN_TIMEOUT', $4, $5, $5, $4,
                 '{"tokens_in":10,"tokens_out":5,"cost_usd":0.01,"cost_basis":"billed"}'::jsonb)`,
              [randomUUID(), taskId, att, pkgDigest, headSha],
            )
          }
        })
      }

      const lastSlotPass = await seedGitTicketFor537({ ticketId: 'S537-L6-PASS', maxAttempts: 6 })
      dirsToCleanup.push(lastSlotPass.base)
      await publishHighAutonomyPolicy({
        projectId: lastSlotPass.repoId,
        owner: 'owner-alice',
        now: new Date(tBase).toISOString(),
        maxAttempts: 6,
      })
      await seedFiveRealAttempts(lastSlotPass.taskId, lastSlotPass.pkgDigest, lastSlotPass.headSha)

      let slot6PassCalls = 0
      const slot6PassWorker: ManagedTicketWorker = {
        ...happy,
        run: async (input) => {
          slot6PassCalls += 1
          if (slot6PassCalls === 1) {
            return {
              ok: false as const,
              error: makeError(
                'HARNESS_UNAVAILABLE',
                'HTTP 429 rate limit exceeded, Retry-After: 5',
              ),
              usage: ZERO_USAGE,
            }
          }
          return happy.run(input)
        },
      }
      const firstTrySlot6 = await tickManagedTicket(slot6PassWorker, lastSlotPass.taskId, {
        now: '2026-12-01T08:10:00.000Z',
      })
      expect(firstTrySlot6).toMatchObject({
        ok: true,
        value: { status: 'READY', stage: 'execute' },
      })
      const secondTrySlot7 = await tickManagedTicket(slot6PassWorker, lastSlotPass.taskId, {
        now: '2026-12-01T08:16:00.000Z',
      })
      expect(secondTrySlot7).toMatchObject({
        ok: true,
        value: { status: 'DONE', stage: 'land' },
      })
      const slot6Proj = await getManagedTicket(lastSlotPass.taskId)
      expect(slot6Proj.ok && slot6Proj.value.current_stage).toBe('land')

      // 2b) 最后一格 4 类负例 + 6 次真实执行耗尽后第 7 次不可继续：
      //     (1) 真实业务失败 RUN_TIMEOUT
      //     (2) 通用 HARNESS_UNAVAILABLE: worker socket closed
      //     (3) 带未提交工作区修改后才报 429
      //     (4) 有 tool call 或正 token 消耗后才报 429
      const negCases: Array<{
        readonly tag: string
        readonly setup: (input: Parameters<ManagedTicketStageRunner>[0]) => Promise<{
          error: ReturnType<typeof makeError>
          usage:
            | typeof ZERO_USAGE
            | { tokens_in: number; tokens_out: number; cost_usd: number; cost_basis: 'billed' }
          provenance?: {
            turn_observation: {
              tool_call_count: number
              edit_or_write_count: number
              read_files: Array<{ readonly path: string; readonly range?: string }>
              command_categories: string[]
              degraded_after_progress: boolean
            }
          }
        }>
      }> = [
        {
          tag: 'NEG-REAL',
          setup: async () => ({ error: makeError('RUN_TIMEOUT', 'timed out'), usage: ZERO_USAGE }),
        },
        {
          tag: 'NEG-GENERIC',
          setup: async () => ({
            error: makeError('HARNESS_UNAVAILABLE', 'worker socket closed'),
            usage: ZERO_USAGE,
          }),
        },
        {
          tag: 'NEG-DIRTY',
          setup: async (input) => {
            await writeFile(join(input.workspace_path, 'dirty.txt'), 'mutated\n')
            return {
              error: makeError(
                'HARNESS_UNAVAILABLE',
                'HTTP 429 rate limit exceeded, Retry-After: 5',
              ),
              usage: ZERO_USAGE,
            }
          },
        },
        {
          tag: 'NEG-TOKENS',
          setup: async () => ({
            error: makeError('HARNESS_UNAVAILABLE', 'HTTP 429 rate limit exceeded, Retry-After: 5'),
            usage: { tokens_in: 120, tokens_out: 15, cost_usd: 0.01, cost_basis: 'billed' },
            provenance: {
              turn_observation: {
                tool_call_count: 1,
                edit_or_write_count: 0,
                read_files: [{ path: 'src/README.md', range: '1-10' }],
                command_categories: [],
                degraded_after_progress: false,
              },
            },
          }),
        },
      ]

      for (const neg of negCases) {
        const negFix = await seedGitTicketFor537({ ticketId: `S537-${neg.tag}`, maxAttempts: 6 })
        dirsToCleanup.push(negFix.base)
        await publishHighAutonomyPolicy({
          projectId: negFix.repoId,
          owner: 'owner-alice',
          now: '2026-12-01T08:00:00.000Z',
          maxAttempts: 6,
        })
        await seedFiveRealAttempts(negFix.taskId, negFix.pkgDigest, negFix.headSha)
        const negWorker: ManagedTicketWorker = {
          harness: 'pi',
          toolInventory: TEST_TOOLS_537,
          run: async (input) => {
            const built = await neg.setup(input)
            return {
              ok: false as const,
              error: built.error,
              usage: built.usage,
              ...(built.provenance === undefined ? {} : { provenance: built.provenance as never }),
            }
          },
        }
        const settled = await tickManagedTicket(negWorker, negFix.taskId, {
          now: '2026-12-01T08:10:00.000Z',
        })
        expect(settled).toMatchObject({ ok: true, value: { status: 'PAUSED', stage: 'execute' } })
        const pausedTask = await getManagedTicket(negFix.taskId)
        expect(pausedTask.ok && pausedTask.value.last_error).toContain('OWNER_BUDGET_EXHAUSTED:')
        expect(await claimManagedTicketTask('2026-12-01T08:12:00.000Z', negFix.taskId)).toBeNull()
      }

      // 2c) 尝试跑满 23 次真实执行（execute 提交 + verify 真实失败返工循环）在 max_attempts=6 下严格于第 6 次暂停，绝不越权执行到第 7..23 次
      const real23Fix = await seedGitTicketFor537({ ticketId: 'S537-23REAL', maxAttempts: 6 })
      dirsToCleanup.push(real23Fix.base)
      await publishHighAutonomyPolicy({
        projectId: real23Fix.repoId,
        owner: 'owner-alice',
        now: '2026-12-01T08:00:00.000Z',
        maxAttempts: 6,
      })
      let real23Calls = 0
      const real23Worker: ManagedTicketWorker = {
        harness: 'pi',
        toolInventory: TEST_TOOLS_537,
        run: async (input) => {
          if (input.stage === 'execute') {
            real23Calls += 1
            const commit = await commitGitFile537(
              input.workspace_path,
              `src/real-${real23Calls}.txt`,
              `try ${real23Calls}\n`,
            )
            return {
              ok: true as const,
              value: {
                output: {
                  schema_version: '1.0',
                  stage: 'execute',
                  status: 'completed',
                  summary: `real attempt ${real23Calls}`,
                  commit,
                  worktree_head: commit,
                },
                usage: { tokens_in: 50, tokens_out: 10, cost_usd: 0.01, cost_basis: 'billed' },
              },
            }
          }
          const current = await runGit537(input.workspace_path, 'rev-parse', 'HEAD')
          return {
            ok: true as const,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: `real verify failed #${real23Calls}`,
                worktree_head: current,
                checks: [
                  {
                    command: `pnpm test --case=${real23Calls}`,
                    exit_code: 1,
                    passed: false,
                    output_digest: sha256Text(`fail-${real23Calls}`),
                    output_excerpt: `fail-${real23Calls}`,
                  },
                ],
              },
              usage: { tokens_in: 50, tokens_out: 10, cost_usd: 0.01, cost_basis: 'billed' },
            },
          }
        },
      }
      let realClockMs = Date.parse('2026-12-01T09:00:00.000Z')
      for (let i = 0; i < 23; i += 1) {
        const res = await tickManagedTicket(real23Worker, real23Fix.taskId, {
          now: new Date(realClockMs).toISOString(),
        })
        expect(res.ok).toBe(true)
        if (res.ok && res.value === null) break
        realClockMs += 60_000
      }
      expect(real23Calls).toBeLessThanOrEqual(6)
      const real23Task = await getManagedTicket(real23Fix.taskId)
      expect(real23Task.ok && real23Task.value.status).toBe('PAUSED')
      expect(
        await claimManagedTicketTask(new Date(realClockMs).toISOString(), real23Fix.taskId),
      ).toBeNull()
    } finally {
      for (const dir of dirsToCleanup) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  })

  it('10 并发竞争、同 attempt 去重不双退、未知成本不记零、重置窗口禁提前重试及永久配置错误拦截', async () => {
    const now = '2026-12-01T10:00:00.000Z'
    const dirsToCleanup: string[] = []
    try {
      // 1) 10 并发 worker 竞争 maxAttempts=6 + 同 attempt 重复失败结算不双退 + owner lease expired 不豁免
      const repoRaceId = randomUUID()
      const wfRaceId = randomUUID()
      const raceTaskIds = Array.from({ length: 10 }, () => randomUUID())
      await asOwner(async (c) => {
        await c.query(
          `INSERT INTO repo(id, provider, remote_url, default_branch, issue_label, autonomy_preset)
           VALUES ($1, 'github', 'https://github.com/acme/keel-537-10race.git', 'main', 'keel', 'high_autonomy')`,
          [repoRaceId],
        )
        await c.query(`INSERT INTO managed_package(digest, body) VALUES ($1, '{}'::jsonb)`, [
          PKG_DIGEST,
        ])
        await c.query(
          `INSERT INTO managed_workflow(
             id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
             request, scope_paths, completion_target, status, current_graph_version
           ) VALUES ($1, $2, $3, $3, $4, '/tmp/wt-537-race', 'race 537', '["*"]'::jsonb, 'branch_ready', 'READY', 1)`,
          [wfRaceId, repoRaceId, PKG_DIGEST, BASE_SHA],
        )
        await c.query(
          `INSERT INTO managed_workflow_graph(workflow_id, version, plan_digest, plan, status)
           VALUES ($1, 1, $2, '{}'::jsonb, 'COMMITTED')`,
          [wfRaceId, PKG_DIGEST],
        )
        await c.query(
          `INSERT INTO managed_workflow_event(workflow_id, type, payload)
           VALUES ($1, 'ManagedWorkflowBound', '{}'::jsonb)`,
          [wfRaceId],
        )
        for (const [idx, tid] of raceTaskIds.entries()) {
          // task[0] 已有 2 次已证实未接纳 429（且 attempt 2 有 2 条重复 FAILED 行）+ 1 次真实 crash ('owner lease expired')
          // -> 原始 attempts=3，豁免去重后为 2，有效已用=1（剩 5 个槽位）；task[0] 与 task[1] 为历史样本或已 DONE
          const isSeedZero = idx === 0
          const isSeedDone = idx === 1
          await c.query(
            `INSERT INTO managed_ticket_task(
               id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
               worktree_path, current_stage, status, completion_target, attempts, max_attempts, updated_at
             ) VALUES ($1, $2, $3, $4, $4, $5, '/tmp/wt-537-race', 'execute', $6, 'branch_ready', $7, 10, $8)`,
            [
              tid,
              repoRaceId,
              PKG_DIGEST,
              `R537-${idx}`,
              BASE_SHA,
              isSeedDone ? 'DONE' : 'READY',
              isSeedZero ? 3 : 0,
              `2026-12-01T09:59:${String(idx).padStart(2, '0')}Z`,
            ],
          )
          await c.query(
            `INSERT INTO managed_workflow_node(
               id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
               depends_on, scope_paths, acceptance, status, ticket_task_id
             ) VALUES ($1, $2, 1, $3, $3, $3, 'S', '[]'::jsonb, '["*"]'::jsonb, '["ok"]'::jsonb, $4, $5)`,
            [randomUUID(), wfRaceId, `r537-${idx}`, isSeedDone ? 'ARCHIVED' : 'READY', tid],
          )
        }
        const seedTid = raceTaskIds[0]
        if (seedTid === undefined) throw new Error('missing seed task')
        const exemptSettlement = (att: number, sid: string) =>
          JSON.stringify({
            budget_settlement: {
              attempt: att,
              stage_id: sid,
              billable_attempt: false,
              exempt_reason: 'upstream_admission_rejected',
              verified_zero_execution: true,
            },
          })
        // attempt 1: owner lease expired (崩溃失联，不可豁免 -> 计 1 次有效尝试)
        await c.query(
          `INSERT INTO managed_ticket_stage(
             id, task_id, stage, attempt, status, error, package_digest, baseline_commit, input_commit, input_digest, usage
           ) VALUES ($1, $2, 'execute', 1, 'FAILED', 'owner lease expired', $3, $4, $4, $3, '{}'::jsonb)`,
          [randomUUID(), seedTid, PKG_DIGEST, BASE_SHA],
        )
        // attempt 2: 同一个 attempt=2 下插入 execute 与 verify 两条已证实未接纳 429 行，按 (task_id, attempt) 去重不得双退
        for (const stageName of ['execute', 'verify'] as const) {
          const sid = randomUUID()
          await c.query(
            `INSERT INTO managed_ticket_stage(
               id, task_id, stage, attempt, status, error, package_digest, baseline_commit, input_commit, input_digest, usage, evidence
             ) VALUES ($1, $2, $3, 2, 'FAILED', 'HARNESS_UNAVAILABLE', $4, $5, $5, $4, $6::jsonb, $7::jsonb)`,
            [
              sid,
              seedTid,
              stageName,
              PKG_DIGEST,
              BASE_SHA,
              JSON.stringify(ZERO_USAGE),
              exemptSettlement(2, sid),
            ],
          )
        }
        // attempt 3: 单条已证实未接纳 429
        const sid3 = randomUUID()
        await c.query(
          `INSERT INTO managed_ticket_stage(
             id, task_id, stage, attempt, status, error, package_digest, baseline_commit, input_commit, input_digest, usage, evidence
           ) VALUES ($1, $2, 'execute', 3, 'FAILED', 'HARNESS_UNAVAILABLE', $3, $4, $4, $3, $5::jsonb, $6::jsonb)`,
          [
            sid3,
            seedTid,
            PKG_DIGEST,
            BASE_SHA,
            JSON.stringify(ZERO_USAGE),
            exemptSettlement(3, sid3),
          ],
        )
      })

      await publishHighAutonomyPolicy({
        projectId: repoRaceId,
        owner: 'owner-alice',
        now,
        maxAttempts: 6,
      })

      await asRole('keel_control', async (c) => {
        const usageBefore = await readRootWorkflowBudgetUsageInTx(c, {
          workflowId: wfRaceId,
          now,
        })
        expect(usageBefore.rawAttempts).toBe(3)
        expect(usageBefore.exemptedAttempts).toBe(2)
        expect(usageBefore.knownAttempts).toBe(1)
      })

      // 10 并发认领（含对同一任务重叠认领与跨任务并发） -> 仅剩 5 个真实槽位，总有效尝试封顶为 6
      const raceClaims = await Promise.all(
        raceTaskIds
          .filter((_, idx) => idx !== 1)
          .flatMap((tid) => [claimManagedTicketTask(now, tid, 300)]),
      )
      // 第一个任务 + 4 个并发 = 5 个新增认领（总共 1 + 5 = 6）
      const extraClaim = await claimManagedTicketTask(now, raceTaskIds[9], 300)
      const wonClaims = raceClaims.filter((item) => item !== null)
      expect(wonClaims).toHaveLength(5)
      expect(extraClaim).toBeNull()

      await asRole('keel_control', async (c) => {
        const usageAfter = await readRootWorkflowBudgetUsageInTx(c, {
          workflowId: wfRaceId,
          now,
        })
        expect(usageAfter.knownAttempts + usageAfter.activeInFlightAttempts).toBe(6)
      })

      // 2) 未知成本/Token（通用 HARNESS_UNAVAILABLE 且 usage={}）：不得记为 0，在 maxCostUsd/maxTokens 下阻断
      const unobsRepoId = randomUUID()
      const unobsTaskId = randomUUID()
      await asOwner(async (c) => {
        await c.query(
          `INSERT INTO repo(id, provider, remote_url, default_branch, issue_label, autonomy_preset)
           VALUES ($1, 'github', 'https://github.com/acme/keel-537-unobs.git', 'main', 'keel', 'high_autonomy')`,
          [unobsRepoId],
        )
        await c.query(
          `INSERT INTO managed_ticket_task(
             id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
             worktree_path, current_stage, status, completion_target, attempts, max_attempts
           ) VALUES ($1, $2, $3, 'UNOBS-537', 'unobs', $4, '/tmp/wt-unobs', 'execute', 'READY', 'branch_ready', 1, 5)`,
          [unobsTaskId, unobsRepoId, PKG_DIGEST, BASE_SHA],
        )
        await c.query(
          `INSERT INTO managed_ticket_stage(
             id, task_id, stage, attempt, status, error, package_digest, baseline_commit, input_commit, input_digest, usage
           ) VALUES ($1, $2, 'execute', 1, 'FAILED', 'HARNESS_UNAVAILABLE', $3, $4, $4, $3, '{}'::jsonb)`,
          [randomUUID(), unobsTaskId, PKG_DIGEST, BASE_SHA],
        )
      })
      await publishHighAutonomyPolicy({
        projectId: unobsRepoId,
        owner: 'owner-alice',
        now,
        maxCostUsd: 2.0,
      })
      await asRole('keel_control', async (c) => {
        const u = await readRootWorkflowBudgetUsageInTx(c, { taskId: unobsTaskId, now })
        expect(u.hasUnobservableCost).toBe(true)
        expect(u.hasUnobservableTokens).toBe(true)
      })
      expect(await claimManagedTicketTask(now, unobsTaskId)).toBeNull()
      const pausedUnobs = await getManagedTicket(unobsTaskId)
      expect(pausedUnobs.ok && pausedUnobs.value.status).toBe('PAUSED')
      expect(pausedUnobs.ok ? pausedUnobs.value.last_error : '').toContain(
        'OWNER_BUDGET_EXHAUSTED:',
      )

      // 3) 重置时间窗保护：普通 claim 与 tickManagedWorkflow 内联调度在 reset_at 前绝不提前重试，过窗恢复
      const wfFix = await seedGitTicketFor537({
        ticketId: 'S537-WIN',
        maxAttempts: 6,
        withWorkflow: true,
      })
      dirsToCleanup.push(wfFix.base)
      expect(wfFix.workflowId).toBeDefined()
      if (wfFix.workflowId === undefined) throw new Error('missing workflowId')
      await publishHighAutonomyPolicy({
        projectId: wfFix.repoId,
        owner: 'owner-alice',
        now: '2026-12-01T10:00:00.000Z',
        maxAttempts: 6,
      })
      let windowCalls = 0
      const happy = buildHappyWorker537()
      const windowWorker: ManagedWorkflowWorker = {
        ...happy,
        run: async (input) => {
          windowCalls += 1
          if (windowCalls === 1) {
            return {
              ok: false as const,
              error: makeError(
                'HARNESS_UNAVAILABLE',
                'HTTP 429 quota exceeded, reset at 2026-12-01T10:15:00Z',
              ),
              usage: ZERO_USAGE,
            }
          }
          return happy.run(input)
        },
      }
      const wfFirst = await tickManagedWorkflow(windowWorker, wfFix.workflowId, {
        now: '2026-12-01T10:00:00.000Z',
      })
      expect(wfFirst.ok).toBe(true)
      expect(windowCalls).toBe(1)

      // 窗口未到：worker 直接 poll（含无指定 taskId 与 respectInfraBackoff=true）与 workflow 内联调度均不得触发 worker.run
      expect(await claimManagedTicketTask('2026-12-01T10:10:00.000Z')).toBeNull()
      expect(
        await claimManagedTicketTask('2026-12-01T10:10:00.000Z', wfFix.taskId, 300, {
          respectInfraBackoff: true,
        }),
      ).toBeNull()
      await tickManagedWorkflow(windowWorker, wfFix.workflowId, {
        now: '2026-12-01T10:10:00.000Z',
        inlineTicket: true,
      })
      expect(windowCalls).toBe(1)

      // 越过 reset 窗口（+5s 缓冲 = 10:15:05Z）后恢复派发
      await tickManagedWorkflow(windowWorker, wfFix.workflowId, {
        now: '2026-12-01T10:16:00.000Z',
        inlineTicket: true,
      })
      expect(windowCalls).toBe(4)

      // 4) 永久配置错误第 1 次即停 PAUSED，不写退避、不热循环
      const permFix = await seedGitTicketFor537({ ticketId: 'S537-PERM', maxAttempts: 6 })
      dirsToCleanup.push(permFix.base)
      await publishHighAutonomyPolicy({
        projectId: permFix.repoId,
        owner: 'owner-alice',
        now,
        maxAttempts: 6,
      })
      const permWorker: ManagedTicketWorker = {
        harness: 'pi',
        toolInventory: TEST_TOOLS_537,
        run: async () => ({
          ok: false as const,
          error: makeError(
            'HARNESS_UNAVAILABLE',
            '[claude-code:unrecognized_model] model foo invalid',
          ),
          usage: ZERO_USAGE,
        }),
      }
      const permRes = await tickManagedTicket(permWorker, permFix.taskId, { now })
      expect(permRes).toMatchObject({ ok: true, value: { status: 'PAUSED', stage: 'execute' } })
      const permTask = await getManagedTicket(permFix.taskId)
      expect(permTask.ok && permTask.value.handoff).not.toHaveProperty('infra_backoff')
      expect(permTask.ok && permTask.value.attempts).toBe(1)
    } finally {
      for (const dir of dirsToCleanup) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  })

  it('retry/resume 真耗尽阻断、内部切片区分、提高预算唤醒（含无图 ROUTING）及人工暂停/撤销保护与只读对账豁免', async () => {
    const now = '2026-12-01T12:00:00.000Z'
    const dirsToCleanup: string[] = []
    try {
      // 1) 无图 & 有图真耗尽 retry/resume 返回精确 CONFLICT，绝不制造 READY/ROUTING -> PAUSED 空转
      const graphedExhausted = await seedGitTicketFor537({
        ticketId: 'S537-EXH-G',
        maxAttempts: 2,
        withWorkflow: true,
      })
      dirsToCleanup.push(graphedExhausted.base)
      const graphlessExhausted = await seedGitTicketFor537({
        ticketId: 'S537-EXH-R',
        withWorkflow: true,
        importPlan: false,
      })
      dirsToCleanup.push(graphlessExhausted.base)

      expect(graphedExhausted.workflowId).toBeDefined()
      expect(graphlessExhausted.workflowId).toBeDefined()
      if (!graphedExhausted.workflowId || !graphlessExhausted.workflowId)
        throw new Error('missing wf')

      const polG = await publishHighAutonomyPolicy({
        projectId: graphedExhausted.repoId,
        owner: 'owner-alice',
        now,
        maxAttempts: 2,
      })
      const polR = await publishHighAutonomyPolicy({
        projectId: graphlessExhausted.repoId,
        owner: 'owner-alice',
        now,
        maxAttempts: 2,
      })
      expect(polG.ok && polR.ok).toBe(true)

      await asOwner(async (c) => {
        await c.query(
          `UPDATE managed_ticket_task SET status='PAUSED', attempts=2, max_attempts=2,
             last_error='OWNER_BUDGET_EXHAUSTED: attempts exhausted' WHERE id=$1`,
          [graphedExhausted.taskId],
        )
        for (const att of [1, 2]) {
          await c.query(
            `INSERT INTO managed_ticket_stage(
               id, task_id, stage, attempt, status, error, package_digest, baseline_commit,
               input_commit, input_digest, usage
             ) VALUES ($1, $2, 'execute', $3, 'FAILED', 'RUN_TIMEOUT', $4, $5, $5, $4, '{}'::jsonb)`,
            [
              randomUUID(),
              graphedExhausted.taskId,
              att,
              graphedExhausted.pkgDigest,
              graphedExhausted.headSha,
            ],
          )
        }
        await c.query(
          `UPDATE managed_workflow_node SET status='FAILED', last_error='OWNER_BUDGET_EXHAUSTED: attempts exhausted'
           WHERE workflow_id=$1 AND graph_version=1`,
          [graphedExhausted.workflowId],
        )
        await c.query(
          `UPDATE managed_workflow SET status='PAUSED', last_error='OWNER_BUDGET_EXHAUSTED: attempts exhausted'
           WHERE id=$1`,
          [graphedExhausted.workflowId],
        )

        // 无图 workflow：2 次 plan_backoff/dispatch 耗尽（通过两次消耗了 1 次/每次的有效记录或 ManagedWorkflowAttemptStarted）
        await c.query(
          `UPDATE managed_workflow SET status='PAUSED', attempts=2, max_attempts=2,
             last_error='OWNER_BUDGET_EXHAUSTED: plan attempts exhausted' WHERE id=$1`,
          [graphlessExhausted.workflowId],
        )
        for (const att of [1, 2]) {
          await c.query(
            `INSERT INTO managed_workflow_event(workflow_id, type, payload)
             VALUES ($1, 'ManagedWorkflowAttemptStarted', $2::jsonb)`,
            [graphlessExhausted.workflowId, JSON.stringify({ attempt: att, token: randomUUID() })],
          )
        }
      })

      const resumeBlocked = await resumeManagedTicket(graphedExhausted.taskId, now)
      expect(resumeBlocked).toMatchObject({ ok: false, error: { kind: 'CONFLICT' } })
      const retryGraphedBlocked = await retryManagedWorkflow(
        graphedExhausted.workflowId,
        undefined,
        {
          now,
        },
      )
      expect(retryGraphedBlocked).toMatchObject({ ok: false, error: { kind: 'CONFLICT' } })
      const retryGraphlessBlocked = await retryManagedWorkflow(
        graphlessExhausted.workflowId,
        undefined,
        { now },
      )
      expect(retryGraphlessBlocked).toMatchObject({ ok: false, error: { kind: 'CONFLICT' } })
      expect((await getManagedWorkflowProjection(graphlessExhausted.workflowId)).ok).toBe(true)

      const graphlessEventsBefore = await asRole('keel_control', (c) =>
        c.query(`SELECT count(*)::int AS cnt FROM managed_workflow_event WHERE workflow_id=$1`, [
          graphlessExhausted.workflowId,
        ]),
      )
      expect(graphlessEventsBefore.rows[0]?.cnt).toBeGreaterThanOrEqual(2)

      // 真耗尽下的只读 liveness 与 archiveOnly retry 不应被执行额度阻断
      const roLiv = await asRole('keel_control', (c) =>
        readTicketLivenessInTx(c, graphedExhausted.taskId, now),
      )
      expect(roLiv?.liveness_state).toBeDefined()

      const archiveOnlyFix = await seedGitTicketFor537({
        ticketId: 'S537-ARCH',
        maxAttempts: 2,
        withWorkflow: true,
      })
      dirsToCleanup.push(archiveOnlyFix.base)
      if (!archiveOnlyFix.workflowId) throw new Error('missing archive wf')
      await publishHighAutonomyPolicy({
        projectId: archiveOnlyFix.repoId,
        owner: 'owner-alice',
        now,
        maxAttempts: 2,
      })
      await asOwner(async (c) => {
        await c.query(
          `UPDATE managed_ticket_task SET status='DONE', attempts=2, max_attempts=2 WHERE id=$1`,
          [archiveOnlyFix.taskId],
        )
        for (const att of [1, 2]) {
          await c.query(
            `INSERT INTO managed_ticket_stage(
               id, task_id, stage, attempt, status, package_digest, baseline_commit, input_commit, input_digest, usage
             ) VALUES ($1, $2, 'land', $3, 'SUCCEEDED', $4, $5, $5, $4, '{}'::jsonb)`,
            [
              randomUUID(),
              archiveOnlyFix.taskId,
              att,
              archiveOnlyFix.pkgDigest,
              archiveOnlyFix.headSha,
            ],
          )
        }
        await c.query(
          `UPDATE managed_workflow_node SET status='FAILED', last_error='archive transient failure' WHERE workflow_id=$1`,
          [archiveOnlyFix.workflowId],
        )
        await c.query(
          `UPDATE managed_workflow SET status='PAUSED', last_error='archive transient failure' WHERE id=$1`,
          [archiveOnlyFix.workflowId],
        )
      })
      const archiveRetry = await retryManagedWorkflow(archiveOnlyFix.workflowId, undefined, { now })
      expect(archiveRetry).toMatchObject({ ok: true, value: { status: 'READY' } })

      // 2) 提高/取消委托策略预算后，有图 READY 与无图 ROUTING 自动唤醒；手动暂停保持 PAUSED
      const manualPausedFix = await seedGitTicketFor537({
        ticketId: 'S537-MANUAL',
        withWorkflow: true,
        importPlan: false,
      })
      dirsToCleanup.push(manualPausedFix.base)
      if (!manualPausedFix.workflowId) throw new Error('missing manual wf')
      await publishHighAutonomyPolicy({
        projectId: manualPausedFix.repoId,
        owner: 'owner-alice',
        now,
      })
      await asOwner((c) =>
        c.query(
          `UPDATE managed_workflow SET status='PAUSED', last_error='MANUALLY_PAUSED: operator hold' WHERE id=$1`,
          [manualPausedFix.workflowId],
        ),
      )

      // 上调 graphedExhausted & graphlessExhausted 预算上限到 10
      await publishHighAutonomyPolicy({
        projectId: graphedExhausted.repoId,
        owner: 'owner-alice',
        now: '2026-12-01T12:05:00.000Z',
        maxAttempts: 10,
      })
      await publishHighAutonomyPolicy({
        projectId: graphlessExhausted.repoId,
        owner: 'owner-alice',
        now: '2026-12-01T12:05:00.000Z',
        maxAttempts: 10,
      })

      // 内部切片 attempts=2, max_attempts=2 但 owner 硬上限 10 -> 显式 resumeManagedTicket 允许顺延切片并恢复！
      const resumedWithinOwnerCap = await resumeManagedTicket(
        graphedExhausted.taskId,
        '2026-12-01T12:05:01.000Z',
      )
      expect(resumedWithinOwnerCap).toMatchObject({ ok: true, value: { status: 'READY' } })
      const sliceExtendedTask = await getManagedTicket(graphedExhausted.taskId)
      expect(sliceExtendedTask.ok ? sliceExtendedTask.value.max_attempts : 0).toBeGreaterThan(2)

      // 无图 OWNER_BUDGET_EXHAUSTED: 在 claimManagedWorkflow 下自动唤醒至 ROUTING 并在当前 claim 进入 RUNNING
      const wokenGraphless = await claimManagedWorkflow(
        '2026-12-01T12:05:02.000Z',
        graphlessExhausted.workflowId,
      )
      expect(wokenGraphless).not.toBeNull()
      expect(wokenGraphless?.workflow.id).toBe(graphlessExhausted.workflowId)
      expect(wokenGraphless?.workflow.max_attempts).toBeGreaterThan(2)

      // 手动暂停工作流即使活跃委托无上限也不误唤醒
      expect(
        await claimManagedWorkflow('2026-12-01T12:05:03.000Z', manualPausedFix.workflowId),
      ).toBeNull()
      const manualProj = await getManagedWorkflowProjection(manualPausedFix.workflowId)
      expect(manualProj.ok && manualProj.value.workflow.status).toBe('PAUSED')

      // 3) 策略撤销后：无有效替代策略时 retry/resume 均返回 CONFLICT 且不会自动唤醒
      const revokedFix = await seedGitTicketFor537({ ticketId: 'S537-REVOKED', withWorkflow: true })
      dirsToCleanup.push(revokedFix.base)
      if (!revokedFix.workflowId) throw new Error('missing revoked wf')
      const revokedPol = await publishHighAutonomyPolicy({
        projectId: revokedFix.repoId,
        owner: 'owner-alice',
        now,
        maxAttempts: 10,
      })
      expect(revokedPol.ok).toBe(true)
      if (!revokedPol.ok) throw new Error(revokedPol.error.detail)
      await revokeDelegationPolicy(
        revokedPol.value.id,
        'owner-alice',
        'pause all delegation',
        '2026-12-01T12:06:00.000Z',
      )
      await asOwner(async (c) => {
        await c.query(
          `UPDATE managed_ticket_task SET status='PAUSED', last_error='OWNER_BUDGET_EXHAUSTED: revoked' WHERE id=$1`,
          [revokedFix.taskId],
        )
        await c.query(
          `UPDATE managed_workflow_node SET status='FAILED', last_error='OWNER_BUDGET_EXHAUSTED: revoked' WHERE workflow_id=$1`,
          [revokedFix.workflowId],
        )
        await c.query(
          `UPDATE managed_workflow SET status='PAUSED', last_error='OWNER_BUDGET_EXHAUSTED: revoked' WHERE id=$1`,
          [revokedFix.workflowId],
        )
      })
      expect(
        await resumeManagedTicket(revokedFix.taskId, '2026-12-01T12:06:01.000Z'),
      ).toMatchObject({ ok: false, error: { kind: 'CONFLICT' } })
      expect(
        await retryManagedWorkflow(revokedFix.workflowId, undefined, {
          now: '2026-12-01T12:06:01.000Z',
        }),
      ).toMatchObject({ ok: false, error: { kind: 'CONFLICT' } })
      expect(
        await claimManagedWorkflow('2026-12-01T12:06:02.000Z', revokedFix.workflowId),
      ).toBeNull()
    } finally {
      for (const dir of dirsToCleanup) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  })

  it('无图 ROUTING 规划失败对照：瞬态 429 免扣且不污染未知用量，永久配置与通用失败保留 attempts 并正确阻断', async () => {
    const now = '2026-12-01T13:00:00.000Z'
    const dirsToCleanup: string[] = []
    try {
      // 场景 A（正例）：显式 maxAttempts=2, maxCostUsd=2 下，连续两次 429 准入拒绝（ZERO_USAGE）
      // 走 plan_backoff 且不污染 hasUnobservableCost，越过退避窗后第 3 次规划成功进入 READY
      const fixPass = await seedGitTicketFor537({
        ticketId: 'S537-PLAN-429',
        withWorkflow: true,
        importPlan: false,
      })
      dirsToCleanup.push(fixPass.base)
      if (!fixPass.workflowId) throw new Error('missing wf')
      const fixPassWfId = fixPass.workflowId
      await publishHighAutonomyPolicy({
        projectId: fixPass.repoId,
        owner: 'owner-alice',
        now,
        maxAttempts: 2,
        maxCostUsd: 2.0,
      })
      let planPassCalls = 0
      const happy = buildHappyWorker537()
      const passPlanWorker: ManagedWorkflowWorker = {
        ...happy,
        plan: async () => {
          planPassCalls += 1
          if (planPassCalls <= 2) {
            return {
              ok: false,
              error: makeError(
                'HARNESS_UNAVAILABLE',
                'HTTP 429 rate limit exceeded, Retry-After: 5',
              ),
              usage: ZERO_USAGE,
            }
          }
          return {
            ok: true,
            value: {
              output: fixtureRoutePlan('S', 1),
              usage: { tokens_in: 80, tokens_out: 20, cost_usd: 0.01, cost_basis: 'billed' },
            },
          }
        },
      }
      const b1 = await tickManagedWorkflow(passPlanWorker, fixPass.workflowId, {
        now: '2026-12-01T13:00:00.000Z',
        inlineTicket: false,
      })
      expect(b1).toMatchObject({
        ok: true,
        value: { workflowId: fixPass.workflowId, status: 'ROUTING', action: 'plan_backoff' },
      })
      const b2 = await tickManagedWorkflow(passPlanWorker, fixPass.workflowId, {
        now: '2026-12-01T13:05:00.000Z',
        inlineTicket: false,
      })
      expect(b2).toMatchObject({
        ok: true,
        value: { workflowId: fixPass.workflowId, status: 'ROUTING', action: 'plan_backoff' },
      })
      await asRole('keel_control', async (c) => {
        const u = await readRootWorkflowBudgetUsageInTx(c, {
          workflowId: fixPassWfId,
          now: '2026-12-01T13:05:01.000Z',
        })
        expect(u.hasUnobservableCost).toBe(false)
        expect(u.hasUnobservableTokens).toBe(false)
        expect(u.knownAttempts).toBe(0)
        const ev = await c.query<{ settlement: unknown }>(
          `SELECT payload->'budgetSettlement' AS settlement
           FROM managed_workflow_event
           WHERE workflow_id=$1
             AND type='ManagedWorkflowStatusChanged'
             AND payload->>'action'='plan_backoff'
           ORDER BY seq DESC LIMIT 1`,
          [fixPass.workflowId],
        )
        expect(ev.rows[0]?.settlement).toMatchObject({
          billable_attempt: false,
          exempt_reason: 'upstream_admission_rejected',
          verified_zero_execution: true,
        })
      })
      const plannedOk = await tickManagedWorkflow(passPlanWorker, fixPass.workflowId, {
        now: '2026-12-01T13:10:00.000Z',
        inlineTicket: false,
      })
      expect(plannedOk).toMatchObject({
        ok: true,
        value: { workflowId: fixPass.workflowId, status: 'READY', action: 'planned' },
      })
      expect(planPassCalls).toBe(3)

      // 场景 B（负例 1）：无图 workflow 规划遇到永久配置错误立即 PAUSED，且 attempts === 1（不回退清零）
      const fixPerm = await seedGitTicketFor537({
        ticketId: 'S537-PLAN-PERM',
        withWorkflow: true,
        importPlan: false,
      })
      dirsToCleanup.push(fixPerm.base)
      if (!fixPerm.workflowId) throw new Error('missing perm wf')
      await publishHighAutonomyPolicy({
        projectId: fixPerm.repoId,
        owner: 'owner-alice',
        now,
        maxAttempts: 4,
      })
      const permPlanWorker: ManagedWorkflowWorker = {
        ...happy,
        plan: async () => ({
          ok: false,
          error: makeError(
            'HARNESS_UNAVAILABLE',
            '[claude-code:unrecognized_model] model foo invalid',
          ),
          usage: ZERO_USAGE,
        }),
      }
      const permPlanRes = await tickManagedWorkflow(permPlanWorker, fixPerm.workflowId, {
        now,
        inlineTicket: false,
      })
      expect(permPlanRes).toMatchObject({
        ok: true,
        value: { workflowId: fixPerm.workflowId, status: 'PAUSED', action: 'plan_failed' },
      })
      const permProj = await getManagedWorkflowProjection(fixPerm.workflowId)
      expect(permProj.ok && permProj.value.workflow.attempts).toBe(1)

      // 场景 B（负例 2）：显式 maxCostUsd=2 下通用 HARNESS_UNAVAILABLE（未知用量）不得豁免，
      // 直接因未知成本转 PAUSED (OWNER_BUDGET_EXHAUSTED) 且 attempts === 1
      const fixGeneric = await seedGitTicketFor537({
        ticketId: 'S537-PLAN-GEN',
        withWorkflow: true,
        importPlan: false,
      })
      dirsToCleanup.push(fixGeneric.base)
      if (!fixGeneric.workflowId) throw new Error('missing generic wf')
      await publishHighAutonomyPolicy({
        projectId: fixGeneric.repoId,
        owner: 'owner-alice',
        now,
        maxCostUsd: 2.0,
      })
      const genericPlanWorker: ManagedWorkflowWorker = {
        ...happy,
        plan: async () => ({
          ok: false,
          error: makeError('HARNESS_UNAVAILABLE', 'worker socket closed'),
          usage: ZERO_USAGE,
        }),
      }
      const genericPlanRes = await tickManagedWorkflow(genericPlanWorker, fixGeneric.workflowId, {
        now,
        inlineTicket: false,
      })
      expect(genericPlanRes).toMatchObject({
        ok: true,
        value: { workflowId: fixGeneric.workflowId, status: 'PAUSED', action: 'plan_failed' },
      })
      expect(genericPlanRes.ok && genericPlanRes.value?.error).toContain('OWNER_BUDGET_EXHAUSTED:')
      const genericProj = await getManagedWorkflowProjection(fixGeneric.workflowId)
      expect(genericProj.ok && genericProj.value.workflow.attempts).toBe(1)
    } finally {
      for (const dir of dirsToCleanup) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  })
})
