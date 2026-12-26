import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { observeThenEvaluateDelivery } from '../../acceptance/delivery-step.js'
import { CLAUDE_TOOL_INVENTORY_2_1_314 } from '../../execution/adapters/claude-code.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import {
  createRealRepoFixture,
  git,
  RealBareGitGitHubGateway,
  run,
  TEST_USAGE,
} from '../../test-support/concurrent-10w-test-utils.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { evaluateAndQueueMergeForReadyTicket } from './merge-controller.js'
import { extractStageObligationSnapshot } from './requirement-obligations.js'
import { type ManagedTicketWorker, tickManagedTicket } from './ticket-runtime.js'
import { prepareScopeExpansionDecisionInTx } from './ticket-scope.js'
import { getManagedTicketTask } from './ticket-store.js'
import { diffDigest } from './ticket-workspace.js'
import {
  createManagedWorkflow,
  getManagedWorkflowProjection,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 300_000 })

describe('concurrent-10w-shared-interface · #504 共享接口回归与非 strict 基线重验', () => {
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

  it('#504 10 个并发任务（同文件无冲突 / 真实冲突 / 跨文件共享接口回归）：非 strict 远端强制新基线重验并零人工收敛 DONE', async () => {
    const repo = await createRealRepoFixture('p504')
    createdDirs.push(repo.baseDir)

    // 在基线植入同文件多区块文件、跨文件共享契约脚本，并配置真实本地 verification_contract
    await mkdir(join(repo.root, 'src', 'shared'), { recursive: true })
    await mkdir(join(repo.root, 'src', 'contracts'), { recursive: true })
    await mkdir(join(repo.root, 'src', 'consumers'), { recursive: true })
    await mkdir(join(repo.root, 'scripts'), { recursive: true })

    const filler = Array.from({ length: 12 }, (_, idx) => `// filler line ${idx}`).join('\n')
    await writeFile(
      join(repo.root, 'src', 'shared', 'sections.ts'),
      [
        'export const SECTION_1 = "init"',
        filler,
        'export const SECTION_2 = "init"',
        filler,
        'export const SECTION_3 = "init"',
        filler,
        'export const SECTION_4 = "init"',
        '',
      ].join('\n'),
      'utf8',
    )
    await writeFile(
      join(repo.root, 'src', 'contracts', 'rpc.mjs'),
      'export const RPC_SCHEMA_VERSION = 1\n',
      'utf8',
    )
    await writeFile(
      join(repo.root, 'scripts', 'verify-contracts.mjs'),
      [
        'import { existsSync, readFileSync } from "node:fs"',
        'import { join } from "node:path"',
        'const root = process.cwd()',
        'const rpcText = readFileSync(join(root, "src/contracts/rpc.mjs"), "utf8")',
        'const rpcMatch = /RPC_SCHEMA_VERSION\\s*=\\s*(\\d+)/.exec(rpcText)',
        'const rpcVersion = rpcMatch ? Number(rpcMatch[1]) : 0',
        'for (const rel of ["src/consumers/client-a.mjs", "src/consumers/client-b.mjs"]) {',
        '  const full = join(root, rel)',
        '  if (!existsSync(full)) continue',
        '  const text = readFileSync(full, "utf8")',
        '  const m = /CONSUMER_SCHEMA_VERSION\\s*=\\s*(\\d+)/.exec(text)',
        '  const v = m ? Number(m[1]) : 0',
        '  if (v !== rpcVersion) {',
        '    console.error("Contract mismatch in " + rel + ": consumer=" + v + ", rpc=" + rpcVersion)',
        '    process.exit(1)',
        '  }',
        '}',
        'console.log("Contract check passed at RPC v" + rpcVersion)',
        '',
      ].join('\n'),
      'utf8',
    )
    await git(repo.root, 'add', '-A')
    await git(repo.root, 'commit', '-m', 'chore: seed #504 three-cohort fixture')
    await git(repo.root, 'push', 'origin', 'main')

    await asOwner((c) =>
      c.query(`UPDATE repo SET verification_contract=$2::jsonb WHERE id=$1`, [
        repo.repoId,
        JSON.stringify({
          version: '1',
          checks: [
            {
              id: 'verify-contracts',
              kind: 'local',
              argv: ['node', 'scripts/verify-contracts.mjs'],
            },
          ],
        }),
      ]),
    )

    // 验证同仓重叠 scope 决策隔离：high_autonomy 允许就地扩圈，conservative 仍保留并行冲突拦停
    const gh = new RealBareGitGitHubGateway()
    gh.registerRepo(repo)
    gh.strictBranchProtection = false

    const pushGateway = new GitCliPushGateway()
    const routePkg = fixtureRoutePackage({
      completionTarget: 'merged',
    })
    const routePkgPath = join(repo.baseDir, 'route-v2-504.json')
    await writeFile(routePkgPath, JSON.stringify(routePkg), 'utf8')

    interface CohortSpec {
      readonly key: string
      readonly title: string
      readonly cohort: 'same_file_non_conflict' | 'true_conflict' | 'shared_interface_contract'
      readonly sectionNum?: number
      readonly pluginName?: string
      readonly role?: 'provider' | 'consumer_a' | 'consumer_b'
    }

    const specs: readonly CohortSpec[] = [
      {
        key: 'C01',
        title: 'feat(sec-1): 更新区块 1 [C01]',
        cohort: 'same_file_non_conflict',
        sectionNum: 1,
      },
      {
        key: 'C02',
        title: 'feat(sec-2): 更新区块 2 [C02]',
        cohort: 'same_file_non_conflict',
        sectionNum: 2,
      },
      {
        key: 'C03',
        title: 'feat(sec-3): 更新区块 3 [C03]',
        cohort: 'same_file_non_conflict',
        sectionNum: 3,
      },
      {
        key: 'C04',
        title: 'feat(sec-4): 更新区块 4 [C04]',
        cohort: 'same_file_non_conflict',
        sectionNum: 4,
      },
      {
        key: 'C05',
        title: 'feat(reg-5): 注册插件 c05 [C05]',
        cohort: 'true_conflict',
        pluginName: '"plugin-c05"',
      },
      {
        key: 'C06',
        title: 'feat(reg-6): 注册插件 c06 [C06]',
        cohort: 'true_conflict',
        pluginName: '"plugin-c06"',
      },
      {
        key: 'C07',
        title: 'feat(reg-7): 注册插件 c07 [C07]',
        cohort: 'true_conflict',
        pluginName: '"plugin-c07"',
      },
      {
        key: 'C08',
        title: 'feat(rpc): 升级 RPC 契约至 v2 [C08]',
        cohort: 'shared_interface_contract',
        role: 'provider',
      },
      {
        key: 'C09',
        title: 'feat(client-a): 接入 RPC 消费端 A [C09]',
        cohort: 'shared_interface_contract',
        role: 'consumer_a',
      },
      {
        key: 'C10',
        title: 'feat(client-b): 接入 RPC 消费端 B [C10]',
        cohort: 'shared_interface_contract',
        role: 'consumer_b',
      },
    ]

    const workflowIds = new Map<string, string>()
    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i]
      if (spec === undefined) continue
      const created = await createManagedWorkflow(
        repo.repoId,
        routePkgPath,
        `${spec.title}\n\n#504 并发交付验证`,
        {
          scopePaths: ['src'],
          worktreeRoot: repo.worktreeRoot,
          externalIssue: `acme/p504#${200 + i}`,
        },
      )
      expect(created.ok).toBe(true)
      if (!created.ok) return
      workflowIds.set(spec.key, created.value)
    }

    const noopWfWorker: ManagedWorkflowWorker = {
      harness: 'claude-code',
      toolInventory: CLAUDE_TOOL_INVENTORY_2_1_314,
      pullRequests: gh,
      plan: async () => {
        throw new Error('协议 2.0 不应触发 planner')
      },
      run: async () => {
        throw new Error('不应内联执行 stage')
      },
    }
    for (let i = 0; i < specs.length + 2; i++) {
      const wfTick = await tickManagedWorkflow(noopWfWorker, undefined, { inlineTicket: false })
      expect(wfTick.ok).toBe(true)
      if (wfTick.ok && wfTick.value === null) break
    }

    // 核验：在 10 个活跃兄弟共享 src 范围时，high_autonomy 就地扩圈不被静态重叠拦停，conservative 仍拦停
    const probePkgPath = join(repo.baseDir, 'route-probe.json')
    await writeFile(
      probePkgPath,
      JSON.stringify(fixtureRoutePackage({ completionTarget: 'merged' })),
      'utf8',
    )
    const probeWf = await createManagedWorkflow(
      repo.repoId,
      probePkgPath,
      '[Epic] 窄节点作用域扩圈校验',
      { scopePaths: ['src'], worktreeRoot: repo.worktreeRoot },
    )
    expect(probeWf.ok).toBe(true)
    if (!probeWf.ok) return
    const probePlanWfWorker: ManagedWorkflowWorker = {
      ...noopWfWorker,
      plan: async () => {
        const base = fixtureRoutePlan('XS', 1)
        return {
          ok: true,
          value: {
            usage: TEST_USAGE,
            output: {
              ...base,
              tickets: base.tickets.map((t) => ({ ...t, scope_paths: ['src/shared'] })),
            } as never,
          },
        }
      },
    }
    const t1 = await tickManagedWorkflow(probePlanWfWorker, probeWf.value, { inlineTicket: false })
    const t2 = await tickManagedWorkflow(probePlanWfWorker, probeWf.value, { inlineTicket: false })
    const probeProj = await getManagedWorkflowProjection(probeWf.value)
    expect(probeProj.ok).toBe(true)
    const probeTaskId = probeProj.ok ? probeProj.value.nodes[0]?.ticket_task_id : null
    if (!probeTaskId) {
      throw new Error(`probeTaskId missing: ${JSON.stringify({ t1, t2, probeProj })}`)
    }
    if (!probeTaskId) return

    const probeTaskRow = await getManagedTicketTask(probeTaskId)
    if (probeTaskRow === null) throw new Error('missing probe task')
    const highAutoDecision = await asRole('keel_control', (c) =>
      prepareScopeExpansionDecisionInTx(c, probeTaskRow, {
        question: '需要写入 src/extra/util.ts',
        options: ['允许写入 src/extra/util.ts', '取消任务'],
        affectedResources: ['src/extra/util.ts'],
      }),
    )
    expect(highAutoDecision.expandable).toBe(true)

    await asOwner((c) =>
      c.query(`UPDATE repo SET autonomy_preset='conservative' WHERE id=$1`, [repo.repoId]),
    )
    const conservativeDecision = await asRole('keel_control', (c) =>
      prepareScopeExpansionDecisionInTx(c, probeTaskRow, {
        question: '需要写入 src/extra/util.ts',
        options: ['允许写入 src/extra/util.ts', '取消任务'],
        affectedResources: ['src/extra/util.ts'],
      }),
    )
    expect(conservativeDecision.expandable).toBe(false)
    expect(conservativeDecision.constraints).toContain('scope_expansion:parallel_write_conflict')
    await asOwner(async (c) => {
      await c.query(`UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1`, [repo.repoId])
      await c.query(`UPDATE managed_ticket_task SET status='CANCELLED' WHERE id=$1`, [probeTaskId])
      await c.query(`UPDATE managed_workflow_node SET status='CANCELLED' WHERE workflow_id=$1`, [
        probeWf.value,
      ])
      await c.query(`UPDATE managed_workflow SET status='CANCELLED' WHERE id=$1`, [probeWf.value])
      // 提高 C08（RPC 契约提供方）调度优先级，确保在慢速 CI 运行机上也在 C09/C10 之前先行合入 main
      await c.query(
        `UPDATE managed_ticket_task
         SET handoff = COALESCE(handoff, '{}'::jsonb) || '{"supervision":{"scheduling_priority":10}}'::jsonb
         WHERE ticket_title LIKE '%[C08]%'`,
      )
    })

    let stopLoops = false

    const executeRuns = new Map<string, number>()
    const consumerSyncBaseSnapshot = new Map<string, string>()

    const ticketWorker: ManagedTicketWorker = {
      harness: 'claude-code',
      toolInventory: CLAUDE_TOOL_INVENTORY_2_1_314,
      run: async (input) => {
        if (input.stage === 'land') {
          throw new Error('协议 2.0 确定性 land 不应触发 LLM')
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
                summary: 'review ok',
                review: { reviewed_commit: current, diff_digest: digest.value, findings: [] },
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
        const title = input.package.ticket.title
        const spec = specs.find((s) => title.includes(s.title))
        if (spec === undefined) throw new Error(`unknown spec: ${title}`)
        const runNum = (executeRuns.get(spec.key) ?? 0) + 1
        executeRuns.set(spec.key, runNum)

        if (spec.cohort === 'same_file_non_conflict') {
          if (runNum === 1) await new Promise((r) => setTimeout(r, 80))
          const target = join(input.workspace_path, 'src', 'shared', 'sections.ts')
          const syncBaseSha = await git(
            input.workspace_path,
            'rev-parse',
            '--verify',
            'refs/keel/sync-base^{commit}',
          ).catch(() => '')
          if (syncBaseSha !== '') {
            await run('git', ['-C', input.workspace_path, 'merge', '--no-edit', syncBaseSha]).catch(
              () => undefined,
            )
          }
          const content = await readFile(target, 'utf8')
          const updated = content.replace(
            `export const SECTION_${spec.sectionNum} = "init"`,
            `export const SECTION_${spec.sectionNum} = "done-${spec.key}"`,
          )
          await writeFile(target, updated, 'utf8')
          await git(input.workspace_path, 'add', 'src/shared/sections.ts')
          await git(input.workspace_path, 'commit', '-m', `feat: update section ${spec.sectionNum}`)
        } else if (spec.cohort === 'true_conflict') {
          if (runNum === 1) await new Promise((r) => setTimeout(r, 80))
          const target = join(input.workspace_path, 'src', 'hotspot', 'registry.ts')
          const syncBaseSha = await git(
            input.workspace_path,
            'rev-parse',
            '--verify',
            'refs/keel/sync-base^{commit}',
          ).catch(() => '')
          const baseContent =
            syncBaseSha !== ''
              ? await git(
                  input.workspace_path,
                  'show',
                  `${syncBaseSha}:src/hotspot/registry.ts`,
                ).catch(() => '')
              : await readFile(target, 'utf8')
          if (syncBaseSha !== '') {
            await run('git', [
              '-C',
              input.workspace_path,
              'merge',
              '--no-commit',
              '--no-ff',
              syncBaseSha,
            ]).catch(() => undefined)
          }
          const entries = ['"core"']
          for (const tag of ['"plugin-c05"', '"plugin-c06"', '"plugin-c07"']) {
            if (baseContent.includes(tag) || spec.pluginName === tag) {
              entries.push(tag)
            }
          }
          await writeFile(target, `export const REGISTERED = [${entries.join(', ')}]\n`, 'utf8')
          await git(input.workspace_path, 'add', 'src/hotspot/registry.ts')
          await git(input.workspace_path, 'commit', '-m', `feat: register ${spec.key}`)
        } else if (spec.role === 'provider') {
          await writeFile(
            join(input.workspace_path, 'src', 'contracts', 'rpc.mjs'),
            'export const RPC_SCHEMA_VERSION = 2\n',
            'utf8',
          )
          await git(input.workspace_path, 'add', 'src/contracts/rpc.mjs')
          if ((await git(input.workspace_path, 'status', '--porcelain')) !== '') {
            await git(input.workspace_path, 'commit', '-m', 'feat: bump RPC_SCHEMA_VERSION to 2')
          }
        } else {
          // 消费端在首个 run 等待 C08 合并上主干，再以旧工作树里的 base_0 rpc=1 生成客户端；
          // 从非 strict 远端看没有文本冲突，必须由 merge_sync 集成新基线并在新 verify 暴露组合回归后自动返工升级至 v2
          if (runNum === 1) {
            while (!gh.mergedTitles.some((t) => t.includes('[C08]')) && !stopLoops) {
              await new Promise((r) => setTimeout(r, 30))
            }
          }
          const rpcText = await readFile(
            join(input.workspace_path, 'src', 'contracts', 'rpc.mjs'),
            'utf8',
          )
          const match = /RPC_SCHEMA_VERSION\s*=\s*(\d+)/.exec(rpcText)
          const rpcVer = match ? Number(match[1]) : 1
          consumerSyncBaseSnapshot.set(`${spec.key}:run${runNum}`, String(rpcVer))
          const rel =
            spec.role === 'consumer_a' ? 'src/consumers/client-a.mjs' : 'src/consumers/client-b.mjs'
          await mkdir(dirname(join(input.workspace_path, rel)), { recursive: true })
          await writeFile(
            join(input.workspace_path, rel),
            `export const CONSUMER_SCHEMA_VERSION = ${rpcVer}\n`,
            'utf8',
          )
          await git(input.workspace_path, 'add', rel)
          await git(input.workspace_path, 'commit', '-m', `feat: consumer ${spec.key} v${rpcVer}`)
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
              summary: `done ${spec.key}`,
              commit,
              worktree_head: commit,
            } as never,
          },
        }
      },
    }

    let loopError: unknown = null
    const queueBusyObserved = { queueBusy: 0, syncPipelineBusy: 0 }
    const isAllDone = async (): Promise<boolean> => {
      for (const wfId of workflowIds.values()) {
        const proj = await getManagedWorkflowProjection(wfId)
        if (!proj.ok || proj.value.workflow.status !== 'DONE') return false
      }
      return true
    }

    const workerLoops = Array.from({ length: 10 }, async () => {
      while (!stopLoops) {
        const res = await tickManagedTicket(ticketWorker).catch(() => null)
        if (res === null || (res.ok && res.value === null)) {
          await new Promise((r) => setTimeout(r, 20))
        }
      }
    })

    const outboxLoop = (async () => {
      try {
        while (!stopLoops) {
          let worked = false
          const evalRes = await evaluateAndQueueMergeForReadyTicket({
            pullRequestStates: gh,
            now: () => new Date().toISOString(),
          })
          if (evalRes.ok) {
            for (const d of evalRes.value) {
              if (d.reasons?.includes('MERGE_QUEUE_BUSY')) queueBusyObserved.queueBusy += 1
              if (d.reasons?.includes('MERGE_SYNC_PIPELINE_BUSY')) {
                queueBusyObserved.syncPipelineBusy += 1
              }
              if (d.outcome !== 'SKIPPED') worked = true
            }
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
                now: () => new Date().toISOString(),
              },
              { pullRequestStates: gh },
            )
            if (!chk.ok || chk.value === null) break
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
            const wf = await tickManagedWorkflow(noopWfWorker, undefined, { inlineTicket: false })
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
      const diag = await asRole('keel_control', async (c) => {
        const tasks = await c.query(
          'SELECT ticket_title, status, current_stage, attempts, max_attempts, rework_count, last_error FROM managed_ticket_task ORDER BY ticket_title',
        )
        return { tasks: tasks.rows }
      })
      throw new Error(`#504 delivery did not finish within 240s: ${JSON.stringify(diag, null, 2)}`)
    }

    // 1. 全 10 单 0 人工干预收敛 DONE
    const humanDecisions = await asRole('keel_control', (c) =>
      c.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM managed_decision_resolution
         WHERE disposition IN ('human_confirmed', 'owner_required')`,
      ),
    )
    expect(Number(humanDecisions.rows[0]?.count ?? 0)).toBe(0)

    // 2. 核验跨文件共享接口回归组合：C09 与 C10 首次写出 v1，合入 C08 基线并重验暴露不兼容后自动返工升级至 v2
    expect(consumerSyncBaseSnapshot.get('C09:run1')).toBe('1')
    expect(consumerSyncBaseSnapshot.get('C10:run1')).toBe('1')
    expect(executeRuns.get('C09')).toBeGreaterThanOrEqual(2)
    expect(executeRuns.get('C10')).toBeGreaterThanOrEqual(2)
    expect(consumerSyncBaseSnapshot.get(`C09:run${executeRuns.get('C09')}`)).toBe('2')
    expect(consumerSyncBaseSnapshot.get(`C10:run${executeRuns.get('C10')}`)).toBe('2')

    // 3. 拉取远端真实 main 并验证全部三组产物 + 运行实机契约检查通过 + 无重复/陈旧基线合并
    await git(repo.mergeScratch, 'fetch', 'origin', '+refs/heads/*:refs/remotes/origin/*')
    await git(repo.mergeScratch, 'checkout', '-B', 'verify-final', 'origin/main')
    const finalSections = await readFile(
      join(repo.mergeScratch, 'src', 'shared', 'sections.ts'),
      'utf8',
    )
    for (const key of ['C01', 'C02', 'C03', 'C04']) {
      expect(finalSections).toContain(`"done-${key}"`)
    }
    const finalRegistry = await readFile(
      join(repo.mergeScratch, 'src', 'hotspot', 'registry.ts'),
      'utf8',
    )
    expect(finalRegistry).toContain('"plugin-c05"')
    expect(finalRegistry).toContain('"plugin-c06"')
    expect(finalRegistry).toContain('"plugin-c07"')

    const contractResult = await run('node', ['scripts/verify-contracts.mjs'], {
      cwd: repo.mergeScratch,
      encoding: 'utf8',
    })
    expect(contractResult.stdout).toContain('Contract check passed at RPC v2')

    expect(gh.mergedTitles).toHaveLength(10)
    const syncedEvents = await asRole('keel_control', (c) =>
      c.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM managed_ticket_event
         WHERE type IN ('ManagedMergeBranchSynced','ManagedMergeBranchSyncConflict')`,
      ),
    )
    expect(Number(syncedEvents.rows[0]?.count ?? 0)).toBeGreaterThanOrEqual(5)
    expect(queueBusyObserved.queueBusy + queueBusyObserved.syncPipelineBusy).toBeGreaterThan(0)
  })
})
