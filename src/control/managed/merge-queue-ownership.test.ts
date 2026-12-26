import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { observeThenEvaluateDelivery } from '../../acceptance/delivery-step.js'
import { err, makeError, ok, type Result, withOperationalFact } from '../../contracts/errors.js'
import type {
  PullRequestMergeGateway,
  PullRequestMergeQueueEnqueueInput,
} from '../../contracts/git-provider.js'
import type {
  PullRequestMergeQueueSnapshot,
  PullRequestState,
  PullRequestStateGateway,
} from '../../contracts/pull-request-state.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import { GitHubProvider } from '../../fact/github-provider.js'
import {
  type BareRemotePrHub,
  createAndDriveToPrReady,
  git,
  NOW,
  run,
  setupRepoFixture,
} from '../../test-support/merge-queue-ownership-test-utils.js'
import { authorizeAction } from './action-authorization.js'
import {
  reconcileAction,
  reconcileUncertainActions,
  runActionGatewayOnce,
} from './action-gateway.js'
import { resetTaskForMergeBranchSync } from './action-merge-store.js'
import {
  claimActionOutbox,
  getActionOutbox,
  getExecutionPermit,
  issuePermit,
  markActionExecuting,
} from './action-store.js'
import { HIGH_AUTONOMY_MAX_ATTEMPTS } from './autonomy-policy.js'
import { evaluateAndQueueMergeForReadyTicket } from './merge-controller.js'
import {
  acquireMergeQueueSlotInTx,
  getActiveMergeQueueSlot,
  releaseMergeQueueSlotInTx,
} from './merge-queue-store.js'
import { resolveManagedPrDecision } from './pr-decision-control.js'
import { getManagedTicketTask } from './ticket-store.js'
import { tickManagedWorkflow } from './workflow-runtime.js'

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

describe('#419 合并队列所有权、UNCERTAIN 对账、能力探测与 10 并发自主收敛', () => {
  it('槽位过期接管后旧 intent（自动与人工放行路径）均在 permit/merge 前被拒绝并 MT-066 安全回队；同任务续租免疫迟到释放，跨 holder 不继承 base/tree，且拦截同 base 震荡', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-419-ownership-'))
    tempDirs.push(dir)
    const repo = await setupRepoFixture(dir, { suffix: 'own' })

    const tA = await createAndDriveToPrReady(dir, repo, {
      file: 'src/a.ts',
      content: 'export const a = 1\n',
      title: 'task A',
      gatewayNow: '2026-11-11T00:00:00.000Z',
      skipChecks: true,
    })
    const tB = await createAndDriveToPrReady(dir, repo, {
      file: 'src/b.ts',
      content: 'export const b = 1\n',
      title: 'task B',
      gatewayNow: '2026-11-11T00:00:05.000Z',
      skipChecks: true,
    })

    // 两张单先均完成 checks（首张 A 通过 check 后即自动获取合并队列槽位进入 MERGING）
    const chkA = await observeThenEvaluateDelivery(
      {
        checks: repo.hub,

        now: () => '2026-11-11T00:00:01.000Z',
      },
      { pullRequestStates: repo.hub },
    )
    expect(chkA.ok && chkA.value?.status).toBe('READY')
    const chkB = await observeThenEvaluateDelivery(
      {
        checks: repo.hub,

        now: () => '2026-11-11T00:00:10.000Z',
      },
      { pullRequestStates: repo.hub },
    )
    expect(chkB.ok && chkB.value?.status).toBe('READY')

    const slotGen1 = await getActiveMergeQueueSlot(repo.repoId, 'main', NOW)
    expect(slotGen1?.holder_task_id).toBe(tA.taskId)
    expect(slotGen1?.lease_generation).toBe(1)

    // 300s 后租约过期，B 以空 base_sha / integration_tree_sha 接管槽位，绝不可 COALESCE 继承 A 的值
    const EXPIRED = '2026-11-11T00:06:00.000Z'
    const bTakeover = await asRole('keel_control', (c) =>
      acquireMergeQueueSlotInTx(c, {
        repoId: repo.repoId,
        baseBranch: 'main',
        holderTaskId: tB.taskId,
        holderHeadSha: '1'.repeat(40),
        baseSha: null,
        integrationTreeSha: null,
        now: EXPIRED,
      }),
    )
    expect(bTakeover.acquired).toBe(true)
    if (bTakeover.acquired) {
      expect(bTakeover.slot.lease_generation).toBe(2)
      expect(bTakeover.slot.base_sha).toBeNull()
      expect(bTakeover.slot.integration_tree_sha).toBeNull()
    }

    // 迟到的旧租约释放（使用 Gen1 leaseToken）不得误删 Gen2 的新租约
    if (slotGen1 === null) throw new Error('missing slotGen1')
    const lateRelease = await asRole('keel_control', (c) =>
      releaseMergeQueueSlotInTx(c, {
        repoId: repo.repoId,
        baseBranch: 'main',
        leaseToken: slotGen1.lease_token,
      }),
    )
    expect(lateRelease).toBe(false)
    const afterLateRelease = await getActiveMergeQueueSlot(repo.repoId, 'main', EXPIRED)
    expect(afterLateRelease?.holder_task_id).toBe(tB.taskId)

    // A 迟到进入 ActionGateway：必须在签发 ExecutionPermit 与 PUT /merge 前被拒绝，并 MT-066 回到 PR_READY
    const aMergeCountBefore = repo.hub.mergeCalls.length
    const runStaleA = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: repo.hub,
      pullRequestMerge: repo.hub,
      now: () => EXPIRED,
    })
    expect(runStaleA.ok && runStaleA.value?.status).toBe('BLOCKED')
    expect(repo.hub.mergeCalls).toHaveLength(aMergeCountBefore)

    const stalePermits = await asOwner((c) =>
      c.query<{ c: number }>(
        `SELECT COUNT(*)::int AS c FROM managed_execution_permit p
         JOIN managed_action_intent i ON i.id=p.action_intent_id
         WHERE i.task_id=$1 AND i.action='merge_pr'`,
        [tA.taskId],
      ),
    )
    expect(stalePermits.rows[0]?.c).toBe(0)

    const tAAfterStale = await getManagedTicketTask(tA.taskId)
    expect(tAAfterStale?.status).toBe('PR_READY')

    // 清空 B 的占位并用人工放行路径验证同样受槽位代次保护且回队后不需二次人工审批
    await asRole('keel_control', (c) =>
      releaseMergeQueueSlotInTx(c, { repoId: repo.repoId, baseBranch: 'main' }),
    )
    const tARowNow = await getManagedTicketTask(tA.taskId)
    expect(tARowNow?.status).toBe('PR_READY')
    const prANum = (
      (await getManagedTicketTask(tA.taskId))?.handoff as {
        pull_request?: { number?: number }
      } | null
    )?.pull_request?.number
    const prA = prANum === undefined ? undefined : repo.hub.prsByNumber.get(prANum)
    if (prA === undefined) throw new Error('missing PR 101')
    const manualApprove = await resolveManagedPrDecision({
      taskId: tA.taskId,
      decision: 'approve',
      headSha: prA.headSha,
      reason: '人工放行测试',
      actorId: 'owner-419',
      now: EXPIRED,
    })
    expect(manualApprove.ok).toBe(true)

    // 人工放行后再次过期被 B 抢占 -> A 被安全回队至 PR_READY 且保留 pr_decision_approval -> B 完成后 A 自动重入队完成合并
    const EXPIRED_2 = '2026-11-11T00:12:00.000Z'
    const bTakeover2 = await asRole('keel_control', (c) =>
      acquireMergeQueueSlotInTx(c, {
        repoId: repo.repoId,
        baseBranch: 'main',
        holderTaskId: tB.taskId,
        holderHeadSha: '2'.repeat(40),
        now: EXPIRED_2,
      }),
    )
    expect(bTakeover2.acquired).toBe(true)

    const staleManualRun = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: repo.hub,
      pullRequestMerge: repo.hub,
      now: () => EXPIRED_2,
    })
    expect(staleManualRun.ok && staleManualRun.value?.status).toBe('BLOCKED')
    expect((await getManagedTicketTask(tA.taskId))?.status).toBe('PR_READY')

    // 释放 B 后，A 自动重入队（复用已保留的人工批准决策）并完成合并
    await asRole('keel_control', (c) =>
      releaseMergeQueueSlotInTx(c, { repoId: repo.repoId, baseBranch: 'main' }),
    )
    const requeuedA = await evaluateAndQueueMergeForReadyTicket({
      taskId: tA.taskId,
      pullRequestStates: repo.hub,
      now: () => '2026-11-11T00:13:00.000Z',
    })
    expect(requeuedA.ok && requeuedA.value[0]?.outcome).toBe('MERGING')
    const mergedA = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: repo.hub,
      pullRequestMerge: repo.hub,
      now: () => '2026-11-11T00:13:10.000Z',
    })
    expect(mergedA.ok && mergedA.value?.status).toBe('SUCCEEDED')
    expect((await getManagedTicketTask(tA.taskId))?.status).toBe('MERGED')

    // 反震荡校验：同一 baseSha 第二次调用纯机械 merge_sync 直接阻断为 PAUSED (MERGE_SYNC_OSCILLATION)
    const tBOsc = await getManagedTicketTask(tB.taskId)
    if (tBOsc === null) throw new Error('missing tB')
    await evaluateAndQueueMergeForReadyTicket({
      taskId: tB.taskId,
      pullRequestStates: repo.hub,
      now: () => '2026-11-11T00:14:00.000Z',
    })
    const claimed = await claimActionOutbox('2026-11-11T00:14:10.000Z')
    if (claimed === null) throw new Error('missing claimed B')
    const prBNum = (
      (await getManagedTicketTask(tB.taskId))?.handoff as {
        pull_request?: { number?: number }
      } | null
    )?.pull_request?.number
    const prB = prBNum === undefined ? undefined : repo.hub.prsByNumber.get(prBNum)
    if (prB === undefined) throw new Error('missing PR B')
    const auth = authorizeAction(
      {
        project_id: repo.repoId,
        action: 'merge_pr',
        environment: 'production',
        reversibility: 'partially_reversible',
        affected_resources: [repo.remoteUrl, 'base:main'],
        attempts: 0,
        usage: { tokens: 0, cost_usd: 0 },
        available_evidence: ['diff', 'verify', 'review', 'checks'],
        now: '2026-11-11T00:14:10.000Z',
      },
      [repo.policy],
    )
    if (!auth.ok) throw new Error(auth.reason)
    const permit1 = await issuePermit(claimed, auth, '2026-11-11T00:14:10.000Z')
    await markActionExecuting(claimed, permit1, '2026-11-11T00:14:10.000Z', 'legacy_direct')
    const dupBase = repo.initialBaseSha
    const s1 = await resetTaskForMergeBranchSync(
      claimed,
      permit1,
      { status: 'synced', baseSha: dupBase, headSha: claimed.intent.head_sha },
      '2026-11-11T00:14:20.000Z',
    )
    expect(s1.ok && s1.value.status).toBe('READY')
    // 直接伪造再次以相同 baseSha 触发 sync -> 触发 MERGE_SYNC_OSCILLATION 暂停
    await asRole('keel_control', async (c) => {
      await c.query(`UPDATE managed_ticket_task SET status='MERGING' WHERE id=$1`, [tB.taskId])
      const prevOutbox = await getActionOutbox(claimed.outbox.id, c)
      if (prevOutbox?.status === 'FAILED') {
        await c.query(`UPDATE managed_action_outbox SET status='PENDING' WHERE id=$1`, [
          prevOutbox.id,
        ])
      }
    })
    const claimed2 = await claimActionOutbox('2026-11-11T00:15:00.000Z')
    if (claimed2 === null) throw new Error('missing claimed2 B')
    const auth2 = authorizeAction(
      {
        project_id: repo.repoId,
        action: 'merge_pr',
        environment: 'production',
        reversibility: 'partially_reversible',
        affected_resources: [repo.remoteUrl, 'base:main'],
        attempts: 0,
        usage: { tokens: 0, cost_usd: 0 },
        available_evidence: ['diff', 'verify', 'review', 'checks'],
        now: '2026-11-11T00:15:00.000Z',
      },
      [repo.policy],
    )
    if (!auth2.ok) throw new Error(auth2.reason)
    const permit2 = await issuePermit(claimed2, auth2, '2026-11-11T00:15:00.000Z')
    await markActionExecuting(claimed2, permit2, '2026-11-11T00:15:00.000Z', 'legacy_direct')
    const s2 = await resetTaskForMergeBranchSync(
      claimed2,
      permit2,
      { status: 'synced', baseSha: dupBase, headSha: prB.headSha },
      '2026-11-11T00:15:10.000Z',
    )
    expect(s2.ok && s2.value.status).toBe('PAUSED')
    expect((await getManagedTicketTask(tB.taskId))?.last_error).toContain('MERGE_SYNC_OSCILLATION')
  })

  it.each(['merged', 'closed'] as const)(
    '#592 最终回查：迟到 %s 不能结算旧尝试，刷新后只处理当前许可',
    async (terminalState) => {
      const dir = await mkdtemp(join(tmpdir(), 'keel-592-merge-settlement-binding-'))
      tempDirs.push(dir)
      const repo = await setupRepoFixture(dir, { suffix: 'merge-settlement-binding' })
      const ticket = await createAndDriveToPrReady(dir, repo, {
        file: 'src/binding.ts',
        content: 'export const binding = 1\n',
        title: 'merge settlement binding',
      })

      repo.hub.onMergeHook = async () => err(makeError('RUN_TIMEOUT', '隔离夹具丢失合并响应'))
      const gateway = {
        push: new GitCliPushGateway(null),
        pullRequests: repo.hub,
        pullRequestStates: repo.hub,
        pullRequestMerge: repo.hub,
      }
      const first = await runActionGatewayOnce({ ...gateway, now: () => NOW })
      expect(first).toMatchObject({ ok: true, value: { status: 'UNCERTAIN' } })
      if (!first.ok || first.value === null) throw new Error('缺少初次直合回执')
      const outboxId = first.value.outboxId
      const previous = await getActionOutbox(outboxId)
      if (previous?.permit_id == null) throw new Error('初次直合需要绑定许可')

      function pending<T>() {
        let resolve: (value: T) => void = () => {
          throw new Error('隔离测试同步点未初始化')
        }
        const promise = new Promise<T>((done) => {
          resolve = done
        })
        return { promise, resolve }
      }

      const selected = pending<void>()
      const reply = pending<Result<PullRequestState>>()
      const beforeRetry = '2026-11-11T00:01:00.000Z'
      const retry = '2026-11-11T00:01:01.000Z'
      const fresh = '2026-11-11T00:01:02.000Z'
      const staleRead = reconcileAction(outboxId, {
        ...gateway,
        now: () => beforeRetry,
        pullRequestStates: {
          getPullRequest: async () => {
            selected.resolve(undefined)
            return reply.promise
          },
        },
      })
      try {
        await Promise.race([
          selected.promise,
          staleRead.then(() => {
            throw new Error('旧尝试未进入预期回查')
          }),
        ])
        expect(
          await reconcileAction(outboxId, { ...gateway, now: () => beforeRetry }),
        ).toMatchObject({
          ok: true,
          value: { status: 'PENDING' },
        })
        expect(await runActionGatewayOnce({ ...gateway, now: () => retry })).toMatchObject({
          ok: true,
          value: { outboxId, status: 'UNCERTAIN' },
        })
        const newer = await getActionOutbox(outboxId)
        if (newer?.permit_id == null) throw new Error('新直合需要绑定新许可')
        expect(newer.attempts).toBe(previous.attempts + 1)
        expect(newer.fence).toBeGreaterThan(previous.fence)
        expect(newer.permit_id).not.toBe(previous.permit_id)
        const oldPermit = await getExecutionPermit(previous.permit_id)
        const currentPermit = await getExecutionPermit(newer.permit_id)
        const taskBeforeLateRead = await getManagedTicketTask(ticket.taskId)
        const slotBeforeLateRead = await getActiveMergeQueueSlot(repo.repoId, 'main', retry)
        expect(slotBeforeLateRead).not.toBeNull()
        expect(oldPermit?.status).toBe('REVOKED')
        expect(currentPermit?.status).toBe('VALID')

        const pr = repo.hub.prsByNumber.values().next().value
        if (pr === undefined) throw new Error('缺少隔离 PR')
        const mergeSha = terminalState === 'merged' ? await repo.hub.commitSquashToBare(pr) : null
        if (terminalState === 'closed') pr.closed = true
        reply.resolve(
          await repo.hub.getPullRequest({
            repoId: repo.repoId,
            remoteUrl: repo.remoteUrl,
            number: pr.number,
          }),
        )
        expect(await staleRead).toMatchObject({
          ok: false,
          error: { kind: 'CONFLICT', detail: expect.stringContaining('选择的尝试已变化') },
        })
        expect(await getActionOutbox(outboxId)).toEqual(newer)
        expect(await getExecutionPermit(previous.permit_id)).toEqual(oldPermit)
        expect(await getExecutionPermit(newer.permit_id)).toEqual(currentPermit)
        expect(await getManagedTicketTask(ticket.taskId)).toEqual(taskBeforeLateRead)
        expect(await getActiveMergeQueueSlot(repo.repoId, 'main', retry)).toEqual(
          slotBeforeLateRead,
        )

        const observed = await reconcileUncertainActions({ ...gateway, now: () => fresh })
        const task = await getManagedTicketTask(ticket.taskId)
        if (terminalState === 'merged') {
          expect(observed).toMatchObject({
            ok: true,
            value: [{ outboxId, status: 'SUCCEEDED', prNumber: pr.number }],
          })
          expect(await getActionOutbox(outboxId)).toMatchObject({
            status: 'SUCCEEDED',
            permit_id: newer.permit_id,
            result: { merge: { merge_sha: mergeSha, branch_deleted: false }, reconciled: true },
          })
          expect(await getExecutionPermit(newer.permit_id)).toMatchObject({ status: 'CONSUMED' })
          expect(task?.status).toBe('MERGED')
        } else {
          expect(observed).toMatchObject({ ok: true, value: [{ outboxId, status: 'FAILED' }] })
          expect(await getActionOutbox(outboxId)).toMatchObject({
            status: 'FAILED',
            permit_id: newer.permit_id,
          })
          expect(await getExecutionPermit(newer.permit_id)).toMatchObject({ status: 'REVOKED' })
          expect(task?.status).toBe('CANCELLED')
        }
        expect(await getExecutionPermit(previous.permit_id)).toEqual(oldPermit)
        expect(await getActiveMergeQueueSlot(repo.repoId, 'main', fresh)).toBeNull()
        expect(repo.hub.mergeCalls).toHaveLength(2)
        expect(repo.hub.deletedBranches).toEqual([])
      } finally {
        reply.resolve(err(makeError('RUN_CANCELLED', '隔离测试结束')))
        await staleRead.catch(() => undefined)
      }
    },
  )

  it('UNCERTAIN 阻塞过期接管、并对账迟到成功（含 GET open -> 重试 PUT 409 后补读已合入），拒绝错误 headSha 虚假核销', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-419-uncertain-'))
    tempDirs.push(dir)
    const repo = await setupRepoFixture(dir, { suffix: 'unc' })

    const tA = await createAndDriveToPrReady(dir, repo, {
      file: 'src/ua.ts',
      content: 'export const ua = 1\n',
      title: 'uncertain A',
      gatewayNow: '2026-11-11T00:00:00.000Z',
      skipChecks: true,
    })
    const tB = await createAndDriveToPrReady(dir, repo, {
      file: 'src/ub.ts',
      content: 'export const ub = 1\n',
      title: 'uncertain B',
      gatewayNow: '2026-11-11T00:00:05.000Z',
      skipChecks: true,
    })
    await observeThenEvaluateDelivery(
      {
        checks: repo.hub,

        now: () => '2026-11-11T00:00:01.000Z',
      },
      { pullRequestStates: repo.hub },
    )
    await observeThenEvaluateDelivery(
      {
        checks: repo.hub,

        now: () => '2026-11-11T00:00:10.000Z',
      },
      { pullRequestStates: repo.hub },
    )

    // 注入：PUT /merge 先超时返回 NETWORK_ERROR（远端实际延迟成功，或第一次对账仍 open、第二次 PUT 返回 409 但远端已合入）
    let mode: 'late_commit_after_reconcile_open' | 'normal' = 'late_commit_after_reconcile_open'
    repo.hub.onMergeHook = async (input, pr) => {
      if (mode !== 'late_commit_after_reconcile_open') return null
      if (repo.hub.mergeCalls.length === 1) {
        return err(makeError('RUN_TIMEOUT', 'GitHub merge gateway timeout'))
      }
      // 第二次重排 PUT 时模拟远端刚刚提交了第一次请求：先写入 bare 仓库并返回 409 Conflict
      await repo.hub.commitSquashToBare(pr, input.commitTitle)
      return err(makeError('CONFLICT', '409 Pull Request is already merged'))
    }

    const firstExec = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: repo.hub,
      pullRequestMerge: repo.hub,
      now: () => NOW,
    })
    expect(firstExec.ok && firstExec.value?.status).toBe('UNCERTAIN')
    if (!firstExec.ok || firstExec.value === null) throw new Error('缺少合并尝试回执')
    const firstOutbox = await getActionOutbox(firstExec.value.outboxId)
    expect(firstOutbox?.result).toMatchObject({
      merge_attempt: {
        version: 1,
        mode: 'legacy_direct',
        intent_id: firstOutbox?.action_intent_id,
        permit_id: firstOutbox?.permit_id,
        fence: firstOutbox?.fence,
      },
    })
    expect((await getManagedTicketTask(tA.taskId))?.status).toBe('PAUSED')

    // 即使超过 300s 租约边界，A 仍处于 UNCERTAIN 时 B 绝不能抢占槽位
    const AFTER_LEASE = '2026-11-11T00:07:00.000Z'
    const stolenDuringUncertain = await asRole('keel_control', (c) =>
      acquireMergeQueueSlotInTx(c, {
        repoId: repo.repoId,
        baseBranch: 'main',
        holderTaskId: tB.taskId,
        holderHeadSha: '3'.repeat(40),
        now: AFTER_LEASE,
      }),
    )
    expect(stolenDuringUncertain.acquired).toBe(false)

    // 第一轮对账：远端此时仍见 open -> 回退 PENDING 且刷新槽位租约
    const reconciledList = await reconcileUncertainActions({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: repo.hub,
      pullRequestMerge: repo.hub,
      now: () => AFTER_LEASE,
    })
    expect(reconciledList.ok && reconciledList.value[0]?.status).toBe('PENDING')
    expect((await getManagedTicketTask(tA.taskId))?.status).toBe('MERGING')

    // 第二轮执行：重发 PUT 遇 409 -> action-gateway 补读 getPullRequest 见已按同 headSha 合入 -> 幂等结算 MERGED 并释放槽位
    const retryExec = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: repo.hub,
      pullRequestMerge: repo.hub,
      now: () => '2026-11-11T00:07:20.000Z',
    })
    expect(retryExec.ok && retryExec.value?.status).toBe('SUCCEEDED')
    const retriedOutbox = await getActionOutbox(firstExec.value.outboxId)
    expect(retriedOutbox?.attempts).toBe(2)
    expect(retriedOutbox?.permit_id).not.toBe(firstOutbox?.permit_id)
    expect((await getManagedTicketTask(tA.taskId))?.status).toBe('MERGED')
    expect(
      await getActiveMergeQueueSlot(repo.repoId, 'main', '2026-11-11T00:07:20.000Z'),
    ).toBeNull()

    // B 恢复正常入队并因 A 已合入触发纯机械 merge_sync，重跑验证后完成合并
    mode = 'normal'
    const qB = await evaluateAndQueueMergeForReadyTicket({
      taskId: tB.taskId,
      pullRequestStates: repo.hub,
      now: () => '2026-11-11T00:07:30.000Z',
    })
    expect(qB.ok && qB.value[0]?.outcome).toBe('MERGING')
    const bBehind = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: repo.hub,
      pullRequestMerge: repo.hub,
      now: () => '2026-11-11T00:07:35.000Z',
    })
    expect(bBehind.ok && bBehind.value?.status).toBe('FAILED')
    expect((await getManagedTicketTask(tB.taskId))?.status).toBe('READY')

    for (let k = 0; k < 6; k++) {
      const tick = await tickManagedWorkflow(tB.worker, tB.workflowId)
      if (!tick.ok) throw new Error(tick.error.detail)
      const row = await getManagedTicketTask(tB.taskId)
      if (row?.status === 'WAITING_GATEWAY') break
    }
    const bPush = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: { createPullRequest: (input) => repo.hub.createPullRequest(input) },
      now: () => '2026-11-11T00:07:40.000Z',
    })
    expect(bPush.ok && bPush.value?.status).toBe('SUCCEEDED')
    const bChk = await observeThenEvaluateDelivery(
      {
        checks: repo.hub,

        now: () => '2026-11-11T00:07:45.000Z',
      },
      { pullRequestStates: repo.hub },
    )
    expect(bChk.ok && bChk.value?.status).toBe('READY')
    const bMerge = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: repo.hub,
      pullRequestMerge: repo.hub,
      now: () => '2026-11-11T00:07:50.000Z',
    })
    expect(bMerge.ok && bMerge.value?.status).toBe('SUCCEEDED')
    expect((await getManagedTicketTask(tB.taskId))?.status).toBe('MERGED')

    // C 验证当远端报告 merged=true 但 headSha 与 intent 不一致时，绝不虚假核销为 MERGED
    const tC = await createAndDriveToPrReady(dir, repo, {
      file: 'src/uc.ts',
      content: 'export const uc = 1\n',
      title: 'wrong headSha C',
      gatewayNow: '2026-11-11T00:08:00.000Z',
    })
    const prCNum = (
      (await getManagedTicketTask(tC.taskId))?.handoff as {
        pull_request?: { number?: number }
      } | null
    )?.pull_request?.number
    const prC = prCNum === undefined ? undefined : repo.hub.prsByNumber.get(prCNum)
    if (prC === undefined) throw new Error('missing PR C')
    prC.merged = true
    prC.mergeSha = 'f'.repeat(40)
    prC.headSha = 'e'.repeat(40)
    const bogusMerge = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: repo.hub,
      pullRequestMerge: repo.hub,
      now: () => '2026-11-11T00:08:10.000Z',
    })
    expect(bogusMerge.ok && bogusMerge.value?.status).toBe('FAILED')
    expect((await getManagedTicketTask(tC.taskId))?.status).toBe('PAUSED')
  })

  it('覆盖预检与 PUT 之间外部推进 base 的分类路由、HIGH_AUTONOMY_MAX_ATTEMPTS 对齐以及 403/404 远端能力探测降级', async () => {
    expect(HIGH_AUTONOMY_MAX_ATTEMPTS).toBe(24)

    // 1. 探测 GitHubProvider.probeMergeIntegrationCapability 在 4 类远端响应下的诚实分类
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      const url = req.url ?? ''
      if (url.includes('/acme/mq/rules/branches/')) {
        res.end(JSON.stringify([{ type: 'merge_queue' }]))
        return
      }
      if (url.includes('/acme/strict/rules/branches/')) {
        res.end(JSON.stringify([]))
        return
      }
      if (url.includes('/acme/strict/branches/main/protection')) {
        res.end(JSON.stringify({ required_status_checks: { strict: true } }))
        return
      }
      if (url.includes('/acme/loose/rules/branches/')) {
        res.end(JSON.stringify([]))
        return
      }
      if (url.includes('/acme/loose/branches/main/protection')) {
        res.end(JSON.stringify({ required_status_checks: { strict: false } }))
        return
      }
      res.statusCode = 403
      res.end(JSON.stringify({ message: 'Forbidden on GHES / read-only token' }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const addr = server.address()
      if (addr === null || typeof addr === 'string') throw new Error('bad server addr')
      const provider = new GitHubProvider({
        token: 'test-token',
        apiRoot: `http://127.0.0.1:${addr.port}`,
      })

      const cMq = await provider.probeMergeIntegrationCapability({
        repoId: randomUUID(),
        remoteUrl: 'https://github.com/acme/mq.git',
        baseBranch: 'main',
      })
      expect(cMq.ok && cMq.value.mode).toBe('native_merge_queue')
      expect(cMq.ok && cMq.value.atomicBaseBinding).toBe(true)
      expect(cMq.ok && cMq.value.residualRisk).toBeNull()

      const cStrict = await provider.probeMergeIntegrationCapability({
        repoId: randomUUID(),
        remoteUrl: 'https://github.com/acme/strict.git',
        baseBranch: 'main',
      })
      expect(cStrict.ok && cStrict.value.mode).toBe('strict_required_checks')
      expect(cStrict.ok && cStrict.value.atomicBaseBinding).toBe(true)

      const cLoose = await provider.probeMergeIntegrationCapability({
        repoId: randomUUID(),
        remoteUrl: 'https://github.com/acme/loose.git',
        baseBranch: 'main',
      })
      expect(cLoose.ok && cLoose.value.mode).toBe('rest_expected_head')
      expect(cLoose.ok && cLoose.value.atomicBaseBinding).toBe(false)
      expect(cLoose.ok && cLoose.value.residualRisk).toBe(
        'external_base_advance_between_precheck_and_put',
      )

      const cGhes = await provider.probeMergeIntegrationCapability({
        repoId: randomUUID(),
        remoteUrl: 'https://github.com/acme/ghes403.git',
        baseBranch: 'main',
      })
      expect(cGhes.ok && cGhes.value.mode).toBe('rest_expected_head_unverified')
      expect(cGhes.ok && cGhes.value.atomicBaseBinding).toBe(false)
      expect(cGhes.ok && cGhes.value.residualRisk).toBe(
        'external_base_advance_between_precheck_and_put',
      )
    } finally {
      server.close()
    }

    // 2. 注入最终预检与 PUT 之间外部推进 base -> 触发 behind 拒绝 -> 机械同步而不扣语义返工
    const dir = await mkdtemp(join(tmpdir(), 'keel-419-between-'))
    tempDirs.push(dir)
    const repo = await setupRepoFixture(dir, { suffix: 'btw' })
    const probe = vi.fn(async () =>
      ok({
        mode: 'native_merge_queue' as const,
        atomicBaseBinding: true,
        nativeMergeQueueEnabled: true,
        strictRequiredStatusChecks: null,
        residualRisk: null,
        reason: 'isolated synthetic provider reports the capability',
      }),
    )
    const stateWithNativeCapability = (hub: BareRemotePrHub): PullRequestStateGateway => ({
      getPullRequest: hub.getPullRequest.bind(hub),
      listPullRequestFiles: hub.listPullRequestFiles.bind(hub),
      probeMergeIntegrationCapability: probe,
    })
    // 能力标签为 native 的独立正对照，没有外部推进时仍走现行 merge 入口。
    const stable = await setupRepoFixture(dir, { suffix: 'native-stable' })
    const stableTask = await createAndDriveToPrReady(dir, stable, {
      file: 'src/stable-native.ts',
      content: 'export const nativeCase = 1\n',
      title: 'native metadata with stable base',
      checkPullRequestStates: stateWithNativeCapability(stable.hub),
    })
    expect(probe).toHaveBeenCalledOnce()
    const stableQueued = await getManagedTicketTask(stableTask.taskId)
    expect(stableQueued).toMatchObject({
      status: 'MERGING',
      handoff: {
        integration_assurance: { mode: 'native_merge_queue', native_merge_queue_enabled: true },
      },
    })
    if (!stableQueued) throw new Error('missing stable current-head merge task')
    const currentHead = await git(stableQueued.worktree_path, 'rev-parse', 'HEAD')
    const stableMerge = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: stable.hub,
      pullRequestStates: stable.hub,
      pullRequestMerge: stable.hub,
      now: () => '2026-11-11T00:01:00.000Z',
    })
    expect(stableMerge.ok && stableMerge.value?.status).toBe('SUCCEEDED')
    expect(stable.hub.mergeCalls).toEqual([
      expect.objectContaining({ expectedHeadSha: currentHead }),
    ])
    expect(await git(stable.remote, 'show', 'main:src/stable-native.ts')).toBe(
      'export const nativeCase = 1',
    )
    probe.mockClear()

    const t1 = await createAndDriveToPrReady(dir, repo, {
      file: 'src/btw.ts',
      content: 'export const btw = 1\n',
      title: 'between window',
      checkPullRequestStates: stateWithNativeCapability(repo.hub),
    })
    expect(probe).toHaveBeenCalledOnce()
    const intentTask = await getManagedTicketTask(t1.taskId)
    expect(intentTask).toMatchObject({
      status: 'MERGING',
      handoff: {
        integration_assurance: { mode: 'native_merge_queue', native_merge_queue_enabled: true },
      },
    })
    expect(repo.hub.mergeCalls).toEqual([])

    // 网关观察期间外部直接推入新基线；和上面稳定基线的实际合并分开判定。
    const extDir = join(dir, 'ext-push')
    await run('git', ['clone', '-b', 'main', repo.remote, extDir])
    await git(extDir, 'config', 'user.name', 'External Dev')
    await git(extDir, 'config', 'user.email', 'ext@example.test')
    repo.hub.precheckAdvanceOnce = async (pr) => {
      await writeFile(join(extDir, 'src', 'ext.ts'), 'export const ext = 1\n')
      await git(extDir, 'add', '-A')
      await git(extDir, 'commit', '-m', 'chore: external commit during precheck->put window')
      await git(extDir, 'push', 'origin', 'main')
      pr.mergeableState = 'behind'
    }

    const gwRes = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: repo.hub,
      pullRequestMerge: repo.hub,
      now: () => '2026-11-11T00:01:00.000Z',
    })
    expect(gwRes.ok && gwRes.value?.status).toBe('FAILED')
    // 此对照在网关复查时已看到新基线，应先同步，不发起旧基线的合并。
    expect(repo.hub.mergeCalls).toEqual([])
    const afterSync = await getManagedTicketTask(t1.taskId)
    expect(afterSync?.status).toBe('READY')
    expect(afterSync?.current_stage).toBe('verify')
    expect(afterSync?.rework_count).toBe(0)
  })

  it.each(['未发送', '回执未知'] as const)(
    '原生合并队列据真实发送证据结算（%s）',
    async (boundary) => {
      const dir = await mkdtemp(join(tmpdir(), 'keel-native-dispatch-boundary-'))
      tempDirs.push(dir)
      const repo = await setupRepoFixture(dir, { suffix: 'mq-dispatch-boundary' })
      const fetchFn = vi.fn<typeof fetch>(async () => {
        throw new Error('fixture prohibits HTTP sends')
      })
      const provider = new GitHubProvider({ token: 'queue-test-token', fetchFn })
      const stateGateway: PullRequestStateGateway = {
        getPullRequest: repo.hub.getPullRequest.bind(repo.hub),
        listPullRequestFiles: repo.hub.listPullRequestFiles.bind(repo.hub),
        probeMergeIntegrationCapability: async () =>
          ok({
            mode: 'native_merge_queue',
            atomicBaseBinding: true,
            nativeMergeQueueEnabled: true,
            strictRequiredStatusChecks: true,
            residualRisk: null,
            reason: 'REST 规则显示该分支要求原生队列',
          }),
        readPullRequestMergeQueue: async (input) =>
          provider.readPullRequestMergeQueue({
            ...input,
            remoteUrl: 'https://github.example.test/acme/widget.git',
          }),
      }
      const { taskId } = await createAndDriveToPrReady(dir, repo, {
        file: 'src/mq-boundary.ts',
        content: 'export const boundary = true\n',
        title: '区分已发送和未发送',
        checkPullRequestStates: stateGateway,
      })
      const checkedAt = '2026-11-11T00:01:10.000Z'
      const current = await getActiveMergeQueueSlot(repo.repoId, 'main', checkedAt)
      expect(current?.holder_task_id).toBe(taskId)
      const result = await runActionGatewayOnce({
        push: new GitCliPushGateway(null),
        pullRequests: repo.hub,
        pullRequestStates: stateGateway,
        pullRequestMerge: {
          mergePullRequest: repo.hub.mergePullRequest.bind(repo.hub),
          deleteBranch: repo.hub.deleteBranch.bind(repo.hub),
          enqueuePullRequestMergeQueue: async (input) =>
            boundary === '未发送'
              ? provider.enqueuePullRequestMergeQueue({
                  ...input,
                  remoteUrl: 'https://github.example.test/acme/widget.git',
                })
              : err(
                  withOperationalFact(makeError('HARNESS_UNAVAILABLE', '无法确定入队响应'), {
                    provider: 'github',
                    category: 'transport_ambiguous',
                    remoteEffectUnknown: true,
                  }),
                ),
        },
        now: () => checkedAt,
      })
      expect(fetchFn).not.toHaveBeenCalled()
      expect(repo.hub.mergeCalls).toEqual([])
      if (!result.ok || result.value === null) throw new Error('fixture could not process merge')
      const task = await getManagedTicketTask(taskId)
      const outbox = await getActionOutbox(result.value.outboxId)
      const slot = await getActiveMergeQueueSlot(repo.repoId, 'main', checkedAt)
      if (boundary === '未发送') {
        expect(result.value.status).toBe('FAILED')
        expect(task?.status).toBe('PAUSED')
        expect(slot).toBeNull()
        expect(outbox).toMatchObject({
          result: {
            operational_fact: {
              category: 'dispatch_denied_before_send',
              remoteEffectUnknown: false,
            },
          },
        })
      } else {
        expect(result.value.status).toBe('UNCERTAIN')
        expect(task?.status).toBe('MERGING')
        expect(slot?.holder_task_id).toBe(taskId)
      }
    },
  )

  it('#590 原生合并队列自适应入队释放本地槽位允许兄弟入队，且能力元数据与 GraphQL 入队分离', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-590-native-dispatch-'))
    tempDirs.push(dir)
    const repo = await setupRepoFixture(dir, { suffix: 'mq-native' })
    const mqQueuedPrs = new Set<number>()
    const enqueueCalls: PullRequestMergeQueueEnqueueInput[] = []

    const probe = vi.fn(async () =>
      ok({
        mode: 'native_merge_queue' as const,
        atomicBaseBinding: true,
        nativeMergeQueueEnabled: true,
        strictRequiredStatusChecks: true,
        residualRisk: null,
        reason: 'isolated test confirms rulesets merge_queue',
      }),
    )
    const stateGw: PullRequestStateGateway = {
      getPullRequest: repo.hub.getPullRequest.bind(repo.hub),
      listPullRequestFiles: repo.hub.listPullRequestFiles.bind(repo.hub),
      probeMergeIntegrationCapability: probe,
      readPullRequestMergeQueue: async (input) => {
        const pr = await repo.hub.getPullRequest(input)
        if (!pr.ok) return pr
        const queued = mqQueuedPrs.has(input.number)
        return ok({
          repository: 'acme/mq-native',
          number: input.number,
          state: 'observed',
          headSha: pr.value.headSha ?? '0'.repeat(40),
          baseBranch: pr.value.baseBranch ?? 'main',
          branchCapability: 'enabled',
          membership: queued ? { state: 'queued', entryState: 'QUEUED' } : { state: 'not_queued' },
          mergeGroup: { state: 'group_unknown', reason: 'no_exact_group_binding' },
        } satisfies PullRequestMergeQueueSnapshot)
      },
    }
    const mergeGw: PullRequestMergeGateway = {
      mergePullRequest: repo.hub.mergePullRequest.bind(repo.hub),
      deleteBranch: repo.hub.deleteBranch.bind(repo.hub),
      enqueuePullRequestMergeQueue: async (input) => {
        enqueueCalls.push(input)
        mqQueuedPrs.add(input.prNumber)
        return ok({
          state: 'enqueued',
          entryId: `MQE_${input.prNumber}`,
          entryState: 'AWAITING_CHECKS',
          position: enqueueCalls.length,
          headSha: input.expectedHeadSha,
          baseBranch: input.expectedBaseBranch,
        })
      },
    }

    const tA = await createAndDriveToPrReady(dir, repo, {
      file: 'src/mq-a.ts',
      content: 'export const mqA = 1\n',
      title: 'MQ task A',
      checkPullRequestStates: stateGw,
    })
    // createAndDriveToPrReady 内的 runCheckGatewayOnce 已将 A 推入 MERGING 并持有槽位，现在入队 native MQ 后释放本地槽位
    expect((await getManagedTicketTask(tA.taskId))?.status).toBe('MERGING')
    const gwA = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: stateGw,
      pullRequestMerge: mergeGw,
      now: () => '2026-11-11T00:01:10.000Z',
    })
    expect(gwA.ok && gwA.value?.status).toBe('UNCERTAIN')
    // 绝不退回 REST direct PUT，也不将 200 enqueued 误标为 MERGED
    expect(repo.hub.mergeCalls).toEqual([])
    expect(enqueueCalls).toHaveLength(1)
    expect((await getManagedTicketTask(tA.taskId))?.status).toBe('MERGING')
    expect((await getManagedTicketTask(tA.taskId))?.lease_token).toBeNull()
    expect(
      await getActiveMergeQueueSlot(repo.repoId, 'main', '2026-11-11T00:01:10.000Z'),
    ).toBeNull()

    // 因为本地槽位在 A 入队 GitHub MQ 后已释放，兄弟 PR B 可以并发通过 PR_READY -> MERGING 并入队，不被 A 长期饿死
    const tB = await createAndDriveToPrReady(dir, repo, {
      file: 'src/mq-b.ts',
      content: 'export const mqB = 2\n',
      title: 'MQ task B',
      gatewayNow: '2026-11-11T00:01:20.000Z',
      checkPullRequestStates: stateGw,
    })
    expect((await getManagedTicketTask(tB.taskId))?.status).toBe('MERGING')
    const gwB = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: stateGw,
      pullRequestMerge: mergeGw,
      now: () => '2026-11-11T00:01:30.000Z',
    })
    expect(gwB.ok && gwB.value?.status).toBe('UNCERTAIN')
    expect(repo.hub.mergeCalls).toEqual([])
    expect(enqueueCalls).toHaveLength(2)

    // 真实 commit-to-bare 合并后，经对账核销 A 与 B 为 MERGED
    const taskARow = await getManagedTicketTask(tA.taskId)
    const taskBRow = await getManagedTicketTask(tB.taskId)
    const aPrNum = (taskARow?.handoff as { pull_request?: { number?: number } })?.pull_request
      ?.number
    const bPrNum = (taskBRow?.handoff as { pull_request?: { number?: number } })?.pull_request
      ?.number
    if (aPrNum === undefined || bPrNum === undefined) throw new Error('missing PR numbers')
    const recA = repo.hub.prsByNumber.get(aPrNum)
    const recB = repo.hub.prsByNumber.get(bPrNum)
    if (!recA || !recB) throw new Error('missing hub PR records')
    await repo.hub.commitSquashToBare(recA, 'merge A from native MQ')
    await repo.hub.commitSquashToBare(recB, 'merge B from native MQ')
    mqQueuedPrs.clear()

    const recon = await reconcileUncertainActions({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: stateGw,
      pullRequestMerge: mergeGw,
      now: () => '2026-11-11T00:06:00.000Z',
    })
    expect(recon.ok).toBe(true)
    expect((await getManagedTicketTask(tA.taskId))?.status).toBe('MERGED')
    expect((await getManagedTicketTask(tB.taskId))?.status).toBe('MERGED')
  })
})
