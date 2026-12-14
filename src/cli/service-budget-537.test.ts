/**
 * #537 / #556 普通服务运行（serveMain）跨重启实测与双对照负例：
 * 1) 主路径：同一根单保留最后一格预算给真实执行，先遇已证实未接纳 429 并跨 serveMain 重启退避，
 *    过窗后自动恢复至 DONE，验证原始 attempts、有效消耗、预留释放、实际账单、终态与零手工解卡；
 * 2) 负例 1：真实用尽在 maxAttempts=4 严格转 PAUSED (OWNER_BUDGET_EXHAUSTED)，绝不越权第 5 次；
 * 3) 负例 2：无法证明未接纳的通用 HARNESS_UNAVAILABLE 在最后一格不豁免，立即 PAUSED 且重启不误唤醒。
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeError } from '../contracts/errors.js'
import { ZERO_USAGE } from '../contracts/types.js'
import { publishHighAutonomyPolicy } from '../control/managed/autonomy-policy.js'
import { readRootWorkflowBudgetUsageInTx } from '../control/managed/budget-evidence.js'
import { diffDigest } from '../control/managed/ticket-workspace.js'
import {
  commitManagedWorkflowPlan,
  createManagedWorkflow,
  type ManagedWorkflowWorker,
} from '../control/managed/workflow-runtime.js'
import type { ServiceSignalSource } from '../control/service/runtime.js'
import { asOwner, asRole, closePool } from '../fact/db.js'
import { GitHubProvider } from '../fact/github-provider.js'
import type { ResidentLock, ResidentRole } from '../fact/resident-lock.js'
import { sha256Text } from '../shared/canonical-json.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../test-support/route-test-utils.js'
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
  timeoutMs = 20_000,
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

async function seedServeWorkflow(options: {
  readonly prefix: string
  readonly nowIso: string
  readonly maxAttempts: number
  readonly maxCostUsd: number
}): Promise<{
  readonly base: string
  readonly repoId: string
  readonly workflowId: string
}> {
  const base = await mkdtemp(join(tmpdir(), `keel-${options.prefix}-`))
  tempDirs.push(base)
  const repoDir = join(base, 'repo')
  await runGit(base, 'init', '-b', 'main', repoDir)
  await runGit(repoDir, 'config', 'user.name', 'Keel Service Test')
  await runGit(repoDir, 'config', 'user.email', 'keel-service@example.test')
  await runGit(repoDir, 'config', 'commit.gpgsign', 'false')
  await mkdir(join(repoDir, 'src'), { recursive: true })
  await writeFile(join(repoDir, 'src', 'README.md'), '# service budget 537\n')
  await runGit(repoDir, 'add', '-A')
  await runGit(repoDir, 'commit', '-m', 'initial')

  const repoId = randomUUID()
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(id, provider, remote_url, default_branch, local_path, autonomy_preset)
       VALUES($1, 'local', $2, 'main', $3, 'high_autonomy')`,
      [repoId, `file://${repoDir}`, repoDir],
    ),
  )

  const routePkgPath = join(base, 'route-package.json')
  await writeFile(
    routePkgPath,
    JSON.stringify(fixtureRoutePackage({ completionTarget: 'branch_ready' })),
  )
  const createdWf = await createManagedWorkflow(repoId, routePkgPath, `serve ${options.prefix}`, {
    scopePaths: ['src'],
    worktreeRoot: join(base, 'worktrees'),
  })
  if (!createdWf.ok) throw new Error(createdWf.error.detail)
  const committed = await commitManagedWorkflowPlan(createdWf.value, fixtureRoutePlan('S', 1))
  if (!committed.ok) throw new Error(committed.error.detail)

  const pol = await publishHighAutonomyPolicy({
    projectId: repoId,
    owner: 'owner-alice',
    now: options.nowIso,
    maxAttempts: options.maxAttempts,
    maxCostUsd: options.maxCostUsd,
  })
  if (!pol.ok) throw new Error(pol.error.detail)

  return { base, repoId, workflowId: createdWf.value }
}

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

async function readWorkflowLedger(workflowId: string, nowIso: string) {
  return asRole('keel_control', async (c) => {
    const usage = await readRootWorkflowBudgetUsageInTx(c, { workflowId, now: nowIso })
    const wfRow = (
      await c.query<{ status: string; last_error: string | null }>(
        'SELECT status, last_error FROM managed_workflow WHERE id=$1',
        [workflowId],
      )
    ).rows[0]
    const taskRow = (
      await c.query<{
        id: string
        status: string
        current_stage: string
        attempts: number
        max_attempts: number
        last_error: string | null
        handoff: Record<string, unknown> | null
      }>(
        `SELECT t.id, t.status, t.current_stage, t.attempts, t.max_attempts, t.last_error, t.handoff
         FROM managed_workflow_node n
         JOIN managed_ticket_task t ON t.id = n.ticket_task_id
         WHERE n.workflow_id=$1 AND n.graph_version=1
         LIMIT 1`,
        [workflowId],
      )
    ).rows[0]
    if (taskRow === undefined) throw new Error('missing ticket task')
    const budgetEvents = (
      await c.query<{ type: string; cnt: number }>(
        `SELECT type, count(*)::int AS cnt
         FROM managed_ticket_event
         WHERE task_id=$1 AND type IN ('ManagedBudgetReserved', 'ManagedBudgetSettled', 'ManagedTicketResumed')
         GROUP BY type`,
        [taskRow.id],
      )
    ).rows
    const countOf = (eventType: string) =>
      budgetEvents.find((row) => row.type === eventType)?.cnt ?? 0
    const wfRetryCount =
      (
        await c.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM managed_workflow_event
         WHERE workflow_id=$1 AND type='ManagedWorkflowRetryRequested'`,
          [workflowId],
        )
      ).rows[0]?.cnt ?? 0
    const decisionCount =
      (
        await c.query<{ cnt: number }>(
          'SELECT count(*)::int AS cnt FROM managed_decision_request WHERE managed_ticket_task_id=$1',
          [taskRow.id],
        )
      ).rows[0]?.cnt ?? 0
    return {
      usage,
      wfRow,
      taskRow,
      reservedCount: countOf('ManagedBudgetReserved'),
      settledCount: countOf('ManagedBudgetSettled'),
      ticketResumedCount: countOf('ManagedTicketResumed'),
      wfRetryCount,
      decisionCount,
    }
  })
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

describe('#537/#556 serveMain 普通服务运行交付证据与双对照负例', () => {
  it('主路径：最后一格预算留给真实执行，先遇未接纳 429 并跨 serveMain 重启退避，再恢复 DONE（零手工解卡）', async () => {
    let clockMs = Date.now()
    const seeded = await seedServeWorkflow({
      prefix: '537-serve-pass',
      nowIso: new Date(clockMs).toISOString(),
      maxAttempts: 4,
      maxCostUsd: 1.0,
    })

    let landCalls = 0
    const worker: ManagedWorkflowWorker = {
      harness: 'pi',
      toolInventory: TEST_TOOLS,
      run: async (input) => {
        if (input.stage === 'execute') {
          const commit = await commitGitFile(
            input.workspace_path,
            'src/feature.ts',
            'export const v = 1\n',
          )
          return {
            ok: true as const,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: 'execute committed src/feature.ts',
                commit,
                worktree_head: commit,
              },
              usage: BILLED_EXECUTE_USAGE,
            },
          }
        }
        const current = await runGit(input.workspace_path, 'rev-parse', 'HEAD')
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
              },
              usage: BILLED_STAGE_USAGE,
            },
          }
        }
        landCalls += 1
        if (landCalls === 1) {
          return {
            ok: false as const,
            error: makeError(
              'HARNESS_UNAVAILABLE',
              'HTTP 429 rate limit exceeded, Retry-After: 30',
            ),
            usage: ZERO_USAGE,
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
                  pr_title: 'serve 537 budget proof',
                  pr_body: '537 serveMain proof',
                },
              },
              requested_action: {
                action: 'push fixture branch to origin and open a pull request',
                reason: 'branch_ready test completion',
              },
            },
            usage: BILLED_STAGE_USAGE,
          },
        }
      },
    }

    // Phase 1：运行至保留的最后一格触发未接纳 429 并写入跨重启退避窗口
    const phase1 = startTestServe({ worker, now: () => new Date(clockMs).toISOString() })
    await waitUntil(async () => {
      const row = (
        await asRole('keel_control', (c) =>
          c.query<{ status: string; attempts: number; handoff: Record<string, unknown> | null }>(
            `SELECT t.status, t.attempts, t.handoff
             FROM managed_workflow_node n
             JOIN managed_ticket_task t ON t.id = n.ticket_task_id
             WHERE n.workflow_id=$1 AND n.graph_version=1 LIMIT 1`,
            [seeded.workflowId],
          ),
        )
      ).rows[0]
      const backoff = row?.handoff?.infra_backoff as { retry_after?: string } | undefined
      return (
        landCalls === 1 &&
        row?.status === 'READY' &&
        row.attempts === 4 &&
        backoff?.retry_after !== undefined
      )
    })
    await phase1.stop()

    const midLedger = await readWorkflowLedger(seeded.workflowId, new Date(clockMs).toISOString())
    expect(midLedger.taskRow.status).toBe('READY')
    expect(midLedger.taskRow.attempts).toBe(4)
    expect(midLedger.reservedCount).toBe(4)
    expect(midLedger.settledCount).toBe(4)
    expect(midLedger.usage.activeReservationCount).toBe(0)
    expect(midLedger.usage.rawAttempts).toBe(4)
    expect(midLedger.usage.exemptedAttempts).toBe(1)
    expect(midLedger.usage.knownAttempts).toBe(3)

    // Phase 2：重启 serveMain，在退避窗内（+10s）严禁提前重试；越过退避窗（+45s）自动完成至 DONE
    clockMs += 10_000
    const phase2 = startTestServe({ worker, now: () => new Date(clockMs).toISOString() })
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(landCalls).toBe(1)

    clockMs += 35_000
    await waitUntil(async () => {
      const wf = (
        await asRole('keel_control', (c) =>
          c.query<{ status: string }>('SELECT status FROM managed_workflow WHERE id=$1', [
            seeded.workflowId,
          ]),
        )
      ).rows[0]
      return wf?.status === 'DONE'
    })
    await phase2.stop()

    const finalLedger = await readWorkflowLedger(seeded.workflowId, new Date(clockMs).toISOString())
    expect(landCalls).toBe(2)
    expect(finalLedger.wfRow?.status).toBe('DONE')
    expect(finalLedger.taskRow.status).toBe('DONE')
    expect(finalLedger.usage.rawAttempts).toBe(5)
    expect(finalLedger.usage.exemptedAttempts).toBe(1)
    expect(finalLedger.usage.knownAttempts).toBe(4)
    expect(finalLedger.usage.activeReservationCount).toBe(0)
    expect(finalLedger.reservedCount).toBe(5)
    expect(finalLedger.settledCount).toBe(5)
    expect(finalLedger.usage.knownCostUsd).toBe(0.05)
    expect(finalLedger.usage.knownTokens).toBe(300)
    expect(finalLedger.usage.hasUnobservableCost).toBe(false)
    expect(finalLedger.usage.hasUnobservableTokens).toBe(false)
    expect(finalLedger.ticketResumedCount).toBe(0)
    expect(finalLedger.wfRetryCount).toBe(0)
    expect(finalLedger.decisionCount).toBe(0)
  })

  it('对照负例 1：真实执行与返工耗尽 4/4 预算后严格转 PAUSED (OWNER_BUDGET_EXHAUSTED)，绝不越权第 5 次', async () => {
    const clockMs = Date.now()
    const seeded = await seedServeWorkflow({
      prefix: '537-serve-exhaust',
      nowIso: new Date(clockMs).toISOString(),
      maxAttempts: 4,
      maxCostUsd: 1.0,
    })

    let workerCalls = 0
    const worker: ManagedWorkflowWorker = {
      harness: 'pi',
      toolInventory: TEST_TOOLS,
      run: async (input) => {
        workerCalls += 1
        if (input.stage === 'execute') {
          const commit = await commitGitFile(
            input.workspace_path,
            `src/rework-${workerCalls}.ts`,
            `export const tryNum = ${workerCalls}\n`,
          )
          return {
            ok: true as const,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: `execute round ${workerCalls}`,
                commit,
                worktree_head: commit,
              },
              usage: BILLED_EXECUTE_USAGE,
            },
          }
        }
        const current = await runGit(input.workspace_path, 'rev-parse', 'HEAD')
        return {
          ok: true as const,
          value: {
            output: {
              schema_version: '1.0',
              stage: 'verify',
              status: 'completed',
              summary: `verify failed round ${workerCalls}`,
              worktree_head: current,
              checks: [
                {
                  command: `pnpm test --round=${workerCalls}`,
                  exit_code: 1,
                  passed: false,
                  output_digest: sha256Text(`fail-${workerCalls}`),
                  output_excerpt: `fail-${workerCalls}`,
                },
              ],
            },
            usage: BILLED_STAGE_USAGE,
          },
        }
      },
    }

    const service = startTestServe({ worker, now: () => new Date(clockMs).toISOString() })
    await waitUntil(async () => {
      const row = (
        await asRole('keel_control', (c) =>
          c.query<{ status: string }>(
            `SELECT t.status
             FROM managed_workflow_node n
             JOIN managed_ticket_task t ON t.id = n.ticket_task_id
             WHERE n.workflow_id=$1 AND n.graph_version=1 LIMIT 1`,
            [seeded.workflowId],
          ),
        )
      ).rows[0]
      return row?.status === 'PAUSED'
    })
    await new Promise((resolve) => setTimeout(resolve, 200))
    await service.stop()

    const ledger = await readWorkflowLedger(seeded.workflowId, new Date(clockMs).toISOString())
    expect(workerCalls).toBe(4)
    expect(ledger.taskRow.status).toBe('PAUSED')
    expect(ledger.taskRow.last_error).toContain('OWNER_BUDGET_EXHAUSTED:')
    expect(ledger.usage.rawAttempts).toBe(4)
    expect(ledger.usage.exemptedAttempts).toBe(0)
    expect(ledger.usage.knownAttempts).toBe(4)
    expect(ledger.usage.activeReservationCount).toBe(0)
    expect(ledger.reservedCount).toBe(4)
    expect(ledger.settledCount).toBe(4)
  })

  it('对照负例 2：最后一格遇无法证明未接纳的通用 HARNESS_UNAVAILABLE 不豁免，立即 PAUSED 且跨重启不误唤醒', async () => {
    let clockMs = Date.now()
    const seeded = await seedServeWorkflow({
      prefix: '537-serve-unverified',
      nowIso: new Date(clockMs).toISOString(),
      maxAttempts: 4,
      maxCostUsd: 1.0,
    })

    let landCalls = 0
    const worker: ManagedWorkflowWorker = {
      harness: 'pi',
      toolInventory: TEST_TOOLS,
      run: async (input) => {
        if (input.stage === 'execute') {
          const commit = await commitGitFile(
            input.workspace_path,
            'src/unverified.ts',
            'export const x = 1\n',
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
              },
              usage: BILLED_STAGE_USAGE,
            },
          }
        }
        landCalls += 1
        return {
          ok: false as const,
          error: makeError('HARNESS_UNAVAILABLE', 'worker socket closed'),
          usage: ZERO_USAGE,
        }
      },
    }

    const phase1 = startTestServe({ worker, now: () => new Date(clockMs).toISOString() })
    await waitUntil(async () => {
      const row = (
        await asRole('keel_control', (c) =>
          c.query<{ status: string }>(
            `SELECT t.status
             FROM managed_workflow_node n
             JOIN managed_ticket_task t ON t.id = n.ticket_task_id
             WHERE n.workflow_id=$1 AND n.graph_version=1 LIMIT 1`,
            [seeded.workflowId],
          ),
        )
      ).rows[0]
      return row?.status === 'PAUSED'
    })
    await phase1.stop()

    // 跨重启推进时间后仍保持 PAUSED，不误唤醒、不再调 land
    clockMs += 60_000
    const phase2 = startTestServe({ worker, now: () => new Date(clockMs).toISOString() })
    await new Promise((resolve) => setTimeout(resolve, 250))
    await phase2.stop()

    const ledger = await readWorkflowLedger(seeded.workflowId, new Date(clockMs).toISOString())
    expect(landCalls).toBe(1)
    expect(ledger.taskRow.status).toBe('PAUSED')
    expect(ledger.taskRow.last_error).toContain('OWNER_BUDGET_EXHAUSTED:')
    expect(ledger.usage.rawAttempts).toBe(4)
    expect(ledger.usage.exemptedAttempts).toBe(0)
    expect(ledger.usage.knownAttempts).toBe(4)
    expect(ledger.usage.hasUnobservableCost).toBe(true)
    expect(ledger.usage.activeReservationCount).toBe(0)
    expect(ledger.reservedCount).toBe(4)
    expect(ledger.settledCount).toBe(4)
  })
})
