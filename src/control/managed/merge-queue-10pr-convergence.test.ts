import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { observeThenEvaluateDelivery } from '../../acceptance/delivery-step.js'
import type { PullRequestGateway, PullRequestMergeGateway } from '../../contracts/git-provider.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import type { RequiredCheckGateway } from '../../contracts/required-checks.js'
import { asOwner, closePool } from '../../fact/db.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import type { JstackRoutePackage } from '../../generated/managed.js'
import {
  createAndDriveToPrReady,
  git,
  NOW,
  run,
  setupRepoFixture,
} from '../../test-support/merge-queue-ownership-test-utils.js'
import { fixtureRoutePackage } from '../../test-support/route-test-utils.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { evaluateAndQueueMergeForReadyTicket } from './merge-controller.js'
import { getManagedTicketTask } from './ticket-store.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 60_000 })

const tempDirs: string[] = []

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

afterAll(closePool)

describe('#419 10 并发同分支 PR 自主收敛', () => {
  it('10 并发同分支 PR + 外部主干持续推进 + 跨仓库并行 + remote_mirror 精确基线溯源全部自主收敛', {
    timeout: 180_000,
  }, async () => {
    const startMs = Date.now()
    const dir = await mkdtemp(join(tmpdir(), 'keel-419-scale10-'))
    tempDirs.push(dir)
    const repoA = await setupRepoFixture(dir, { suffix: 'main10' })
    const repoB = await setupRepoFixture(dir, { suffix: 'other1' })

    // 额外验证一条 remote_mirror 入口 workflow 的精确远端 SHA 溯源事件与主工作区零污染
    const mirrorPkg = fixtureRoutePackage({
      completionTarget: 'pr_ready',
    }) as unknown as JstackRoutePackage
    const mirrorPkgPath = join(dir, 'mirror-pkg.json')
    await writeFile(mirrorPkgPath, JSON.stringify(mirrorPkg))
    const mirrorWf = await createManagedWorkflow(
      repoA.repoId,
      mirrorPkgPath,
      'remote mirror audit',
      {
        baselineSource: 'remote_mirror',
        scopePaths: ['src'],
        worktreeRoot: repoA.worktreeRoot,
      },
    )
    if (!mirrorWf.ok) throw new Error(mirrorWf.error.detail)
    const mirrorEvent = (
      await asOwner((c) =>
        c.query<{ payload: Record<string, unknown> }>(
          `SELECT payload FROM managed_workflow_event
           WHERE workflow_id=$1 AND type='ManagedWorkflowBound'
           ORDER BY seq DESC LIMIT 1`,
          [mirrorWf.value],
        ),
      )
    ).rows[0]?.payload
    expect(mirrorEvent?.baselineSource).toBe('remote_mirror')
    expect(mirrorEvent?.baselineCommit).toBe(repoA.initialBaseSha)
    expect(await git(repoA.root, 'rev-parse', 'HEAD')).toBe(repoA.initialBaseSha)

    // 创建 10 个 repoA/main 并发单与 1 个 repoB/main 独立单，全部先推 PR 再统一跑 checks
    const totalA = 10
    const ticketsA: Array<{ workflowId: string; taskId: string; worker: ManagedWorkflowWorker }> =
      []
    for (let i = 1; i <= totalA; i++) {
      const idx = String(i).padStart(2, '0')
      const driven = await createAndDriveToPrReady(dir, repoA, {
        file: `src/feature_${idx}.ts`,
        content: `export const feature${idx} = ${i}\n`,
        title: `feature ${idx}`,
        skipChecks: true,
      })
      ticketsA.push(driven)
    }
    const ticketB = await createAndDriveToPrReady(dir, repoB, {
      file: 'src/cross_repo.ts',
      content: 'export const crossRepo = true\n',
      title: 'cross repo feature',
      skipChecks: true,
    })

    const compositeGateway: PullRequestGateway &
      PullRequestStateGateway &
      PullRequestMergeGateway &
      RequiredCheckGateway = {
      createPullRequest: (input) =>
        (input.repoId === repoB.repoId ? repoB.hub : repoA.hub).createPullRequest(input),
      observeRequiredChecks: (input) =>
        (input.repoId === repoB.repoId ? repoB.hub : repoA.hub).observeRequiredChecks(input),
      getPullRequest: (input) =>
        (input.repoId === repoB.repoId ? repoB.hub : repoA.hub).getPullRequest(input),
      listPullRequestFiles: (input) =>
        (input.repoId === repoB.repoId ? repoB.hub : repoA.hub).listPullRequestFiles(input),
      mergePullRequest: (input) =>
        (input.repoId === repoB.repoId ? repoB.hub : repoA.hub).mergePullRequest(input),
      deleteBranch: (input) =>
        (input.repoId === repoB.repoId ? repoB.hub : repoA.hub).deleteBranch(input),
    }

    for (let i = 0; i < totalA + 1; i++) {
      const chk = await observeThenEvaluateDelivery(
        {
          checks: compositeGateway,

          now: () => NOW,
        },
        { pullRequestStates: compositeGateway },
      )
      if (!chk.ok || chk.value === null) throw new Error('initial check gateway failed')
    }

    // 注入 1 次外部主干提交（模拟高并发期间外部 PR 合入 main）
    const extDir = join(dir, 'ext-main')
    await run('git', ['clone', '-b', 'main', repoA.remote, extDir])
    await git(extDir, 'config', 'user.name', 'External Bot')
    await git(extDir, 'config', 'user.email', 'ext@example.test')
    await writeFile(join(extDir, 'src', 'external.ts'), 'export const externalAdvance = 1\n')
    await git(extDir, 'add', '-A')
    await git(extDir, 'commit', '-m', 'chore: external PR landed')
    await git(extDir, 'push', 'origin', 'main')

    const allDrivers = [...ticketsA, ticketB]
    let stepMinute = 1
    let crossRepoMergedTick = -1

    for (let round = 0; round < 90; round++) {
      const nowIso = new Date(Date.parse(NOW) + stepMinute * 30_000).toISOString()
      stepMinute += 1

      // 推进处于 READY/RUNNING（merge_sync 后重验）的任务回到 WAITING_GATEWAY
      for (const drv of allDrivers) {
        const cur = await getManagedTicketTask(drv.taskId)
        if (cur !== null && (cur.status === 'READY' || cur.status === 'RUNNING')) {
          const t = await tickManagedWorkflow(drv.worker, drv.workflowId)
          if (!t.ok) throw new Error(t.error.detail)
        }
      }

      // 执行就绪的 merge_pr / 同步重推 push_and_pr
      for (let g = 0; g < 6; g++) {
        const gwRes = await runActionGatewayOnce({
          push: new GitCliPushGateway(null),
          pullRequests: compositeGateway,
          pullRequestStates: compositeGateway,
          pullRequestMerge: compositeGateway,
          now: () => nowIso,
        })
        if (!gwRes.ok) throw new Error(gwRes.error.detail)
        if (gwRes.value === null) break
      }

      // 观测 checks
      for (let cStep = 0; cStep < 6; cStep++) {
        const chkRes = await observeThenEvaluateDelivery(
          {
            checks: compositeGateway,

            now: () => nowIso,
          },
          { pullRequestStates: compositeGateway },
        )
        if (!chkRes.ok) throw new Error(chkRes.error.detail)
        if (chkRes.value === null) break
      }

      // 评估合并队列（包含跨仓 repoB，按 repoId 路由远端状态网关）
      const qAll = await evaluateAndQueueMergeForReadyTicket({
        pullRequestStates: compositeGateway,
        now: () => nowIso,
      })
      if (!qAll.ok) throw new Error(qAll.error.detail)

      const bState = await getManagedTicketTask(ticketB.taskId)
      if (bState?.status === 'MERGED' && crossRepoMergedTick === -1) {
        crossRepoMergedTick = round
      }

      const states = await Promise.all(allDrivers.map((d) => getManagedTicketTask(d.taskId)))
      const abnormal = states.find(
        (s) =>
          s !== null &&
          (s.status === 'PAUSED' || s.status === 'FAILED' || s.status === 'WAITING_HUMAN'),
      )
      if (abnormal !== undefined && abnormal !== null) {
        throw new Error(
          `unexpected non-convergent state round=${round} task=${abnormal.id} status=${abnormal.status} err=${abnormal.last_error}`,
        )
      }
      if (states.every((s) => s?.status === 'MERGED')) break
    }

    const finalA = await Promise.all(ticketsA.map((d) => getManagedTicketTask(d.taskId)))
    const finalB = await getManagedTicketTask(ticketB.taskId)
    let totalPureBaseSyncs = 0
    let totalConflictSyncs = 0
    let maxAttempts = 0
    let semanticReworkCount = 0
    let humanWaitCount = 0

    for (const row of finalA) {
      expect(row?.status).toBe('MERGED')
      expect(row?.rework_count).toBe(0)
      maxAttempts = Math.max(maxAttempts, row?.attempts ?? 0)
      semanticReworkCount += row?.rework_count ?? 0
      const ms = (row?.handoff as { merge_sync?: Record<string, unknown> } | null)?.merge_sync
      totalPureBaseSyncs +=
        typeof ms?.pure_base_sync_count === 'number' ? ms.pure_base_sync_count : 0
      totalConflictSyncs += typeof ms?.conflict_sync_count === 'number' ? ms.conflict_sync_count : 0
      if (row?.status === 'WAITING_HUMAN') humanWaitCount += 1
    }
    expect(finalB?.status).toBe('MERGED')
    expect(totalConflictSyncs).toBe(0)
    expect(semanticReworkCount).toBe(0)
    expect(humanWaitCount).toBe(0)
    expect(crossRepoMergedTick).toBeLessThanOrEqual(2)

    // 确认 bare remote main 真实包含全部 10 个功能文件与外部提交
    const verifyClone = join(dir, 'verify-final')
    await run('git', ['clone', '-b', 'main', repoA.remote, verifyClone])
    const treeFiles = (await git(verifyClone, 'ls-files')).split('\n')
    expect(treeFiles).toContain('src/external.ts')
    for (let i = 1; i <= totalA; i++) {
      expect(treeFiles).toContain(`src/feature_${String(i).padStart(2, '0')}.ts`)
    }

    const elapsedMs = Date.now() - startMs
    console.info(
      `[419-BENCHMARK] completed_repoA=${totalA}/${totalA} cross_repo=${finalB?.status} cross_repo_round=${crossRepoMergedTick} total_pure_base_syncs=${totalPureBaseSyncs} conflicts=${totalConflictSyncs} max_ticket_attempts=${maxAttempts} semantic_rework=${semanticReworkCount} human_waits=${humanWaitCount} elapsed_ms=${elapsedMs}`,
    )
  })
})
