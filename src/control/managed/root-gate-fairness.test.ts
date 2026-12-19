/**
 * Step D2 回归测试（真实隔离 PG16）：
 * 1. `reconcilePausedRootVerificationWorkflowsInTx` 根门退避/存量暂停 SQL 下推消除 LIMIT 16 饥饿；
 * 2. `reconcileProactiveHotspotCoordination` 活跃热点仓与窄路径 SQL 下推消除跨仓/宽范围 LIMIT 32 饥饿；
 * 3. `tryReobserveDueHeadDriftCooldown` 跨网络回写时重新加锁并基于最新 DB `handoff` 合并且尊重人工暂停守卫。
 */

import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { afterAll, describe, expect, it } from 'vitest'
import { err, makeError } from '../../contracts/errors.js'
import type { ManagedTicketTask } from '../../contracts/managed.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { reconcileProactiveHotspotCoordination } from './adaptive-rescue-store.js'
import type { NonBusinessExitMetadata } from './escalation-policy.js'
import { tryReobserveDueHeadDriftCooldown } from './supervisor-paused-recovery.js'
import type { SelectedAnomalyCandidate } from './supervisor-scanner.js'
import { ticketEvent } from './ticket-store.js'
import { reconcilePausedRootVerificationWorkflowsInTx } from './workflow-root-verification.js'
import { workflowEvent } from './workflow-store.js'

const PKG_DIGEST = 'c'.repeat(64)
const CFG_DIGEST = 'd'.repeat(64)
const PLAN_DIGEST = 'e'.repeat(64)
const BASE_COMMIT = '1234567890abcdef1234567890abcdef12345678'

async function seedRepo(
  c: PoolClient,
  autonomyPreset: 'high_autonomy' | 'conservative',
): Promise<string> {
  const repoId = randomUUID()
  await c.query(
    `INSERT INTO repo (id, provider, remote_url, default_branch, issue_label, autonomy_preset)
     VALUES ($1, 'github', $2, 'main', 'keel', $3)`,
    [repoId, `https://github.com/acme/d2-${repoId.slice(0, 8)}.git`, autonomyPreset],
  )
  await c.query(
    `INSERT INTO managed_package (digest, body) VALUES ($1, '{}'::jsonb) ON CONFLICT (digest) DO NOTHING`,
    [PKG_DIGEST],
  )
  return repoId
}

async function seedArchivedPausedRootWorkflow(
  c: PoolClient,
  input: {
    readonly repoId: string
    readonly lastError: string
    readonly updatedAt: string
    readonly deferredRetryAt?: string
    readonly alreadyAutoResumedLegacy?: boolean
  },
): Promise<string> {
  const wfId = randomUUID()
  await c.query(
    `INSERT INTO managed_workflow (
       id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
       request, scope_paths, completion_target, status, current_graph_version,
       last_error, created_at, updated_at
     ) VALUES (
       $1, $2, $3, $4, $5, '/tmp/wt',
       'root gate fairness test', '["src"]'::jsonb, 'branch_ready', 'PAUSED', 1,
       $6, $7::timestamptz, $7::timestamptz
     )`,
    [wfId, input.repoId, PKG_DIGEST, CFG_DIGEST, BASE_COMMIT, input.lastError, input.updatedAt],
  )
  await c.query(
    `INSERT INTO managed_workflow_graph (workflow_id, version, plan_digest, plan, status)
     VALUES ($1, 1, $2, '{}'::jsonb, 'COMMITTED')`,
    [wfId, PLAN_DIGEST],
  )
  await c.query(
    `INSERT INTO managed_workflow_node (
       id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
       depends_on, scope_paths, acceptance, status, created_at, updated_at
     ) VALUES (
       $1, $2, 1, 'n1', 'T-1', 'done node', 'XS',
       '[]'::jsonb, '["src"]'::jsonb, '["ok"]'::jsonb, 'ARCHIVED', $3::timestamptz, $3::timestamptz
     )`,
    [randomUUID(), wfId, input.updatedAt],
  )
  if (input.deferredRetryAt !== undefined) {
    await workflowEvent(c, wfId, 'ManagedWorkflowRootVerificationDeferred', {
      graphVersion: 1,
      next_retry_at: input.deferredRetryAt,
    })
  }
  if (input.alreadyAutoResumedLegacy === true) {
    await workflowEvent(c, wfId, 'ManagedWorkflowRootGateAutoResumed', {
      graphVersion: 1,
      reason: 'legacy_root_delta_repair_limit_resumed',
    })
  }
  return wfId
}

async function seedWorkflowTicketNode(
  c: PoolClient,
  input: {
    readonly repoId: string
    readonly ticketStatus: 'READY' | 'RUNNING'
    readonly scopePaths: readonly string[]
    readonly createdAt: string
    readonly leaseUntil?: string
  },
): Promise<{ readonly workflowId: string; readonly taskId: string }> {
  const wfId = randomUUID()
  const taskId = randomUUID()
  const leaseToken = input.ticketStatus === 'RUNNING' ? randomUUID() : null
  await c.query(
    `INSERT INTO managed_workflow (
       id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
       request, scope_paths, completion_target, status, current_graph_version,
       created_at, updated_at
     ) VALUES (
       $1, $2, $3, $4, $5, '/tmp/wt',
       'hotspot fairness test', $6::jsonb, 'branch_ready', 'READY', 1,
       $7::timestamptz, $7::timestamptz
     )`,
    [
      wfId,
      input.repoId,
      PKG_DIGEST,
      CFG_DIGEST,
      BASE_COMMIT,
      JSON.stringify(input.scopePaths),
      input.createdAt,
    ],
  )
  await c.query(
    `INSERT INTO managed_workflow_graph (workflow_id, version, plan_digest, plan, status)
     VALUES ($1, 1, $2, '{}'::jsonb, 'COMMITTED')`,
    [wfId, PLAN_DIGEST],
  )
  await c.query(
    `INSERT INTO managed_ticket_task (
       id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
       worktree_path, current_stage, status, attempts, max_attempts,
       lease_token, lease_until, completion_target, created_at, updated_at
     ) VALUES (
       $1, $2, $3, $4, $4, $5,
       '/tmp/wt/node', 'execute', $6, 0, 5,
       $7, $8::timestamptz, 'branch_ready', $9::timestamptz, $9::timestamptz
     )`,
    [
      taskId,
      input.repoId,
      PKG_DIGEST,
      `T-${taskId.slice(0, 8)}`,
      BASE_COMMIT,
      input.ticketStatus,
      leaseToken,
      input.leaseUntil ?? null,
      input.createdAt,
    ],
  )
  await c.query(
    `INSERT INTO managed_workflow_node (
       id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
       depends_on, scope_paths, acceptance, status, ticket_task_id, created_at, updated_at
     ) VALUES (
       $1, $2, 1, 'n1', $3, $3, 'XS',
       '[]'::jsonb, $4::jsonb, '["ok"]'::jsonb, $5, $6, $7::timestamptz, $7::timestamptz
     )`,
    [
      randomUUID(),
      wfId,
      `T-${taskId.slice(0, 8)}`,
      JSON.stringify(input.scopePaths),
      input.ticketStatus,
      taskId,
      input.createdAt,
    ],
  )
  return { workflowId: wfId, taskId }
}

describe('Step D2 根门公平唤醒、跨仓热点协调防饥饿与 PAUSED 回写加固', () => {
  afterAll(async () => {
    await closePool()
  })

  it('reconcilePausedRootVerificationWorkflowsInTx：16 个仍在冷却的 ROOT_VERIFY_TRANSIENT 不会饿死第 17 个已到期根工作流', async () => {
    const now = '2026-12-07T00:30:00.000Z'
    const repoId = await asOwner((c) => seedRepo(c, 'high_autonomy'))
    let dueWfId = ''

    await asOwner(async (c) => {
      for (let i = 1; i <= 16; i++) {
        await seedArchivedPausedRootWorkflow(c, {
          repoId,
          lastError: 'ROOT_VERIFY_TRANSIENT: transient runner hiccup',
          updatedAt: `2026-12-07T00:00:${String(i).padStart(2, '0')}.000Z`,
          deferredRetryAt: '2026-12-07T01:00:00.000Z',
        })
      }
      dueWfId = await seedArchivedPausedRootWorkflow(c, {
        repoId,
        lastError: 'ROOT_VERIFY_TRANSIENT: transient runner hiccup',
        updatedAt: '2026-12-07T00:00:25.000Z',
        deferredRetryAt: '2026-12-07T00:20:00.000Z',
      })
    })

    const woke = await asRole('keel_control', (c) =>
      reconcilePausedRootVerificationWorkflowsInTx(c, now, { repoId }),
    )
    expect(woke).not.toBeNull()
    expect(woke?.workflowId).toBe(dueWfId)
    expect(woke?.status).toBe('READY')
    expect(woke?.action).toBe('root_verify_backoff_resumed')

    // 二次调用时前 16 条仍未到期，返回 null 且不误唤醒
    const second = await asRole('keel_control', (c) =>
      reconcilePausedRootVerificationWorkflowsInTx(c, now, { repoId }),
    )
    expect(second).toBeNull()
  })

  it('reconcilePausedRootVerificationWorkflowsInTx：16 个保守或已自动恢复的 ROOT_DELTA_REPAIR_LIMIT 不会饿死第 17 个高自治待唤醒根工作流', async () => {
    const now = '2026-12-07T00:30:00.000Z'
    const conservativeRepoId = await asOwner((c) => seedRepo(c, 'conservative'))
    const highRepoId = await asOwner((c) => seedRepo(c, 'high_autonomy'))
    let eligibleWfId = ''

    await asOwner(async (c) => {
      // 8 个 conservative + 8 个已自动恢复的 high_autonomy 占据前 16 位
      for (let i = 1; i <= 8; i++) {
        await seedArchivedPausedRootWorkflow(c, {
          repoId: conservativeRepoId,
          lastError: 'ROOT_DELTA_REPAIR_LIMIT: legacy cap',
          updatedAt: `2026-12-07T00:00:${String(i).padStart(2, '0')}.000Z`,
        })
      }
      for (let i = 9; i <= 16; i++) {
        await seedArchivedPausedRootWorkflow(c, {
          repoId: highRepoId,
          lastError: 'ROOT_DELTA_REPAIR_LIMIT: legacy cap',
          updatedAt: `2026-12-07T00:00:${String(i).padStart(2, '0')}.000Z`,
          alreadyAutoResumedLegacy: true,
        })
      }
      eligibleWfId = await seedArchivedPausedRootWorkflow(c, {
        repoId: highRepoId,
        lastError: 'ROOT_DELTA_REPAIR_LIMIT: legacy cap',
        updatedAt: '2026-12-07T00:00:25.000Z',
      })
    })

    const woke = await asRole('keel_control', (c) =>
      reconcilePausedRootVerificationWorkflowsInTx(c, now),
    )
    expect(woke).not.toBeNull()
    expect(woke?.workflowId).toBe(eligibleWfId)
    expect(woke?.action).toBe('root_gate_auto_resumed')
  })

  it('reconcileProactiveHotspotCoordination：空闲仓库 33 条 READY 与同仓 33 条宽范围 READY 不会饿死活跃热点冲突协调', async () => {
    const now = '2026-12-07T00:30:00.000Z'
    const leaseUntil = '2026-12-07T01:30:00.000Z'
    const idleRepoId = await asOwner((c) => seedRepo(c, 'high_autonomy'))
    const activeRepoId = await asOwner((c) => seedRepo(c, 'high_autonomy'))
    let collidingWaiterTaskId = ''

    await asOwner(async (c) => {
      // 空闲仓库放 33 条更早的窄热点 READY（但该仓无活跃持仓者）
      for (let i = 1; i <= 33; i++) {
        await seedWorkflowTicketNode(c, {
          repoId: idleRepoId,
          ticketStatus: 'READY',
          scopePaths: ['src/idle/file.ts'],
          createdAt: `2026-12-07T00:00:${String(i).padStart(2, '0')}.000Z`,
        })
      }
      // 活跃仓库放 1 个 RUNNING 热点持仓者 + 33 条更早的宽范围 ['src'] READY
      await seedWorkflowTicketNode(c, {
        repoId: activeRepoId,
        ticketStatus: 'RUNNING',
        scopePaths: ['src/shared/hotspot.ts'],
        createdAt: '2026-12-07T00:01:00.000Z',
        leaseUntil,
      })
      for (let i = 1; i <= 33; i++) {
        await seedWorkflowTicketNode(c, {
          repoId: activeRepoId,
          ticketStatus: 'READY',
          scopePaths: ['src'],
          createdAt: `2026-12-07T00:01:${String(i).padStart(2, '0')}.000Z`,
        })
      }
      // 第 67 条才是与活跃持仓者冲突的窄热点 READY 任务
      const waiter = await seedWorkflowTicketNode(c, {
        repoId: activeRepoId,
        ticketStatus: 'READY',
        scopePaths: ['src/shared/hotspot.ts'],
        createdAt: '2026-12-07T00:02:00.000Z',
      })
      collidingWaiterTaskId = waiter.taskId
    })

    const res = await reconcileProactiveHotspotCoordination(now)
    expect(res).not.toBeNull()
    expect(res?.taskId).toBe(collidingWaiterTaskId)
    expect(res?.status).toBe('PAUSED')

    const waiterRow = (
      await asOwner((c) =>
        c.query<{ status: string; last_error: string | null }>(
          'SELECT status, last_error FROM managed_ticket_task WHERE id=$1',
          [collidingWaiterTaskId],
        ),
      )
    ).rows[0]
    expect(waiterRow?.status).toBe('PAUSED')
    expect(waiterRow?.last_error).toContain('DEPENDENCY_WAIT:')
  })

  it('tryReobserveDueHeadDriftCooldown：跨网络限流延长冷却时保留最新 DB handoff 字段并拒绝覆盖人工暂停', async () => {
    const now = '2026-12-07T00:30:00.000Z'
    const retryAfterMs = Date.parse('2026-12-07T02:00:00.000Z')
    const repoId = await asOwner((c) => seedRepo(c, 'high_autonomy'))
    const exitMeta: NonBusinessExitMetadata = {
      attribution: 'transient_resource_unavailable',
      code: 'HEAD_DRIFT_LIMIT',
      reason: 'head drift limit reached',
      retry_condition: 'remote_pr_stabilized',
      next_retry_at: '2026-12-07T00:25:00.000Z',
      cooldown_attempts: 0,
      exited_at: '2026-12-07T00:10:00.000Z',
    }

    const seedPausedTask = async (): Promise<ManagedTicketTask> => {
      const taskId = randomUUID()
      const wfId = randomUUID()
      const initialHandoff = {
        pull_request: { number: 77 },
        head_branch: 'ai/d2-drift',
        supervision: { non_business_exit: exitMeta },
      }
      await asOwner(async (c) => {
        await c.query(
          `INSERT INTO managed_workflow (
             id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
             request, scope_paths, completion_target, status, current_graph_version,
             created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, '/tmp/wt',
             'head drift cooldown test', '["src"]'::jsonb, 'branch_ready', 'PAUSED', 1,
             $6::timestamptz, $6::timestamptz
           )`,
          [wfId, repoId, PKG_DIGEST, CFG_DIGEST, BASE_COMMIT, now],
        )
        await c.query(
          `INSERT INTO managed_workflow_graph (workflow_id, version, plan_digest, plan, status)
           VALUES ($1, 1, $2, '{}'::jsonb, 'COMMITTED')`,
          [wfId, PLAN_DIGEST],
        )
        await c.query(
          `INSERT INTO managed_ticket_task (
             id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
             worktree_path, current_stage, status, attempts, max_attempts,
             control_generation, last_error, handoff, completion_target, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $4, $5,
             '/tmp/wt/drift', 'execute', 'PAUSED', 1, 5,
             2, 'HEAD_DRIFT_LIMIT: paused for cooldown', $6::jsonb, 'branch_ready', $7::timestamptz, $7::timestamptz
           )`,
          [
            taskId,
            repoId,
            PKG_DIGEST,
            `T-${taskId.slice(0, 8)}`,
            BASE_COMMIT,
            JSON.stringify(initialHandoff),
            now,
          ],
        )
        await c.query(
          `INSERT INTO managed_workflow_node (
             id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
             depends_on, scope_paths, acceptance, status, ticket_task_id, created_at, updated_at
           ) VALUES (
             $1, $2, 1, 'n1', $3, $3, 'XS',
             '[]'::jsonb, '["src"]'::jsonb, '["ok"]'::jsonb, 'READY', $4, $5::timestamptz, $5::timestamptz
           )`,
          [randomUUID(), wfId, `T-${taskId.slice(0, 8)}`, taskId, now],
        )
      })
      const row = (
        await asOwner((c) =>
          c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1', [taskId]),
        )
      ).rows[0]
      if (row === undefined) throw new Error('paused task missing')
      return row
    }

    // 场景 A：远端读取期间 DB handoff 被追加了 concurrent_note，合并后必须保留且延长冷却
    const taskA = await seedPausedTask()
    const candA = { task: taskA } as unknown as SelectedAnomalyCandidate
    const resA = await tryReobserveDueHeadDriftCooldown(
      candA,
      exitMeta,
      {
        pullRequestStates: {
          getPullRequest: async () => {
            await asOwner((c) =>
              c.query(
                `UPDATE managed_ticket_task
                 SET handoff = COALESCE(handoff, '{}'::jsonb) || '{"concurrent_note":"keep-me"}'::jsonb
                 WHERE id=$1`,
                [taskA.id],
              ),
            )
            return err({
              ...makeError('HARNESS_UNAVAILABLE', '429 rate limited'),
              rateLimit: {
                provider: 'github',
                status: 429,
                basis: 'retry_after',
                notBeforeMs: retryAfterMs,
              },
            })
          },
          listPullRequestFiles: async () => err(makeError('NOT_FOUND', 'unused')),
        },
      },
      now,
    )
    expect(resA?.kind).toBe('cooldown')
    const afterA = (
      await asOwner((c) =>
        c.query<{ handoff: Record<string, unknown> }>(
          'SELECT handoff FROM managed_ticket_task WHERE id=$1',
          [taskA.id],
        ),
      )
    ).rows[0]
    expect(afterA?.handoff.concurrent_note).toBe('keep-me')

    // 场景 B：远端读取期间人工追加了手工暂停事件，回写必须被人工暂停双守卫拦截
    const taskB = await seedPausedTask()
    const candB = { task: taskB } as unknown as SelectedAnomalyCandidate
    const resB = await tryReobserveDueHeadDriftCooldown(
      candB,
      exitMeta,
      {
        pullRequestStates: {
          getPullRequest: async () => {
            await asOwner((c) =>
              ticketEvent(c, taskB.id, 'ManagedTicketPaused', { reason: 'operator paused' }, now),
            )
            return err({
              ...makeError('HARNESS_UNAVAILABLE', '429 rate limited'),
              rateLimit: {
                provider: 'github',
                status: 429,
                basis: 'retry_after',
                notBeforeMs: retryAfterMs,
              },
            })
          },
          listPullRequestFiles: async () => err(makeError('NOT_FOUND', 'unused')),
        },
      },
      now,
    )
    expect(resB).toBeNull()
  })
})
