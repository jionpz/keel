/**
 * #557 / #556 / #536 普通服务运行（serveMain）跨重启验收：
 * 1) #557：同一 repo 下 A 持热点、B 等待（DEPENDENCY_WAIT）、C 独立；经 serveMain 监督轮次越过原 15 分钟等待期限并跨重启，
 *    核对 A 仍工作时 B 无抢占、0 人工请求、0 额外尝试、reobserve_count >= 1 且 C 正常交付 DONE；A 释放并推送新基线后，
 *    serveMain 仅唤醒 B 一次并在新基线上完成 DONE；
 * 2) #536/#556 同服务三单混合跨重启：同一 serveMain 实例并行承载热点等待单（#557）、瞬态 429 预算单（#537）与显式 PR reject 单（#538），
 *    重启后各自按真实语义恢复或终止，无误扣、无误唤醒、无误问人与零遗留待决，reject 单不被 PR 未合并重驱动复活。
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeError, ok, type Result } from '../contracts/errors.js'
import type { PullRequestCloseInput, PullRequestMergeGateway } from '../contracts/git-provider.js'
import type {
  PullRequestState,
  PullRequestStateGateway,
  PullRequestStateInput,
} from '../contracts/pull-request-state.js'
import { ZERO_USAGE } from '../contracts/types.js'
import { reconcileProactiveHotspotCoordination } from '../control/managed/adaptive-rescue-store.js'
import { publishHighAutonomyPolicy } from '../control/managed/autonomy-policy.js'
import { readRootWorkflowBudgetUsageInTx } from '../control/managed/budget-evidence.js'
import { openDecisionRequestForTicket } from '../control/managed/decision-store.js'
import { resolveManagedPrDecision } from '../control/managed/pr-decision-control.js'
import { extractStageObligationSnapshot } from '../control/managed/requirement-obligations.js'
import { claimManagedTicketTask } from '../control/managed/ticket-store.js'
import { diffDigest } from '../control/managed/ticket-workspace.js'
import {
  commitManagedWorkflowPlan,
  createManagedWorkflow,
  getManagedWorkflowProjection,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from '../control/managed/workflow-runtime.js'
import { claimIssue } from '../control/managed/workflow-store.js'
import type { ServiceSignalSource } from '../control/service/runtime.js'
import { asOwner, asRole, closePool } from '../fact/db.js'
import { GitHubProvider } from '../fact/github-provider.js'
import type { ResidentLock, ResidentRole } from '../fact/resident-lock.js'
import { sha256Text } from '../shared/canonical-json.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../test-support/route-test-utils.js'
import { findInterruptedIssueContinuation } from './managed-ingress.js'
import { serveMain } from './service.js'

vi.setConfig({ testTimeout: 60_000 })

const execFileAsync = promisify(execFile)

type ServiceSignal = 'SIGINT' | 'SIGTERM'

class FakeSignals implements ServiceSignalSource {
  private readonly handlers = new Map<ServiceSignal, Set<() => void>>()

  on(signal: ServiceSignal, handler: () => void): void {
    const existing = this.handlers.get(signal) ?? new Set<() => void>()
    existing.add(handler)
    this.handlers.set(signal, existing)
  }

  off(signal: ServiceSignal, handler: () => void): void {
    this.handlers.get(signal)?.delete(handler)
  }

  emit(signal: ServiceSignal): void {
    for (const handler of [...(this.handlers.get(signal) ?? [])]) handler()
  }
}

function makeFakeLockAcquire() {
  const held = new Set<ResidentRole>()
  return async (role: ResidentRole): Promise<ResidentLock | null> => {
    if (held.has(role)) return null
    held.add(role)
    return {
      role,
      release: async () => {
        held.delete(role)
      },
    }
  }
}

async function runGit(cwd: string, ...args: string[]): Promise<string> {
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

async function commitGitFile(cwd: string, relPath: string, body: string): Promise<string> {
  await mkdir(dirname(join(cwd, relPath)), { recursive: true })
  await writeFile(join(cwd, relPath), body)
  await runGit(cwd, 'add', relPath)
  await runGit(cwd, 'commit', '-m', `update ${relPath}`)
  return runGit(cwd, 'rev-parse', 'HEAD')
}

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 25_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`等待服务状态超时 (${timeoutMs}ms)`)
}

const TEST_TOOLS = [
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

const SERVICE_ARGS = [
  '--no-ingress',
  '--harness',
  'pi',
  '--managed-interval',
  '25',
  '--outbox-interval',
  '25',
  '--checks-interval',
  '25',
  '--heartbeat-ms',
  '50',
] as const

const BILLED_EXECUTE_USAGE = {
  tokens_in: 120,
  tokens_out: 30,
  cost_usd: 0.02,
  cost_basis: 'billed',
} as const

const BILLED_STAGE_USAGE = {
  tokens_in: 40,
  tokens_out: 10,
  cost_usd: 0.01,
  cost_basis: 'billed',
} as const

const tempDirs: string[] = []
const closeFns: Array<() => Promise<void>> = []

function startTestServe(options: {
  readonly worker: ManagedWorkflowWorker
  readonly now: () => string
}): {
  readonly stop: () => Promise<void>
} {
  const signals = new FakeSignals()
  const running = serveMain([...SERVICE_ARGS], {
    acquireLock: makeFakeLockAcquire(),
    signals,
    worker: options.worker,
    provider: new GitHubProvider({ apiRoot: 'http://127.0.0.1:1', token: 'test-token' }),
    now: options.now,
    closePool: async () => undefined,
  })
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    signals.emit('SIGTERM')
    await running
  }
  closeFns.push(stop)
  return { stop }
}

async function seedHotspotRepoWithTrio(prefix: string, nowIso: string) {
  const base = await mkdtemp(join(tmpdir(), `keel-${prefix}-`))
  tempDirs.push(base)
  const bareRemote = join(base, 'remote.git')
  const repoDir = join(base, 'repo')
  const worktreeRoot = join(base, 'worktrees')
  await execFileAsync('git', ['init', '--bare', '-b', 'main', bareRemote])
  await execFileAsync('git', ['init', '-b', 'main', repoDir])
  await runGit(repoDir, 'config', 'user.name', 'Keel Service Test')
  await runGit(repoDir, 'config', 'user.email', 'keel-service@example.test')
  await runGit(repoDir, 'config', 'commit.gpgsign', 'false')
  await runGit(repoDir, 'remote', 'add', 'origin', bareRemote)
  await commitGitFile(repoDir, 'src/shared/hotspot.ts', 'export const entries = ["init"]\n')
  await runGit(repoDir, 'push', '-u', 'origin', 'main')

  const repoId = randomUUID()
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(id,provider,remote_url,default_branch,local_path,autonomy_preset,default_scope_paths)
       VALUES($1,'local',$2,'main',$3,'high_autonomy',$4::jsonb)`,
      [repoId, `file://${bareRemote}`, repoDir, JSON.stringify(['src'])],
    ),
  )
  const pol = await publishHighAutonomyPolicy({
    projectId: repoId,
    owner: 'owner-alice',
    now: nowIso,
    maxAttempts: 10,
    maxCostUsd: 5.0,
  })
  if (!pol.ok) throw new Error(pol.error.detail)

  const pkgPath = join(base, 'route-package.json')
  await writeFile(
    pkgPath,
    JSON.stringify(fixtureRoutePackage({ completionTarget: 'branch_ready' })),
  )

  const wfA = await createManagedWorkflow(repoId, pkgPath, '# feat: hotspot holder A', {
    scopePaths: ['src/shared/hotspot.ts'],
    worktreeRoot,
  })
  const wfB = await createManagedWorkflow(repoId, pkgPath, '# feat: hotspot waiter B', {
    scopePaths: ['src/shared/hotspot.ts'],
    worktreeRoot,
  })
  const wfC = await createManagedWorkflow(repoId, pkgPath, '# feat: independent C', {
    scopePaths: ['src'],
    worktreeRoot,
  })
  if (!wfA.ok || !wfB.ok || !wfC.ok) throw new Error('failed to create hotspot workflows')

  const intakeWorker: ManagedWorkflowWorker = {
    harness: 'pi',
    toolInventory: TEST_TOOLS,
    run: async () => {
      throw new Error('not expected during intake')
    },
  }
  await tickManagedWorkflow(intakeWorker, wfA.value, { inlineTicket: false, now: nowIso })
  await tickManagedWorkflow(intakeWorker, wfB.value, { inlineTicket: false, now: nowIso })
  await tickManagedWorkflow(intakeWorker, wfC.value, { inlineTicket: false, now: nowIso })

  const projA = await getManagedWorkflowProjection(wfA.value)
  const projB = await getManagedWorkflowProjection(wfB.value)
  const projC = await getManagedWorkflowProjection(wfC.value)
  if (!projA.ok || !projB.ok || !projC.ok) throw new Error('missing projections')
  const taskAId = projA.value.nodes[0]?.ticket_task_id
  const taskBId = projB.value.nodes[0]?.ticket_task_id
  const taskCId = projC.value.nodes[0]?.ticket_task_id
  if (!taskAId || !taskBId || !taskCId) throw new Error('missing task ids')

  const claimA = await claimManagedTicketTask(nowIso, taskAId)
  if (claimA === null) throw new Error('failed to claim task A')
  const t1h = new Date(Date.parse(nowIso) + 60 * 60_000).toISOString()
  await asOwner((c) =>
    c.query(`UPDATE managed_ticket_task SET lease_until=$2 WHERE id=$1`, [taskAId, t1h]),
  )
  const coord = await reconcileProactiveHotspotCoordination(nowIso, { repoId })
  if (coord?.taskId !== taskBId) {
    throw new Error(`expected proactive coordination for taskB, got ${JSON.stringify(coord)}`)
  }

  return {
    base,
    bareRemote,
    repoDir,
    repoId,
    wfAId: wfA.value,
    wfBId: wfB.value,
    wfCId: wfC.value,
    taskAId,
    taskBId,
    taskCId,
  }
}

beforeEach(async () => {
  process.exitCode = 0
  await asOwner((c) =>
    c.query('TRUNCATE repo, managed_package, worker_health RESTART IDENTITY CASCADE'),
  )
})

afterEach(async () => {
  process.exitCode = 0
  for (const fn of closeFns.splice(0)) {
    await fn()
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

afterAll(closePool)

describe('#557 / #556 / #536 serveMain 热点重观测、释放唤醒与三单混合跨重启', () => {
  it('#557 普通 serveMain 监督轮次越过原等待期限与重启，持有者健康时保留等待并交付 C；释放后仅唤醒 B 一次并在新基线完成', async () => {
    let clockMs = Date.now() - 20 * 60_000
    const t0Iso = new Date(clockMs).toISOString()
    const fixture = await seedHotspotRepoWithTrio('557-serve-hotspot', t0Iso)

    let bExecuteCount = 0
    const worker: ManagedWorkflowWorker = {
      harness: 'pi',
      toolInventory: TEST_TOOLS,
      run: async (input) => {
        if (input.stage === 'execute') {
          if (input.task_id === fixture.taskBId) {
            bExecuteCount += 1
          }
          const isHotspot = input.package.ticket.title.includes('hotspot')
          const commit = isHotspot
            ? await commitGitFile(
                input.workspace_path,
                'src/shared/hotspot.ts',
                `export const entries = ["init", "from-A", "from-${input.package.ticket.id}"]\n`,
              )
            : await commitGitFile(
                input.workspace_path,
                'src/independent-c.ts',
                'export const c = 1\n',
              )
          return {
            ok: true as const,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: 'execute committed',
                commit,
                worktree_head: commit,
              },
              usage: BILLED_EXECUTE_USAGE,
            },
          }
        }
        const current = await runGit(input.workspace_path, 'rev-parse', 'HEAD')
        const snap = extractStageObligationSnapshot(input.context)
        if (input.stage === 'verify') {
          return {
            ok: true as const,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'verify green',
                worktree_head: current,
                checks: [
                  {
                    command: 'pnpm test',
                    exit_code: 0,
                    passed: true,
                    output_digest: sha256Text('ok'),
                    output_excerpt: 'ok',
                  },
                ],
                ...(snap.obligations.length === 0
                  ? {}
                  : {
                      obligation_verifications: snap.obligations.map((o) => ({
                        obligation_id: o.obligation_id,
                        status: 'satisfied',
                        basis: `verified ${o.obligation_id}`,
                        check_commands: ['pnpm test'],
                      })),
                    }),
              },
              usage: BILLED_STAGE_USAGE,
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
                summary: 'review clean',
                review: {
                  reviewed_commit: current,
                  diff_digest: digest.value,
                  findings: [],
                },
                ...(snap.obligations.length === 0
                  ? {}
                  : {
                      obligation_verifications: snap.obligations.map((o) => ({
                        obligation_id: o.obligation_id,
                        status: 'satisfied',
                        basis: `reviewed ${o.obligation_id}`,
                      })),
                    }),
              },
              usage: BILLED_STAGE_USAGE,
            },
          }
        }
        const branch = await runGit(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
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
                  pr_title: `pr for ${input.package.ticket.id}`,
                  pr_body: '557 serve proof',
                },
              },
              requested_action: {
                action: 'push branch and open PR',
                reason: 'branch_ready completion',
              },
            },
            usage: BILLED_STAGE_USAGE,
          },
        }
      },
    }

    // Phase 1：启动 serveMain，独立任务 C 在 A 持锁与 B 等待期间正常跑完 DONE
    const phase1 = startTestServe({ worker, now: () => new Date(clockMs).toISOString() })
    await waitUntil(async () => {
      const proj = await getManagedWorkflowProjection(fixture.wfCId)
      return proj.ok && proj.value.workflow.status === 'DONE'
    })

    // 推进时钟 +16m（越过原 15m 等待期限），持续刷新 A 的有效进展与未来 1h 租约
    clockMs += 16 * 60_000
    const laterIso = new Date(clockMs).toISOString()
    const laterLeaseUntil = new Date(clockMs + 60 * 60_000).toISOString()
    await asOwner(async (c) => {
      await c.query(`UPDATE managed_ticket_task SET updated_at=$2, lease_until=$3 WHERE id=$1`, [
        fixture.taskAId,
        laterIso,
        laterLeaseUntil,
      ])
      await c.query(
        `INSERT INTO managed_ticket_event(task_id,type,payload,occurred_at)
         VALUES($1,'ManagedTicketProgress','{"kind":"stage_step","detail":"A still working"}'::jsonb,$2::timestamptz)`,
        [fixture.taskAId, laterIso],
      )
    })

    // 普通 serveMain 监督轮次自动重观测并保留 B 等待（无抢占、无人工决策、无额外尝试）
    await waitUntil(async () => {
      const row = (
        await asRole('keel_control', (c) =>
          c.query<{ reobs_count: number }>(
            `SELECT COALESCE((handoff->'supervision'->'dependency_wait'->>'reobserve_count')::int, 0) AS reobs_count
             FROM managed_ticket_task WHERE id=$1`,
            [fixture.taskBId],
          ),
        )
      ).rows[0]
      return (row?.reobs_count ?? 0) >= 1
    })
    await phase1.stop()

    const midObs = await asRole('keel_control', async (c) => {
      const taskB = (
        await c.query<{
          status: string
          attempts: number
          last_error: string | null
          handoff: Record<string, unknown> | null
        }>('SELECT status, attempts, last_error, handoff FROM managed_ticket_task WHERE id=$1', [
          fixture.taskBId,
        ])
      ).rows[0]
      const taskA = (
        await c.query<{ status: string; lease_token: string | null }>(
          'SELECT status, lease_token FROM managed_ticket_task WHERE id=$1',
          [fixture.taskAId],
        )
      ).rows[0]
      const decCnt = (
        await c.query<{ cnt: number }>(
          'SELECT count(*)::int AS cnt FROM managed_decision_request WHERE managed_ticket_task_id=$1',
          [fixture.taskBId],
        )
      ).rows[0]?.cnt
      return { taskB, taskA, decCnt }
    })
    expect(midObs.taskA?.status).toBe('RUNNING')
    expect(midObs.taskA?.lease_token).not.toBeNull()
    expect(midObs.taskB?.status).toBe('PAUSED')
    expect(midObs.taskB?.attempts).toBe(0)
    expect(midObs.taskB?.last_error).toContain(`DEPENDENCY_WAIT:${fixture.taskAId}`)
    expect(midObs.taskB?.last_error).not.toContain('DEPENDENCY_WAIT_TIMEOUT')
    expect(midObs.decCnt).toBe(0)
    expect(bExecuteCount).toBe(0)

    // Phase 2：重启 serveMain，新重观测窗内不误醒；待 A 推送新基线并 DONE 后，serveMain 仅唤醒 B 一次并在新基线完成 DONE
    clockMs += 30_000
    const phase2 = startTestServe({ worker, now: () => new Date(clockMs).toISOString() })
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(bExecuteCount).toBe(0)

    const mergedShaA = await commitGitFile(
      fixture.repoDir,
      'src/shared/hotspot.ts',
      'export const entries = ["init", "from-A"]\n',
    )
    await runGit(fixture.repoDir, 'push', 'origin', 'main')
    const doneAtIso = new Date(clockMs + 10_000).toISOString()
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='DONE', lease_token=NULL, lease_until=NULL, updated_at=$2 WHERE id=$1`,
        [fixture.taskAId, doneAtIso],
      ),
    )

    await waitUntil(async () => {
      const projB = await getManagedWorkflowProjection(fixture.wfBId)
      return projB.ok && projB.value.workflow.status === 'DONE'
    })
    await phase2.stop()

    const finalCheck = await asRole('keel_control', async (c) => {
      const taskB = (
        await c.query<{
          status: string
          baseline_commit: string
          worktree_path: string
          handoff: Record<string, unknown> | null
        }>(
          'SELECT status, baseline_commit, worktree_path, handoff FROM managed_ticket_task WHERE id=$1',
          [fixture.taskBId],
        )
      ).rows[0]
      const wakeupEvents = (
        await c.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM managed_ticket_event
           WHERE task_id=$1
             AND type='ManagedSupervisorDeterministicRecovery'
             AND payload->>'action'='coordinate_dependency_wakeup'`,
          [fixture.taskBId],
        )
      ).rows[0]?.cnt
      const decCnt = (
        await c.query<{ cnt: number }>(
          'SELECT count(*)::int AS cnt FROM managed_decision_request WHERE managed_ticket_task_id=$1',
          [fixture.taskBId],
        )
      ).rows[0]?.cnt
      return { taskB, wakeupEvents, decCnt }
    })
    expect(finalCheck.taskB?.status).toBe('DONE')
    expect(finalCheck.wakeupEvents).toBe(1)
    expect(finalCheck.decCnt).toBe(0)
    expect(bExecuteCount).toBe(1)
    const wakeupPayload = await asRole('keel_control', async (c) => {
      const ev = (
        await c.query<{ payload: unknown }>(
          `SELECT payload FROM managed_ticket_event
           WHERE task_id=$1 AND type='ManagedSupervisorDeterministicRecovery' ORDER BY seq DESC LIMIT 1`,
          [fixture.taskBId],
        )
      ).rows[0]
      return ev?.payload
    })
    expect(wakeupPayload).toMatchObject({
      action: 'coordinate_dependency_wakeup',
      anomaly: 'dependency_satisfied',
      preExecuteBaseFastForwarded: true,
    })
    if (!finalCheck.taskB) throw new Error('missing final taskB')
    const finalBHead = await runGit(finalCheck.taskB.worktree_path, 'rev-parse', 'HEAD')
    await runGit(
      finalCheck.taskB.worktree_path,
      'merge-base',
      '--is-ancestor',
      mergedShaA,
      finalBHead,
    )
    const finalWorktreeContent = await readFile(
      join(finalCheck.taskB.worktree_path, 'src', 'shared', 'hotspot.ts'),
      'utf8',
    )
    expect(finalWorktreeContent).toContain('from-A')
  })

  it('#536 / #556 同服务三单混合跨重启：热点等待(#557) + 瞬态429预算(#537) + PR reject(#538)', async () => {
    let clockMs = Date.now() - 55 * 60_000
    const t0Iso = new Date(clockMs).toISOString()

    // 单 1（#557 热点等待）
    const hotspotFixture = await seedHotspotRepoWithTrio('536-mix-hotspot', t0Iso)

    // 单 2（#537 瞬态未接纳 429 预算单，maxAttempts=4, maxCostUsd=1.0）：Retry-After 设 1800s 以便阶段 1 跨 +16m 等待且阶段 2 重启后再过窗恢复
    const budgetBase = await mkdtemp(join(tmpdir(), 'keel-536-mix-budget-'))
    tempDirs.push(budgetBase)
    const budgetRepoDir = join(budgetBase, 'repo')
    await execFileAsync('git', ['init', '-b', 'main', budgetRepoDir])
    await runGit(budgetRepoDir, 'config', 'user.name', 'Keel Service Test')
    await runGit(budgetRepoDir, 'config', 'user.email', 'keel-service@example.test')
    await runGit(budgetRepoDir, 'config', 'commit.gpgsign', 'false')
    await commitGitFile(budgetRepoDir, 'src/README.md', '# mixed 537\n')
    const budgetRepoId = randomUUID()
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(id,provider,remote_url,default_branch,local_path,autonomy_preset)
         VALUES($1,'local',$2,'main',$3,'high_autonomy')`,
        [budgetRepoId, `file://${budgetRepoDir}`, budgetRepoDir],
      ),
    )
    const budgetPkgPath = join(budgetBase, 'route-package.json')
    await writeFile(
      budgetPkgPath,
      JSON.stringify(fixtureRoutePackage({ completionTarget: 'branch_ready' })),
    )
    const wfBudgetRes = await createManagedWorkflow(
      budgetRepoId,
      budgetPkgPath,
      'mixed 537 budget',
      {
        scopePaths: ['src'],
        worktreeRoot: join(budgetBase, 'worktrees'),
      },
    )
    if (!wfBudgetRes.ok) throw new Error(wfBudgetRes.error.detail)
    const budgetCommitPlan = await commitManagedWorkflowPlan(
      wfBudgetRes.value,
      fixtureRoutePlan('S', 1),
    )
    if (!budgetCommitPlan.ok) throw new Error(budgetCommitPlan.error.detail)
    const polBudget = await publishHighAutonomyPolicy({
      projectId: budgetRepoId,
      owner: 'owner-alice',
      now: t0Iso,
      maxAttempts: 4,
      maxCostUsd: 1.0,
    })
    if (!polBudget.ok) throw new Error(polBudget.error.detail)

    // 单 3（#538 显式 PR reject 单，设好活跃 decision 与 ACTIVE issue claim）
    const rejBase = await mkdtemp(join(tmpdir(), 'keel-536-mix-reject-'))
    tempDirs.push(rejBase)
    const rejRepoDir = join(rejBase, 'repo')
    await execFileAsync('git', ['init', '-b', 'main', rejRepoDir])
    await runGit(rejRepoDir, 'config', 'user.name', 'Keel Service Test')
    await runGit(rejRepoDir, 'config', 'user.email', 'keel-service@example.test')
    await runGit(rejRepoDir, 'config', 'commit.gpgsign', 'false')
    const rejHeadSha = await commitGitFile(rejRepoDir, 'src/reject.ts', 'export const rej = 1\n')
    const rejRepoId = randomUUID()
    const rejExternalIssue = 'https://github.com/acme/mix-rej/issues/99'
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(id,provider,remote_url,default_branch,local_path,autonomy_preset,issue_writeback)
         VALUES($1,'github','https://github.com/acme/mix-rej.git','main',$2,'high_autonomy','comment')`,
        [rejRepoId, rejRepoDir],
      ),
    )
    const rejPkgPath = join(rejBase, 'route-package.json')
    await writeFile(rejPkgPath, JSON.stringify(fixtureRoutePackage({ completionTarget: 'merged' })))
    const wfRejRes = await createManagedWorkflow(rejRepoId, rejPkgPath, 'mixed 538 pr reject', {
      scopePaths: ['src'],
      worktreeRoot: join(rejBase, 'worktrees'),
      externalIssue: rejExternalIssue,
    })
    if (!wfRejRes.ok) throw new Error(wfRejRes.error.detail)
    await commitManagedWorkflowPlan(wfRejRes.value, fixtureRoutePlan('S', 1))
    await tickManagedWorkflow(
      {
        harness: 'pi',
        toolInventory: TEST_TOOLS,
        run: async () => {
          throw new Error('not called for reject seed')
        },
      },
      wfRejRes.value,
      { inlineTicket: false, now: t0Iso },
    )
    const rejProj = await getManagedWorkflowProjection(wfRejRes.value)
    if (!rejProj.ok) throw new Error('missing reject projection')
    const rejTaskId = rejProj.value.nodes[0]?.ticket_task_id
    const rejNodeId = rejProj.value.nodes[0]?.id
    if (!rejTaskId || !rejNodeId) throw new Error('missing reject task/node')

    await publishHighAutonomyPolicy({
      projectId: rejRepoId,
      owner: 'owner-alice',
      now: t0Iso,
      maxAttempts: 4,
    })
    const rejPolRow = (
      await asRole('keel_control', (c) =>
        c.query<{ id: string }>(
          'SELECT id FROM managed_delegation_policy WHERE project_id=$1 ORDER BY version DESC LIMIT 1',
          [rejRepoId],
        ),
      )
    ).rows[0]
    if (!rejPolRow) throw new Error('missing reject policy')
    const rejIntentId = randomUUID()
    const rejPermitId = randomUUID()
    const rejTargetId = randomUUID()
    const rejRemoteUrl = 'https://github.com/acme/mix-rej.git'
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO managed_action_intent(
           id, task_id, project_id, repo_id, action, remote_url, base_branch, head_branch,
           head_sha, diff_digest, environment, reversibility, affected_resources,
           pr_title, pr_body, idempotency_key, created_at
         ) VALUES (
           $1, $2, $3, $3, 'push_and_pr', $4, 'main', 'ai/reject-99',
           $5, $6, 'production', 'partially_reversible', '["pr:#99"]'::jsonb,
           'reject pr', 'reject pr', $7, $8::timestamptz
         )`,
        [
          rejIntentId,
          rejTaskId,
          rejRepoId,
          rejRemoteUrl,
          rejHeadSha,
          sha256Text('diff'),
          `intent-${rejIntentId}`,
          t0Iso,
        ],
      )
      await c.query(
        `INSERT INTO managed_execution_permit(
           id, action_intent_id, project_id, repo_id, action,
           authorization_kind, authorization_id, authorization_version, authorization_rule_id,
           authorization_digest, expected_sha, diff_digest, target_digest, required_checks,
           environment, idempotency_key, issued_at, expires_at, status, created_at
         ) VALUES (
           $1, $2, $3, $3, 'push_and_pr',
           'delegation_policy', $4, 1, 'merge-pr',
           $5, $6, $7, $8, '["CI/check"]'::jsonb,
           'production', $9, $10::timestamptz, $11::timestamptz, 'CONSUMED', $10::timestamptz
         )`,
        [
          rejPermitId,
          rejIntentId,
          rejRepoId,
          rejPolRow.id,
          sha256Text('pol'),
          rejHeadSha,
          sha256Text('diff'),
          sha256Text('target-99'),
          `permit-${rejPermitId}`,
          t0Iso,
          new Date(clockMs + 3600_000).toISOString(),
        ],
      )
      await c.query(
        `INSERT INTO managed_check_target(
           id, action_intent_id, permit_id, task_id, project_id, repo_id,
           remote_url, base_branch, head_branch, head_sha, diff_digest,
           authorization_id, authorization_version, pr_number, pr_url,
           required_checks, status, evidence_digest, deadline_at, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $5,
           $6, 'main', 'ai/reject-99', $7, $8,
           $9, 1, 99, 'https://github.com/acme/mix-rej/pull/99',
           '["CI/check"]'::jsonb, 'READY', $10, $11::timestamptz, $12::timestamptz, $12::timestamptz
         )`,
        [
          rejTargetId,
          rejIntentId,
          rejPermitId,
          rejTaskId,
          rejRepoId,
          rejRemoteUrl,
          rejHeadSha,
          sha256Text('diff'),
          rejPolRow.id,
          sha256Text('ev-99'),
          new Date(clockMs + 3600_000).toISOString(),
          t0Iso,
        ],
      )
    })
    const openReq = await openDecisionRequestForTicket(
      {
        task_id: rejTaskId,
        repo_id: rejRepoId,
        stage: 'land',
        attempt: 1,
        decision_key: 'merge_pr.redline.mixed',
        kind: 'approval',
        question: '确认是否合并或否决 PR #99',
        options: ['approve', 'rework', 'reject'],
        action_category: 'merge_pr.redline',
        workflow_digest: sha256Text('wf-rej'),
        impact: {
          environment: 'production',
          reversibility: 'partially_reversible',
          affected_resources: ['pr:#99'],
        },
        initial_status: 'WAITING_HUMAN',
      },
      t0Iso,
    )
    if (!openReq.ok) throw new Error(openReq.error.detail)
    await asOwner(async (c) => {
      await claimIssue(c, {
        repo_id: rejRepoId,
        issue_ref: rejExternalIssue,
        owner_kind: 'managed_workflow',
        owner_id: wfRejRes.value,
      })
      await c.query(
        `UPDATE managed_ticket_task
         SET status='WAITING_HUMAN', current_stage='land', attempts=1,
             pending_decision_id=$2, pending_decision_revision=$3
         WHERE id=$1`,
        [rejTaskId, openReq.value.id, openReq.value.revision],
      )
      await c.query(`UPDATE managed_workflow_node SET status='WAITING_HUMAN' WHERE id=$1`, [
        rejNodeId,
      ])
      await c.query(`UPDATE managed_workflow SET status='WAITING_HUMAN' WHERE id=$1`, [
        wfRejRes.value,
      ])
    })

    let closeCalls = 0
    let remoteClosed = false
    const fakePrGateway: PullRequestMergeGateway & PullRequestStateGateway = {
      async getPullRequest(input: PullRequestStateInput): Promise<Result<PullRequestState>> {
        return ok({
          number: input.number,
          url: 'https://github.com/acme/mix-rej/pull/99',
          state: remoteClosed ? 'closed' : 'open',
          merged: false,
          mergedAt: null,
          mergeSha: null,
          closedAt: remoteClosed ? t0Iso : null,
          headBranch: 'ai/reject-99',
          baseBranch: 'main',
          headSha: rejHeadSha,
          mergeableState: 'clean',
        })
      },
      async closePullRequest(_input: PullRequestCloseInput): Promise<Result<boolean>> {
        closeCalls += 1
        remoteClosed = true
        return ok(true)
      },
      async mergePullRequest() {
        throw new Error('merge not expected in reject path')
      },
      async deleteBranch() {
        return ok(true)
      },
    }

    let budgetExecuteCalls = 0
    const worker: ManagedWorkflowWorker = {
      harness: 'pi',
      toolInventory: TEST_TOOLS,
      run: async (input) => {
        if (input.stage === 'execute') {
          if (input.workspace_path.includes(budgetBase)) {
            budgetExecuteCalls += 1
            if (budgetExecuteCalls === 1) {
              return {
                ok: false as const,
                error: makeError(
                  'HARNESS_UNAVAILABLE',
                  'HTTP 429 rate limit exceeded, Retry-After: 1800',
                ),
                usage: ZERO_USAGE,
              }
            }
          }
          const isHotspot = input.package.ticket.title.includes('hotspot')
          const commit = isHotspot
            ? await commitGitFile(
                input.workspace_path,
                'src/shared/hotspot.ts',
                `export const entries = ["init", "from-A", "from-${input.package.ticket.id}"]\n`,
              )
            : await commitGitFile(input.workspace_path, 'src/feature.ts', 'export const f = 1\n')
          return {
            ok: true as const,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: 'execute done',
                commit,
                worktree_head: commit,
              },
              usage: BILLED_EXECUTE_USAGE,
            },
          }
        }
        const current = await runGit(input.workspace_path, 'rev-parse', 'HEAD')
        const snap = extractStageObligationSnapshot(input.context)
        if (input.stage === 'verify') {
          return {
            ok: true as const,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'verify green',
                worktree_head: current,
                checks: [
                  {
                    command: 'pnpm test',
                    exit_code: 0,
                    passed: true,
                    output_digest: sha256Text('ok'),
                    output_excerpt: 'ok',
                  },
                ],
                ...(snap.obligations.length === 0
                  ? {}
                  : {
                      obligation_verifications: snap.obligations.map((o) => ({
                        obligation_id: o.obligation_id,
                        status: 'satisfied',
                        basis: `verified ${o.obligation_id}`,
                        check_commands: ['pnpm test'],
                      })),
                    }),
              },
              usage: BILLED_STAGE_USAGE,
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
                summary: 'review clean',
                review: {
                  reviewed_commit: current,
                  diff_digest: digest.value,
                  findings: [],
                },
                ...(snap.obligations.length === 0
                  ? {}
                  : {
                      obligation_verifications: snap.obligations.map((o) => ({
                        obligation_id: o.obligation_id,
                        status: 'satisfied',
                        basis: `reviewed ${o.obligation_id}`,
                      })),
                    }),
              },
              usage: BILLED_STAGE_USAGE,
            },
          }
        }
        const branch = await runGit(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
        return {
          ok: true as const,
          value: {
            output: {
              schema_version: '1.0',
              stage: 'land',
              status: 'completed',
              summary: 'land done',
              land: {
                branch,
                commit: current,
                action_intent: {
                  kind: 'push_and_pr',
                  remote: 'origin',
                  pr_title: `pr for ${input.package.ticket.id}`,
                  pr_body: 'mixed 536 serve test',
                },
              },
              requested_action: {
                action: 'push branch and open PR',
                reason: 'branch_ready completion',
              },
            },
            usage: BILLED_STAGE_USAGE,
          },
        }
      },
    }

    // Phase 1：同服跑 3 单（单 2 遇 429 退避；单 3 显式 PR reject；单 1 跨过 +16m 等待重观测并保留等待）
    const phase1 = startTestServe({ worker, now: () => new Date(clockMs).toISOString() })
    await waitUntil(async () => {
      const budgetRow = (
        await asRole('keel_control', (c) =>
          c.query<{ status: string; attempts: number; handoff: Record<string, unknown> | null }>(
            `SELECT t.status, t.attempts, t.handoff
             FROM managed_workflow_node n
             JOIN managed_ticket_task t ON t.id = n.ticket_task_id
             WHERE n.workflow_id=$1 AND n.graph_version=1 LIMIT 1`,
            [wfBudgetRes.value],
          ),
        )
      ).rows[0]
      const backoff = budgetRow?.handoff?.infra_backoff as { retry_after?: string } | undefined
      return (
        budgetExecuteCalls === 1 &&
        budgetRow?.status === 'READY' &&
        backoff?.retry_after !== undefined
      )
    })

    const rejectRes = await resolveManagedPrDecision({
      taskId: rejTaskId,
      decision: 'reject',
      headSha: rejHeadSha,
      reason: 'explicit reject in mixed serve',
      mergeGateway: fakePrGateway,
      pullRequestStates: fakePrGateway,
      now: new Date(clockMs).toISOString(),
    })
    expect(rejectRes.ok && rejectRes.value.status).toBe('CANCELLED')
    expect(rejectRes.ok && rejectRes.value.prClosed).toBe(true)

    clockMs += 16 * 60_000
    const laterIso = new Date(clockMs).toISOString()
    const laterLeaseUntil = new Date(clockMs + 60 * 60_000).toISOString()
    await asOwner(async (c) => {
      await c.query(`UPDATE managed_ticket_task SET updated_at=$2, lease_until=$3 WHERE id=$1`, [
        hotspotFixture.taskAId,
        laterIso,
        laterLeaseUntil,
      ])
      await c.query(
        `INSERT INTO managed_ticket_event(task_id,type,payload,occurred_at)
         VALUES($1,'ManagedTicketProgress','{"kind":"stage_step","detail":"mixed A progressing"}'::jsonb,$2::timestamptz)`,
        [hotspotFixture.taskAId, laterIso],
      )
    })

    await waitUntil(async () => {
      const row = (
        await asRole('keel_control', (c) =>
          c.query<{ reobs_count: number }>(
            `SELECT COALESCE((handoff->'supervision'->'dependency_wait'->>'reobserve_count')::int, 0) AS reobs_count
             FROM managed_ticket_task WHERE id=$1`,
            [hotspotFixture.taskBId],
          ),
        )
      ).rows[0]
      return (row?.reobs_count ?? 0) >= 1
    })
    await phase1.stop()

    // Phase 2：重启 serveMain；窗内不提前重试，过退避窗（+30m 后）且释放热点 A -> 单 1/2 收敛 DONE，单 3 保持 CANCELLED 不被重驱动复活
    clockMs += 60_000
    const phase2 = startTestServe({ worker, now: () => new Date(clockMs).toISOString() })
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(budgetExecuteCalls).toBe(1)

    const mergedShaA = await commitGitFile(
      hotspotFixture.repoDir,
      'src/shared/hotspot.ts',
      'export const entries = ["init", "from-A"]\n',
    )
    await runGit(hotspotFixture.repoDir, 'push', 'origin', 'main')
    clockMs += 31 * 60_000
    const releaseIso = new Date(clockMs).toISOString()
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='DONE', lease_token=NULL, lease_until=NULL, updated_at=$2 WHERE id=$1`,
        [hotspotFixture.taskAId, releaseIso],
      ),
    )

    await waitUntil(async () => {
      const [p1, p2] = await Promise.all([
        getManagedWorkflowProjection(hotspotFixture.wfBId),
        getManagedWorkflowProjection(wfBudgetRes.value),
      ])
      return (
        p1.ok && p1.value.workflow.status === 'DONE' && p2.ok && p2.value.workflow.status === 'DONE'
      )
    })
    await phase2.stop()

    const mixedSummary = await asRole('keel_control', async (c) => {
      const budgetUsage = await readRootWorkflowBudgetUsageInTx(c, {
        workflowId: wfBudgetRes.value,
        now: new Date(clockMs).toISOString(),
      })
      const rejWf = (
        await c.query<{ status: string }>('SELECT status FROM managed_workflow WHERE id=$1', [
          wfRejRes.value,
        ])
      ).rows[0]
      const rejTask = (
        await c.query<{ status: string; attempts: number }>(
          'SELECT status, attempts FROM managed_ticket_task WHERE id=$1',
          [rejTaskId],
        )
      ).rows[0]
      const hotspotTask = (
        await c.query<{
          status: string
          worktree_path: string
          handoff: Record<string, unknown> | null
        }>('SELECT status, worktree_path, handoff FROM managed_ticket_task WHERE id=$1', [
          hotspotFixture.taskBId,
        ])
      ).rows[0]
      const hotspotWakePayload = (
        await c.query<{ payload: unknown }>(
          `SELECT payload FROM managed_ticket_event
           WHERE task_id=$1 AND type='ManagedSupervisorDeterministicRecovery'
           ORDER BY seq DESC LIMIT 1`,
          [hotspotFixture.taskBId],
        )
      ).rows[0]?.payload
      const openDecisions = (
        await c.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM managed_decision_request
           WHERE status IN ('OPEN','PROCESSING','WAITING_HUMAN')`,
        )
      ).rows[0]?.cnt
      const activeRejClaims = (
        await c.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM managed_issue_claim
           WHERE status='ACTIVE' AND repo_id=$1`,
          [rejRepoId],
        )
      ).rows[0]?.cnt
      return {
        budgetUsage,
        rejWf,
        rejTask,
        hotspotTask,
        hotspotWakePayload,
        openDecisions,
        activeRejClaims,
      }
    })

    // 单 1 语义：跨超时重观测后待 A 释放并在 mergedShaA 新基线上交付 DONE
    expect(mixedSummary.hotspotTask?.status).toBe('DONE')
    expect(mixedSummary.hotspotWakePayload).toMatchObject({
      action: 'coordinate_dependency_wakeup',
      preExecuteBaseFastForwarded: true,
    })
    if (!mixedSummary.hotspotTask) throw new Error('missing mixedSummary.hotspotTask')
    const mixedBHead = await runGit(mixedSummary.hotspotTask.worktree_path, 'rev-parse', 'HEAD')
    await runGit(
      mixedSummary.hotspotTask.worktree_path,
      'merge-base',
      '--is-ancestor',
      mergedShaA,
      mixedBHead,
    )

    // 单 2 语义：未接纳 429 免扣，自主执行、并行门禁与交付共用一次认领
    expect(mixedSummary.budgetUsage.rawAttempts).toBe(2)
    expect(mixedSummary.budgetUsage.exemptedAttempts).toBe(1)
    expect(mixedSummary.budgetUsage.knownAttempts).toBe(1)
    expect(mixedSummary.budgetUsage.activeReservationCount).toBe(0)

    // 单 3 语义：PR reject 终态保持 CANCELLED、不重开、0 活跃待决、0 活跃 claim，且不会被 PR 未合并重驱动
    expect(mixedSummary.rejWf?.status).toBe('CANCELLED')
    expect(mixedSummary.rejTask?.status).toBe('CANCELLED')
    expect(mixedSummary.rejTask?.attempts).toBe(1)
    expect(mixedSummary.openDecisions).toBe(0)
    expect(mixedSummary.activeRejClaims).toBe(0)
    expect(closeCalls).toBe(1)
    const redriveCand = await findInterruptedIssueContinuation(rejRepoId, rejExternalIssue, {
      gateway: fakePrGateway,
      listBoundTargets: async () => [
        {
          repo_id: rejRepoId,
          task_id: rejTaskId,
          pr_number: 99,
          pr_url: 'https://github.com/acme/mix-rej/pull/99',
        } as never,
      ],
    })
    expect(redriveCand).toBeUndefined()
  })
})
