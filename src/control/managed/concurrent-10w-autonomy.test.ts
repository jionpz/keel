import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { observeThenEvaluateDelivery } from '../../acceptance/delivery-step.js'
import { CLAUDE_TOOL_INVENTORY_2_1_314 } from '../../execution/adapters/claude-code.js'
import { loadModelRoutingSettings } from '../../execution/model-routing.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import { sha256Text } from '../../shared/canonical-json.js'
import {
  createRealRepoFixture,
  git,
  RealBareGitGitHubGateway,
  type RealRepoFixture,
  run,
  TEST_USAGE,
} from '../../test-support/concurrent-10w-test-utils.js'
import { fixtureRoutePackage } from '../../test-support/route-test-utils.js'
import { runActionGatewayOnce } from './action-gateway.js'
import {
  DEFAULT_ADAPTIVE_RESCUE_POLICY,
  evaluateAdaptiveRescueBudget,
} from './adaptive-rescue-policy.js'
import { readIndependentBudgetLedgerInTx } from './adaptive-rescue-store.js'
import { recoverFailedPrChecks } from './check-rework.js'
import { listDelegationPolicies } from './decision-store.js'
import { evaluateAndQueueMergeForReadyTicket } from './merge-controller.js'
import { evaluateRepoReadiness } from './readiness-preflight.js'
import { extractStageObligationSnapshot } from './requirement-obligations.js'
import { getManagedTicket, type ManagedTicketWorker, tickManagedTicket } from './ticket-runtime.js'
import { diffDigest } from './ticket-workspace.js'
import {
  createManagedWorkflow,
  getManagedWorkflowProjection,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 300_000 })

describe('concurrent-10w-autonomy · 10-Worker 同仓并发交付、前置恢复与统一预算账本（#428）', () => {
  const createdDirs: string[] = []

  beforeEach(async () => {
    await asOwner(async (c) => {
      await c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE')
    })
  })

  afterAll(async () => {
    for (const dir of createdDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
    await closePool()
  })

  it('10 个并发 Worker 在同仓同基线交付 10 张 PR + 1 张跨仓 PR：覆盖热点冲突、中途外部提交与 behind 缺 CI 前置同步，0 人工干预 100% 收敛 DONE', async () => {
    const repoA = await createRealRepoFixture('repo-a')
    const repoB = await createRealRepoFixture('repo-b')
    createdDirs.push(repoA.baseDir, repoB.baseDir)

    const gh = new RealBareGitGitHubGateway()
    gh.registerRepo(repoA)
    gh.registerRepo(repoB)
    gh.requireUpToDateCiTitles.add('[T10-BEHIND]')
    const pushGateway = new GitCliPushGateway()
    const routePkg = fixtureRoutePackage({
      completionTarget: 'merged',
    })

    let plannerCalls = 0
    let landLlmCalls = 0
    let activeWorkers = 0
    let peakConcurrentWorkers = 0
    const executeRunsByTicket = new Map<string, number>()

    const specs: ReadonlyArray<{
      readonly key: string
      readonly repo: RealRepoFixture
      readonly title: string
      readonly targetFile: string
      readonly mode: 'independent' | 'hotspot_a' | 'hotspot_b' | 'behind_missing_ci'
    }> = [
      ...Array.from({ length: 7 }, (_, i) => {
        const idx = String(i + 1).padStart(2, '0')
        return {
          key: `T${idx}`,
          repo: repoA,
          title: `feat(mod-${idx}): 新增并发独立模块 ${idx}`,
          targetFile: `src/modules/mod-${idx}.ts`,
          mode: 'independent' as const,
        }
      }),
      {
        key: 'T08',
        repo: repoA,
        title: 'feat(hotspot): 注册支付插件条目 [T08-HOTSPOT]',
        targetFile: 'src/hotspot/registry.ts',
        mode: 'hotspot_a',
      },
      {
        key: 'T09',
        repo: repoA,
        title: 'feat(hotspot): 注册审计插件条目 [T09-HOTSPOT]',
        targetFile: 'src/hotspot/registry.ts',
        mode: 'hotspot_b',
      },
      {
        key: 'T10',
        repo: repoA,
        title: 'feat(behind): 新增健康探针模块 [T10-BEHIND]',
        targetFile: 'src/modules/health-probe.ts',
        mode: 'behind_missing_ci',
      },
      {
        key: 'T11',
        repo: repoB,
        title: 'feat(cross-repo): 跨仓独立配套客户端交付 [T11-SIBLING]',
        targetFile: 'src/modules/sibling-client.ts',
        mode: 'independent',
      },
    ]

    const workflowWorker: ManagedWorkflowWorker = {
      harness: 'claude-code',
      toolInventory: CLAUDE_TOOL_INVENTORY_2_1_314,
      pullRequests: gh,
      plan: async () => {
        plannerCalls += 1
        throw new Error('协议 2.0 单逻辑任务严禁触发 planner LLM')
      },
      run: async () => {
        throw new Error('inlineTicket=false 协调循环不应内联执行 stage')
      },
    }

    const ticketWorker: ManagedTicketWorker = {
      harness: 'claude-code',
      toolInventory: CLAUDE_TOOL_INVENTORY_2_1_314,
      run: async (input) => {
        activeWorkers += 1
        if (activeWorkers > peakConcurrentWorkers) {
          peakConcurrentWorkers = activeWorkers
        }
        try {
          await new Promise((r) => setTimeout(r, 25))
          if (input.stage === 'land') {
            landLlmCalls += 1
            throw new Error('协议 2.0 确定性 land 严禁触发 LLM')
          }
          if (input.stage === 'execute') {
            const title = input.package.ticket.title
            const spec = specs.find((s) => title.includes(s.title))
            if (spec === undefined) throw new Error(`unknown ticket title: ${title}`)
            const runNumber = (executeRunsByTicket.get(spec.key) ?? 0) + 1
            executeRunsByTicket.set(spec.key, runNumber)

            // T10 略微延后首次提交，确保至少有前序任务或外部热修已推进 origin/main，真实触发 behind + 缺 CI
            if (spec.mode === 'behind_missing_ci' && runNumber === 1) {
              await new Promise((r) => setTimeout(r, 120))
            }

            const fullPath = join(input.workspace_path, spec.targetFile)
            await mkdir(dirname(fullPath), { recursive: true })

            // 若存在 refs/keel/sync-base（真实合并冲突返工轮次），先把远端基线合并进当前分支并解冲提交
            const syncBaseSha = await git(
              input.workspace_path,
              'rev-parse',
              '--verify',
              'refs/keel/sync-base^{commit}',
            ).catch(() => '')

            if (syncBaseSha !== '') {
              const syncHead = await git(input.workspace_path, 'rev-parse', 'HEAD')
              const alreadyMerged = await run('git', [
                '-C',
                input.workspace_path,
                'merge-base',
                '--is-ancestor',
                syncBaseSha,
                syncHead,
              ])
                .then(() => true)
                .catch(() => false)
              if (!alreadyMerged) {
                await run('git', [
                  '-C',
                  input.workspace_path,
                  'merge',
                  '--no-commit',
                  '--no-ff',
                  syncBaseSha,
                ]).catch(() => undefined)
              }
              const baseFileContent = await git(
                input.workspace_path,
                'show',
                `${syncBaseSha}:${spec.targetFile}`,
              ).catch(() => '')
              const hasBilling = baseFileContent.includes('"billing"') || spec.mode === 'hotspot_a'
              const hasAudit = baseFileContent.includes('"audit"') || spec.mode === 'hotspot_b'
              const entries = ['"core"']
              if (hasBilling) entries.push('"billing"')
              if (hasAudit) entries.push('"audit"')
              await writeFile(
                fullPath,
                `export const REGISTERED = [${entries.join(', ')}]\n`,
                'utf8',
              )
              await git(input.workspace_path, 'add', spec.targetFile)
              await git(
                input.workspace_path,
                'commit',
                '-m',
                `fix: resolve merge conflict for ${spec.key}`,
              )
            } else {
              if (spec.mode === 'hotspot_a' || spec.mode === 'hotspot_b') {
                const existing = await readFile(fullPath, 'utf8').catch(() => '')
                const hasBilling = existing.includes('"billing"') || spec.mode === 'hotspot_a'
                const hasAudit = existing.includes('"audit"') || spec.mode === 'hotspot_b'
                const entries = ['"core"']
                if (hasBilling) entries.push('"billing"')
                if (hasAudit) entries.push('"audit"')
                await writeFile(
                  fullPath,
                  `export const REGISTERED = [${entries.join(', ')}]\n`,
                  'utf8',
                )
              } else {
                await writeFile(fullPath, `export const moduleKey = "${spec.key}"\n`, 'utf8')
              }
              await git(input.workspace_path, 'add', spec.targetFile)
              await git(input.workspace_path, 'commit', '-m', `feat: implement ${spec.key}`)
            }
            const commit = await git(input.workspace_path, 'rev-parse', 'HEAD')
            return {
              ok: true,
              value: {
                usage: TEST_USAGE,
                output: {
                  schema_version: '1.0',
                  stage: 'execute',
                  status: 'completed',
                  summary: `implemented ${spec.key}`,
                  commit,
                  worktree_head: commit,
                } as never,
              },
            }
          }
          if (input.stage === 'review') {
            const current = await git(input.workspace_path, 'rev-parse', 'HEAD')
            const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
            if (!digest.ok) throw new Error(digest.error.detail)
            const snap = extractStageObligationSnapshot(input.context)
            return {
              ok: true,
              value: {
                usage: TEST_USAGE,
                output: {
                  schema_version: '1.0',
                  stage: 'review',
                  status: 'completed',
                  summary: 'independent review passed',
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
                          basis: `reviewed obligation ${o.obligation_id}`,
                        })),
                      }),
                } as never,
              },
            }
          }
          const current = await git(input.workspace_path, 'rev-parse', 'HEAD')
          const snap = extractStageObligationSnapshot(input.context)
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'verified isolated checkout',
                worktree_head: current,
                checks: [
                  {
                    command: 'git status --short',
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
                        basis: `verified obligation ${o.obligation_id}`,
                        check_commands: ['git status --short'],
                      })),
                    }),
              } as never,
            },
          }
        } finally {
          activeWorkers -= 1
        }
      },
    }

    const startedAtMs = Date.now()
    const routePkgPath = join(repoA.baseDir, 'route-v2-merged.json')
    await writeFile(routePkgPath, JSON.stringify(routePkg), 'utf8')
    const workflowIds = new Map<string, string>()
    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i]
      if (spec === undefined) continue
      const created = await createManagedWorkflow(
        spec.repo.repoId,
        routePkgPath,
        `${spec.title}\n\n实现并合并 ${spec.targetFile}`,
        {
          scopePaths: ['src'],
          worktreeRoot: spec.repo.worktreeRoot,
          externalIssue: `acme/${spec.repo === repoA ? 'repo-a' : 'repo-b'}#${100 + i}`,
        },
      )
      expect(created.ok).toBe(true)
      if (!created.ok) return
      workflowIds.set(spec.key, created.value)
    }

    // 第一轮协调：11 个单逻辑任务全部零 planner 直通物化为 READY ticket
    for (let i = 0; i < specs.length + 2; i++) {
      const wfTick = await tickManagedWorkflow(workflowWorker, undefined, { inlineTicket: false })
      expect(wfTick.ok).toBe(true)
      if (wfTick.ok && wfTick.value === null) break
    }
    expect(plannerCalls).toBe(0)

    // 在途并发期间向 repoA 的 origin/main 直接推入一笔外部 hotfix 提交，制造真实基线漂移
    const externalClone = join(repoA.baseDir, 'external-hotfix')
    await run('git', ['clone', repoA.remoteUrl, externalClone])
    await git(externalClone, 'config', 'user.name', 'External Maintainer')
    await git(externalClone, 'config', 'user.email', 'ext@acme.test')
    await writeFile(
      join(externalClone, 'src', 'external-hotfix.ts'),
      'export const hotfix = true\n',
    )
    await git(externalClone, 'add', 'src/external-hotfix.ts')
    await git(externalClone, 'commit', '-m', 'fix: external urgent hotfix on main')
    await git(externalClone, 'push', 'origin', 'HEAD:refs/heads/main')

    let stopLoops = false
    let loopError: unknown = null
    const recoveryErrors = new Map<string, number>()
    const isAllDone = async (): Promise<boolean> => {
      for (const wfId of workflowIds.values()) {
        const proj = await getManagedWorkflowProjection(wfId)
        if (!proj.ok || proj.value.workflow.status !== 'DONE') return false
      }
      return true
    }

    // 启动 10 个真实并发 Ticket Worker 循环
    const workerLoops = Array.from({ length: 10 }, async () => {
      while (!stopLoops) {
        const res = await tickManagedTicket(ticketWorker).catch(() => null)
        if (res === null || (res.ok && res.value === null)) {
          await new Promise((r) => setTimeout(r, 20))
        }
      }
    })

    // 启动与生产服务一致的解耦并发网关循环：outbox（含 merge 入队 + action 执行）、checks（含 behind 120ms 快速同步）与 workflow 归档并行推进
    const outboxLoop = (async () => {
      try {
        while (!stopLoops) {
          let worked = false
          const evalRes = await evaluateAndQueueMergeForReadyTicket({
            pullRequestStates: gh,
            now: () => new Date().toISOString(),
          })
          if (evalRes.ok && evalRes.value.some((d) => d.outcome !== 'SKIPPED')) {
            worked = true
          }
          for (let k = 0; k < 12 && !stopLoops; k++) {
            const act = await runActionGatewayOnce({
              push: pushGateway,
              pullRequests: gh,
              pullRequestMerge: gh,
              pullRequestStates: gh,
              now: () => new Date().toISOString(),
            })
            if (!act.ok || act.value === null) break
            worked = true
          }
          if (!worked) await new Promise((r) => setTimeout(r, 15))
        }
      } catch (err) {
        loopError = err
        stopLoops = true
      }
    })()

    const checksLoop = (async () => {
      try {
        while (!stopLoops) {
          let worked = false
          for (let k = 0; k < 12 && !stopLoops; k++) {
            const chk = await observeThenEvaluateDelivery(
              {
                checks: gh,

                pollIntervalMs: 20,
                untriggeredTimeoutMs: 5 * 60_000,
                behindUntriggeredTimeoutMs: 100,
                now: () => new Date().toISOString(),
              },
              { pullRequestStates: gh },
            )
            if (!chk.ok || chk.value === null) break
            worked = true
          }
          for (let k = 0; k < 12 && !stopLoops; k++) {
            const rec = await recoverFailedPrChecks({
              pullRequestStates: gh,
              now: () => new Date().toISOString(),
            })
            if (!rec.ok) {
              const detail = `${rec.error.kind}: ${rec.error.detail}`
              if (recoveryErrors.has(detail) || recoveryErrors.size < 12)
                recoveryErrors.set(detail, (recoveryErrors.get(detail) ?? 0) + 1)
              break
            }
            if (rec.value === null) break
            worked = true
          }
          if (!worked) await new Promise((r) => setTimeout(r, 15))
        }
      } catch (err) {
        loopError = err
        stopLoops = true
      }
    })()

    const workflowLoop = (async () => {
      try {
        while (!stopLoops) {
          let worked = false
          for (let k = 0; k < 12 && !stopLoops; k++) {
            const wf = await tickManagedWorkflow(workflowWorker, undefined, { inlineTicket: false })
            if (!wf.ok || wf.value === null) break
            worked = true
          }
          if (!worked) await new Promise((r) => setTimeout(r, 20))
        }
      } catch (err) {
        loopError = err
        stopLoops = true
      }
    })()

    const deadline = Date.now() + 240_000
    while (Date.now() < deadline && !stopLoops) {
      if (await isAllDone()) break
      await new Promise((r) => setTimeout(r, 50))
    }
    stopLoops = true
    await Promise.all([...workerLoops, outboxLoop, checksLoop, workflowLoop])
    if (loopError !== null) throw loopError

    if (!(await isAllDone())) {
      const evalRes = await evaluateAndQueueMergeForReadyTicket({
        pullRequestStates: gh,
        now: () => new Date().toISOString(),
      })
      const diag = await asRole('keel_control', async (c) => {
        const tasks = await c.query<{
          ticket_title: string
          status: string
          current_stage: string
          attempts: number
          max_attempts: number
          rework_count: number
          last_error: string | null
          worktree_path: string
        }>(
          'SELECT ticket_title, status, current_stage, attempts, max_attempts, rework_count, last_error, worktree_path FROM managed_ticket_task ORDER BY ticket_title',
        )
        const wfs = await c.query(
          'SELECT status, last_error FROM managed_workflow ORDER BY created_at',
        )
        const mq = await c.query('SELECT * FROM managed_merge_queue_slot')
        const outbox = await c.query(
          `SELECT i.action, o.status, o.last_error
           FROM managed_action_outbox o
           JOIN managed_action_intent i ON i.id=o.action_intent_id
           WHERE o.status <> 'SUCCEEDED'`,
        )
        return {
          evalRes,
          tasks: tasks.rows,
          workflows: wfs.rows,
          mergeQueue: mq.rows,
          outbox: outbox.rows,
          recoveryErrors: Object.fromEntries(recoveryErrors),
        }
      })
      throw new Error(`10w delivery did not finish within 240s: ${JSON.stringify(diag, null, 2)}`)
    }
    const makespanMs = Date.now() - startedAtMs

    // 核验全部 11 张任务（repoA 同基线 10 张 PR + repoB 跨仓 1 张 PR）100% 零人工收敛 DONE
    for (const [key, wfId] of workflowIds.entries()) {
      const proj = await getManagedWorkflowProjection(wfId)
      expect(proj.ok, `workflow ${key} projection ok`).toBe(true)
      if (!proj.ok) continue
      expect(proj.value.workflow.status, `workflow ${key} status`).toBe('DONE')
      const taskId = proj.value.nodes[0]?.ticket_task_id
      expect(taskId).toBeTruthy()
      if (!taskId) continue
      const task = await getManagedTicket(taskId)
      expect(task.ok).toBe(true)
      if (task.ok) {
        expect(task.value.status, `ticket ${key} status`).toBe('DONE')
      }
    }

    // 核验零 planner、零 land LLM、高并发有效并行度与 0 人工确认决议
    expect(plannerCalls).toBe(0)
    expect(landLlmCalls).toBe(0)
    expect(peakConcurrentWorkers).toBeGreaterThanOrEqual(4)
    const humanDecisions = await asRole('keel_control', (c) =>
      c.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM managed_decision_resolution
         WHERE disposition IN ('human_confirmed', 'owner_required')`,
      ),
    )
    expect(Number(humanDecisions.rows[0]?.count ?? 0)).toBe(0)

    // 核验 T10（behind + 缺 CI）通过 behind_checks_synced 前置同步恢复：0 次额外 execute 重跑、0 次语义返工扣减
    const t10WfId = workflowIds.get('T10')
    if (!t10WfId) throw new Error('missing T10 workflowId')
    const t10Wf = await getManagedWorkflowProjection(t10WfId)
    const t10TaskId = t10Wf.ok ? t10Wf.value.nodes[0]?.ticket_task_id : null
    expect(t10TaskId).toBeTruthy()
    if (!t10TaskId) throw new Error('missing T10 taskId')
    expect(executeRunsByTicket.get('T10')).toBe(1)
    const t10Task = await getManagedTicket(t10TaskId)
    expect(t10Task.ok).toBe(true)
    if (t10Task.ok) {
      expect(t10Task.value.rework_count).toBe(0)
      expect(t10Task.value.max_attempts).toBeGreaterThan(5)
    }
    const behindEvents = await asRole('keel_control', (c) =>
      c.query<{ reason: string }>(
        `SELECT payload->>'reason' AS reason FROM managed_ticket_event
         WHERE task_id=$1 AND type='ManagedBranchSyncReverifyRequested'`,
        [t10TaskId],
      ),
    )
    expect(behindEvents.rows.some((r) => r.reason === 'behind_checks_synced')).toBe(true)

    // 核验 T08 与 T09 的共享热点冲突在远端 main 真实保留了双方的注册条目（无静默覆盖丢失）
    await git(repoA.mergeScratch, 'fetch', 'origin', '+refs/heads/*:refs/remotes/origin/*')
    const finalRegistry = await git(
      repoA.mergeScratch,
      'show',
      'origin/main:src/hotspot/registry.ts',
    )
    expect(finalRegistry).toContain('"core"')
    expect(finalRegistry).toContain('"billing"')
    expect(finalRegistry).toContain('"audit"')
    expect((executeRunsByTicket.get('T08') ?? 0) + (executeRunsByTicket.get('T09') ?? 0)).toBe(3)
    expect(makespanMs).toBeLessThan(180_000)
  })

  it('统一预算账本拆分主动执行/外部等待/机械同步计数，且 readiness-preflight 诊断 high_autonomy 旧配置残留', async () => {
    const repo = await createRealRepoFixture('ledger')
    createdDirs.push(repo.baseDir)

    const baseline = await git(repo.remote, 'rev-parse', 'refs/heads/main')
    const routePkg = fixtureRoutePackage({
      completionTarget: 'merged',
    })
    const routePkgPath = join(repo.baseDir, 'route-v2-ledger.json')
    await writeFile(routePkgPath, JSON.stringify(routePkg), 'utf8')
    const created = await createManagedWorkflow(
      repo.repoId,
      routePkgPath,
      'feat(ledger): 校验统一预算账本拆分字段',
      {
        scopePaths: ['src'],
        worktreeRoot: repo.worktreeRoot,
      },
    )
    expect(created.ok).toBe(true)
    if (!created.ok) return

    const noopWfWorker: ManagedWorkflowWorker = {
      harness: 'claude-code',
      toolInventory: CLAUDE_TOOL_INVENTORY_2_1_314,
      plan: async () => {
        throw new Error('no planner expected')
      },
      run: async () => {
        throw new Error('no inline stage expected')
      },
    }
    await tickManagedWorkflow(noopWfWorker, created.value, { inlineTicket: false })
    const proj = await getManagedWorkflowProjection(created.value)
    expect(proj.ok).toBe(true)
    if (!proj.ok) return
    const taskId = proj.value.nodes[0]?.ticket_task_id
    expect(taskId).toBeTruthy()

    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_ticket_task
         SET created_at='2026-12-09T00:00:00.000Z',
             handoff=COALESCE(handoff,'{}'::jsonb) || $2::jsonb
         WHERE id=$1`,
        [
          taskId,
          JSON.stringify({
            merge_sync: { count: 2, pure_base_sync_count: 2, conflict: false },
            intake_autonomy_cohort: { delivery_slo_ms: 1_800_000 },
            owner_hard_deadline_at: '2026-12-09T08:00:00.000Z',
          }),
        ],
      )
      await c.query(
        `INSERT INTO managed_ticket_stage(
           id, task_id, stage, attempt, status, package_digest, baseline_commit, input_commit, input_digest,
           usage, started_at, ended_at
         ) VALUES
           ($1,$2,'execute',1,'SUCCEEDED',$3,$4,$4,$3,$5,'2026-12-09T00:01Z','2026-12-09T00:03Z'),
           ($6,$2,'verify',1,'SUCCEEDED',$3,$4,$4,$3,$5,'2026-12-09T01:00Z','2026-12-09T03:00Z'),
           ($7,$2,'review',1,'SUCCEEDED',$3,$4,$4,$3,$5,'2026-12-09T02:00Z','2026-12-09T04:00Z')`,
        [
          randomUUID(),
          taskId,
          'a'.repeat(64),
          baseline,
          JSON.stringify(TEST_USAGE),
          randomUUID(),
          randomUUID(),
        ],
      )
    })

    if (!taskId) throw new Error('missing ledger taskId')
    const taskRes = await getManagedTicket(taskId)
    expect(taskRes.ok).toBe(true)
    if (!taskRes.ok) return
    const policies = await listDelegationPolicies(repo.repoId)

    const duringParallelStages = await asRole('keel_control', (c) =>
      readIndependentBudgetLedgerInTx(c, taskRes.value, policies, 0, '2026-12-09T02:30:00.000Z'),
    )
    expect(duringParallelStages.ledger.active_execution_ms).toBe(92 * 60_000)

    const atFiveHours = await asRole('keel_control', (c) =>
      readIndependentBudgetLedgerInTx(c, taskRes.value, policies, 0, '2026-12-09T05:00:00.000Z'),
    )
    expect(atFiveHours.ledger.elapsed_ms).toBe(5 * 3600_000)
    expect(atFiveHours.ledger.active_execution_ms).toBe(182 * 60_000)
    expect(atFiveHours.ledger.external_wait_ms).toBe(118 * 60_000)
    expect(atFiveHours.ledger.mechanical_sync_count).toBe(2)
    expect(atFiveHours.ledger.code_rework_count).toBe(0)
    expect(atFiveHours.ledger.intake_delivery_slo_ms).toBe(1_800_000)

    const budgetAllow = evaluateAdaptiveRescueBudget({
      faultClass: 'repeated_ci_failure',
      faultFingerprint: 'fp-ci-flake',
      history: [],
      ledger: atFiveHours.ledger,
      ownerHardCaps: atFiveHours.ownerHardCaps,
      verifiedExperience: [],
      priority: 'normal',
      allowedProfilesCount: 1,
      canSplitWorkflow: false,
      config: DEFAULT_ADAPTIVE_RESCUE_POLICY,
    })
    expect(budgetAllow.kind).toBe('allow')

    // 到达 08:05（超过 owner_hard_deadline_at）：立即确定性熔断退出！
    const atAfterHardDeadline = await asRole('keel_control', (c) =>
      readIndependentBudgetLedgerInTx(c, taskRes.value, policies, 0, '2026-12-09T08:05:00.000Z'),
    )
    const budgetStop = evaluateAdaptiveRescueBudget({
      faultClass: 'repeated_ci_failure',
      faultFingerprint: 'fp-ci-flake',
      history: [],
      ledger: atAfterHardDeadline.ledger,
      ownerHardCaps: atAfterHardDeadline.ownerHardCaps,
      verifiedExperience: [],
      priority: 'normal',
      allowedProfilesCount: 1,
      canSplitWorkflow: false,
      config: DEFAULT_ADAPTIVE_RESCUE_POLICY,
    })
    expect(budgetStop.kind).toBe('exhausted')
    expect(budgetStop.exit_condition).toBe('owner_hard_deadline_exceeded')

    // 核验 readiness-preflight 对 high_autonomy 残留 v1.0 包 + 低阈值 max_auto_merge_files=5 + 未配 verification_contract 的合并修复诊断
    const v1RoutePath = join(repo.baseDir, 'legacy-v1-route.json')
    await writeFile(
      v1RoutePath,
      JSON.stringify({
        ...fixtureRoutePackage({ completionTarget: 'merged' }),
        protocol_version: '1.0',
      }),
      'utf8',
    )
    const readiness = evaluateRepoReadiness({
      repo: {
        id: repo.repoId,
        provider: 'github',
        remote_url: 'https://github.com/acme/high-autonomy-repo.git',
        local_path: repo.root,
        route_package_path: v1RoutePath,
        autonomy_preset: 'high_autonomy',
        max_auto_merge_files: 5,
        verification_contract: null,
        elevated_review: 'off',
      },
      policies,
      routing: loadModelRoutingSettings({}),
      selectedHarness: 'claude',
      hostTokenAvailable: true,
      now: '2026-12-09T05:00:00.000Z',
    })
    const codes = readiness.findings.map((f) => f.code)
    expect(codes).toContain('route_package_invalid')
    expect(codes).toContain('conservative_threshold_residue')
    expect(codes).toContain('verification_contract_unconfigured')
    const v1Finding = readiness.findings.find((f) => f.code === 'route_package_invalid')
    expect(v1Finding?.remediation).toContain('--protocol-version 2.0')
    expect(v1Finding?.severity).toBe('blocker')
    expect(
      readiness.findings.find((f) => f.code === 'conservative_threshold_residue')?.remediation,
    ).toContain('--max-auto-merge-files 0')
  })
})
