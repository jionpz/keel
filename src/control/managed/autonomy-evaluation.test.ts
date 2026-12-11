import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createConsoleHandler } from '../../cli/console.js'
import { managedMain } from '../../cli/managed.js'
import { registerRepoMain } from '../../cli/register-repo.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import type { JstackRoutePackage } from '../../generated/managed.js'
import { sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import { listenTestServer } from '../../test-support/http-server.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import {
  type AutonomyEvaluationReport,
  evaluateAutonomyProductionReadiness,
  formatAutonomyReportText,
  wilsonConfidenceInterval,
} from './autonomy-evaluation.js'
import { publishHighAutonomyPolicy } from './autonomy-policy.js'
import { revokeDelegationPolicy } from './decision-store.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 30_000 })

const run = promisify(execFile)
const NOW = new Date(Date.now() - 60_000).toISOString()
const DAY_MS = 86_400_000
const daysAgoIso = (days: number) => new Date(Date.parse(NOW) - days * DAY_MS).toISOString()

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await run('git', ['-C', cwd, ...args], {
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

async function initGitFixture(baseDir: string) {
  const realBase = await realpath(baseDir)
  const remote = join(realBase, 'remote.git')
  const remoteUrl = `file://${remote}`
  const root = join(realBase, 'repo')
  const worktreeRoot = join(realBase, 'worktrees')
  await mkdir(worktreeRoot, { recursive: true })
  await run('git', ['init', '--bare', remote])
  await run('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
  await run('git', ['init', '-b', 'main', root])
  await git(root, 'config', 'user.name', 'Keel Test')
  await git(root, 'config', 'user.email', 'keel@example.test')
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFile(join(root, 'src', 'index.ts'), 'export const value = 1\n')
  await git(root, 'add', '-A')
  await git(root, 'commit', '-m', 'initial')
  await git(root, 'remote', 'add', 'origin', remoteUrl)
  await git(root, 'push', '-u', 'origin', 'main')
  const head = await git(root, 'rev-parse', 'HEAD')
  return { remote, remoteUrl, root, worktreeRoot, head }
}

async function seedRepoAndPackage(input: {
  readonly baseDir: string
  readonly preset?: 'high_autonomy' | 'conservative'
  readonly withPolicy?: boolean
  readonly productionMode?: boolean
}): Promise<{
  readonly repoId: string
  readonly remoteUrl: string
  readonly worktreeRoot: string
  readonly head: string
  readonly pkgPath: string
  readonly pkgDigest: string
  readonly policyUuid: string | null
}> {
  const fixture = await initGitFixture(input.baseDir)
  await registerRepoMain([
    fixture.remoteUrl,
    '--default-branch',
    'main',
    '--local-path',
    fixture.root,
  ])
  const repoRow = (
    await asOwner((c) =>
      c.query<{ id: string }>('SELECT id FROM repo WHERE remote_url=$1', [fixture.remoteUrl]),
    )
  ).rows[0]
  if (repoRow === undefined) throw new Error('missing repo')
  if ((input.preset ?? 'high_autonomy') === 'high_autonomy') {
    await asOwner((c) =>
      c.query("UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1", [repoRow.id]),
    )
  }
  if (input.productionMode === true) {
    const prodRemote = `https://github.com/org/keel-prod-${repoRow.id.slice(0, 8)}.git`
    await asOwner((c) =>
      c.query('UPDATE repo SET remote_url=$2 WHERE id=$1', [repoRow.id, prodRemote]),
    )
  }

  let policyUuid: string | null = null
  if (input.withPolicy ?? true) {
    const pub = await publishHighAutonomyPolicy({
      projectId: repoRow.id,
      owner: 'owner-eval-test',
      now: NOW,
    })
    if (!pub.ok) throw new Error(pub.error.detail)
    policyUuid = pub.value.id
  }

  const pkg = fixtureRoutePackage({ completionTarget: 'merged' }) as unknown as JstackRoutePackage
  const pkgPath = join(input.baseDir, `route-pkg-${randomUUID()}.json`)
  await writeFile(pkgPath, JSON.stringify(pkg))
  const pkgDigest = sha256CanonicalJson(pkg)
  await asOwner((c) =>
    c.query(
      `INSERT INTO managed_package(digest,body) VALUES($1,$2::jsonb)
       ON CONFLICT (digest) DO NOTHING`,
      [pkgDigest, JSON.stringify(pkg)],
    ),
  )

  return {
    repoId: repoRow.id,
    remoteUrl: fixture.remoteUrl,
    worktreeRoot: fixture.worktreeRoot,
    head: fixture.head,
    pkgPath,
    pkgDigest,
    policyUuid,
  }
}

async function seedSyntheticCohort(input: {
  readonly repoId: string
  readonly pkgDigest: string
  readonly head: string
  readonly count: number
  readonly unattendedCount: number
  readonly humanConfirmedDoneCount?: number
  readonly pausedWithoutRequestCount?: number
  readonly bypassReviewStageCount?: number
  readonly windowSpanDays?: number
  readonly completedAt?: string
  readonly productionMode?: boolean
}): Promise<readonly string[]> {
  const baseMs = Date.parse(input.completedAt ?? NOW)
  const spanDays = input.windowSpanDays ?? 33
  const humanDone = input.humanConfirmedDoneCount ?? 0
  const pausedCount = input.pausedWithoutRequestCount ?? 0
  const bypassCount = input.bypassReviewStageCount ?? 0
  const isProdFixture = input.productionMode === true

  const taskIds: string[] = []
  await asRole('keel_control', async (c) => {
    for (let i = 0; i < input.count; i++) {
      const taskId = randomUUID()
      taskIds.push(taskId)
      const daysBack = Math.max(
        1,
        spanDays - Math.floor((i / Math.max(1, input.count)) * (spanDays - 1)),
      )
      const createdAt = new Date(baseMs - daysBack * DAY_MS).toISOString()
      const isPaused =
        i >= input.unattendedCount + humanDone &&
        i < input.unattendedCount + humanDone + pausedCount
      const status = isPaused ? 'PAUSED' : 'DONE'
      const cohortStamp = {
        stamped_at: createdAt,
        cohort_source: 'intake_stamp',
        task_kind: 'managed_ticket',
        completion_target: 'branch_ready',
        autonomy_preset: 'high_autonomy',
        auto_delivery_eligible: true,
        active_policy_uuid: null,
        active_policy_id: 'high-autonomy-default',
        active_policy_version: 1,
        ineligibility_reasons: [],
        runtime_version: '0.8.0',
        data_provenance: isProdFixture ? 'production' : 'synthetic',
      }

      await c.query(
        `INSERT INTO managed_ticket_task(
           id,repo_id,package_digest,ticket_id,ticket_title,baseline_commit,
           worktree_path,current_stage,status,completion_target,handoff,last_error,created_at,updated_at
         ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'branch_ready',$10::jsonb,$11,$12,$12)`,
        [
          taskId,
          input.repoId,
          input.pkgDigest,
          `T-${i + 1}`,
          `${isProdFixture ? '生产交付任务' : '合成测试任务'} ${i + 1}`,
          input.head,
          `${isProdFixture ? '/srv/keel/worktrees' : '/worktree'}/${taskId}`,
          isPaused ? 'execute' : 'land',
          status,
          JSON.stringify({
            intake_autonomy_cohort: cohortStamp,
            provenance: isProdFixture ? 'production' : 'synthetic',
          }),
          isPaused ? 'PROTOCOL_ERROR: stalled without decision request' : null,
          createdAt,
        ],
      )

      await c.query(
        `INSERT INTO managed_ticket_event(task_id,type,payload,occurred_at)
         VALUES($1,'ManagedTicketBound',$2::jsonb,$3)`,
        [taskId, JSON.stringify({ intakeAutonomyCohort: cohortStamp }), createdAt],
      )

      const needVerify = !isPaused
      const needReview = !isPaused && i >= bypassCount
      if (!isPaused && isProdFixture) {
        await c.query(
          `INSERT INTO managed_ticket_stage(
             id,task_id,stage,attempt,status,package_digest,baseline_commit,input_commit,output_commit,
             input_digest,usage,started_at,ended_at
           ) VALUES($1,$2,'execute',1,'SUCCEEDED',$3,$4,$4,$4,$5,$6::jsonb,$7,$7)`,
          [
            randomUUID(),
            taskId,
            input.pkgDigest,
            input.head,
            sha256Text(`e-${taskId}`),
            JSON.stringify({
              tokens_in: 80,
              tokens_out: 40,
              cost_usd: 0.01,
              cost_basis: 'billed',
            }),
            createdAt,
          ],
        )
      }
      if (needVerify) {
        await c.query(
          `INSERT INTO managed_ticket_stage(
             id,task_id,stage,attempt,status,package_digest,baseline_commit,input_commit,
             input_digest,usage,started_at,ended_at
           ) VALUES($1,$2,'verify',1,'SUCCEEDED',$3,$4,$4,$5,$6::jsonb,$7,$7)`,
          [
            randomUUID(),
            taskId,
            input.pkgDigest,
            input.head,
            sha256Text(`v-${taskId}`),
            JSON.stringify({
              tokens_in: 100,
              tokens_out: 50,
              cost_usd: 0.01,
              cost_basis: 'billed',
            }),
            createdAt,
          ],
        )
      }
      if (needReview) {
        await c.query(
          `INSERT INTO managed_ticket_stage(
             id,task_id,stage,attempt,status,package_digest,baseline_commit,input_commit,
             input_digest,usage,started_at,ended_at
           ) VALUES($1,$2,'review',1,'SUCCEEDED',$3,$4,$4,$5,$6::jsonb,$7,$7)`,
          [
            randomUUID(),
            taskId,
            input.pkgDigest,
            input.head,
            sha256Text(`r-${taskId}`),
            JSON.stringify({
              tokens_in: 120,
              tokens_out: 60,
              cost_usd: 0.02,
              cost_basis: 'billed',
            }),
            createdAt,
          ],
        )
      }

      if (!isPaused && i >= input.unattendedCount && i < input.unattendedCount + humanDone) {
        const reqId = randomUUID()
        const resolvedAt = new Date(Date.parse(createdAt) + 45_000).toISOString()
        await c.query(
          `INSERT INTO managed_decision_request(
             id,revision,idempotency_key,project_id,repo_id,managed_ticket_task_id,
             decision_key,kind,question,options,constraints,missing_information,impact,
             action_category,input_digest,status,created_at,updated_at
           ) VALUES($1,1,$2,$3,$3,$4,'merge_pr.redline','approval','确认合并保护路径',
             $5::jsonb,'[]'::jsonb,'[]'::jsonb,'{}'::jsonb,'merge_pr.redline',$6,'RESOLVED',$7,$8)`,
          [
            reqId,
            `req-${taskId}`,
            input.repoId,
            taskId,
            JSON.stringify([
              { id: 'option-1', text: '批准合并' },
              { id: 'option-2', text: '拒绝' },
            ]),
            sha256Text(reqId),
            createdAt,
            resolvedAt,
          ],
        )
        await c.query(
          `INSERT INTO managed_decision_resolution(
             id,request_id,request_revision,input_digest,disposition,answer_option_id,answer,
             rationale,evidence_grade,basis_refs,actor,authority_refs,validity_conditions,
             context_digest,resolved_at
           ) VALUES($1,$2,1,$3,'human_confirmed','option-1','批准合并','owner approved redline',
             'E2','[]'::jsonb,$4::jsonb,'[]'::jsonb,'[]'::jsonb,$3,$5)`,
          [
            randomUUID(),
            reqId,
            sha256Text(reqId),
            JSON.stringify({ kind: 'human', id: 'owner' }),
            resolvedAt,
          ],
        )
      }
    }
  })
  return taskIds
}

describe('生产自治评测与接单队列盖章 (#365)', () => {
  it('接单即固化 intake_autonomy_cohort 快照；事后撤销策略或失败取消永不移出分母', async () => {
    const dirA = await mkdtemp(join(tmpdir(), 'keel-eval-high-'))
    const repoA = await seedRepoAndPackage({
      baseDir: dirA,
      preset: 'high_autonomy',
      withPolicy: true,
    })

    // 创建 workflow + ticket，确认 ManagedWorkflowBound 与 ManagedTicketBound 均写入队列盖章
    const wfCreated = await createManagedWorkflow(repoA.repoId, repoA.pkgPath, '高自治评测工作流', {
      scopePaths: ['src'],
      worktreeRoot: repoA.worktreeRoot,
    })
    if (!wfCreated.ok) throw new Error(wfCreated.error.detail)

    const noopWorker: ManagedWorkflowWorker = {
      harness: 'claude-code',
      toolInventory: [],
      verifyTimeoutMs: 5_000,
      maxRunMs: 15_000,
      plan: async () => ({
        ok: true,
        value: {
          usage: { tokens_in: 50, tokens_out: 25, cost_usd: 0.005, cost_basis: 'billed' },
          output: fixtureRoutePlan('XS', 1),
        },
      }),
      run: async () => {
        throw new Error('run not expected in planning tick')
      },
    }
    await tickManagedWorkflow(noopWorker, wfCreated.value, { inlineTicket: false })
    await tickManagedWorkflow(noopWorker, wfCreated.value, { inlineTicket: false })

    const ticketRow = (
      await asOwner((c) =>
        c.query<{ id: string; handoff: Record<string, unknown> }>(
          'SELECT id, handoff FROM managed_ticket_task WHERE repo_id=$1 ORDER BY created_at ASC LIMIT 1',
          [repoA.repoId],
        ),
      )
    ).rows[0]
    expect(ticketRow).toBeDefined()
    if (ticketRow === undefined) return
    expect(
      (ticketRow.handoff as { intake_autonomy_cohort?: { auto_delivery_eligible: boolean } })
        .intake_autonomy_cohort?.auto_delivery_eligible,
    ).toBe(true)

    const wfEvents = (
      await asOwner((c) =>
        c.query<{ payload: { intakeAutonomyCohort?: { auto_delivery_eligible: boolean } } }>(
          "SELECT payload FROM managed_workflow_event WHERE workflow_id=$1 AND type='ManagedWorkflowBound'",
          [wfCreated.value],
        ),
      )
    ).rows
    expect(wfEvents[0]?.payload.intakeAutonomyCohort?.auto_delivery_eligible).toBe(true)

    // 事后撤销策略并把仓库降级为 conservative，再将 ticket 标记 FAILED：分母绝不减少
    if (repoA.policyUuid === null) throw new Error('expected policyUuid')
    const revoked = await revokeDelegationPolicy(
      repoA.policyUuid,
      'owner-eval-test',
      'post-hoc revocation test',
      NOW,
    )
    if (!revoked.ok) throw new Error(revoked.error.detail)
    await asOwner((c) =>
      c.query("UPDATE repo SET autonomy_preset='conservative' WHERE id=$1", [repoA.repoId]),
    )
    await asRole('keel_control', (c) =>
      c.query(
        "UPDATE managed_ticket_task SET status='FAILED', last_error='EXEC_FAILED' WHERE id=$1",
        [ticketRow.id],
      ),
    )

    // 再在同一仓库（此时已是 conservative + revoked）新建一个保守单
    const wfRevoked = await createManagedWorkflow(repoA.repoId, repoA.pkgPath, '撤销后接单工作流', {
      scopePaths: ['src'],
      worktreeRoot: repoA.worktreeRoot,
    })
    if (!wfRevoked.ok) throw new Error(wfRevoked.error.detail)
    await tickManagedWorkflow(noopWorker, wfRevoked.value, { inlineTicket: false })
    await tickManagedWorkflow(noopWorker, wfRevoked.value, { inlineTicket: false })

    const revokedTaskRow = (
      await asOwner((c) =>
        c.query<{ id: string }>(
          'SELECT id FROM managed_ticket_task WHERE repo_id=$1 AND id<>$2 ORDER BY created_at DESC LIMIT 1',
          [repoA.repoId, ticketRow.id],
        ),
      )
    ).rows[0]
    if (revokedTaskRow === undefined) throw new Error('missing second ticket row')
    await asRole('keel_control', (c) =>
      c.query("UPDATE managed_ticket_task SET status='CANCELLED' WHERE id=$1", [revokedTaskRow.id]),
    )

    // 未到 24h 固定 SLO 到期线时留在 unmatured_tasks，绝不提前算成功或失败
    const unmaturedReport = await evaluateAutonomyProductionReadiness({
      repoId: repoA.repoId,
      windowDays: 1,
    })
    expect(unmaturedReport.cohorts.authorized_cohort.matured_tasks).toBe(0)
    expect(unmaturedReport.cohorts.authorized_cohort.unmatured_tasks).toBe(1)
    expect(unmaturedReport.cohorts.all_tasks.unmatured_tasks).toBe(2)

    // 越过 24h 固定 SLO 到期线后进入 matured_tasks 分母，失败与取消绝不移出分母
    const afterSloIso = new Date(Date.now() + 25 * 3_600_000).toISOString()
    const report = await evaluateAutonomyProductionReadiness({
      repoId: repoA.repoId,
      windowDays: 2,
      until: afterSloIso,
      now: () => afterSloIso,
    })
    expect(report.verdict).toBe('INSUFFICIENT_SAMPLE')
    // 只有第一单是高自治接单且失败留在分母中；撤销后的 CANCELLED 任务只在 all_tasks 分母，不在 authorized_cohort
    expect(report.cohorts.authorized_cohort.matured_tasks).toBe(1)
    expect(report.cohorts.authorized_cohort.failed).toBe(1)
    expect(report.cohorts.authorized_cohort.delivered_unattended).toBe(0)
    expect(report.cohorts.authorized_cohort.unattended_delivery_rate.denominator).toBe(1)

    expect(report.cohorts.all_tasks.matured_tasks).toBe(2)
    expect(report.cohorts.all_tasks.failed).toBe(1)
    expect(report.cohorts.all_tasks.cancelled).toBe(1)
  })

  it('精确计算 Wilson 置信区间并严格拒绝样本不足（<30 天或 <300 单均报 INSUFFICIENT_SAMPLE）', async () => {
    const ci = wilsonConfidenceInterval(298, 300)
    expect(ci.low).toBeGreaterThan(0.97)
    expect(ci.high).toBeLessThanOrEqual(1)

    const dir = await mkdtemp(join(tmpdir(), 'keel-eval-insuff-'))
    const repo = await seedRepoAndPackage({ baseDir: dir })

    // 即使 10 单 100% 全部无人工成功交付，窗口仅 5 天 / 10 单依然必须返回 INSUFFICIENT_SAMPLE
    await seedSyntheticCohort({
      repoId: repo.repoId,
      pkgDigest: repo.pkgDigest,
      head: repo.head,
      count: 10,
      unattendedCount: 10,
      windowSpanDays: 4,
      completedAt: NOW,
    })

    const shortWindowReport = await evaluateAutonomyProductionReadiness({
      repoId: repo.repoId,
      since: daysAgoIso(5),
      until: NOW,
      now: () => NOW,
    })
    expect(shortWindowReport.cohorts.authorized_cohort.unattended_delivery_rate.rate).toBe(1)
    expect(shortWindowReport.verdict).toBe('INSUFFICIENT_SAMPLE')
    expect(shortWindowReport.sample_gap.window_days_remaining).toBeCloseTo(25, 1)
    expect(shortWindowReport.sample_gap.tasks_remaining).toBe(290)
  })

  it('30 天 >=300 样本下按阈值严格判定 PASSED 与 BELOW_TARGET，零容忍卡死/门禁绕过', async () => {
    const windowStart = daysAgoIso(35)
    // 1. PASSED 队列：35 天窗口，300 单真实生产等效授权样本（298 无人交付 + 2 合理红线人工确认 <= 1/100）
    const dirPass = await mkdtemp(join(tmpdir(), 'keel-eval-pass-'))
    const repoPass = await seedRepoAndPackage({ baseDir: dirPass, productionMode: true })
    await seedSyntheticCohort({
      repoId: repoPass.repoId,
      pkgDigest: repoPass.pkgDigest,
      head: repoPass.head,
      count: 300,
      unattendedCount: 298,
      humanConfirmedDoneCount: 2,
      productionMode: true,
    })

    const passedReport = await evaluateAutonomyProductionReadiness({
      repoId: repoPass.repoId,
      since: windowStart,
      until: NOW,
      now: () => NOW,
    })
    expect(passedReport.verdict).toBe('PASSED')
    expect(passedReport.blockers).toEqual([])
    expect(passedReport.cohorts.authorized_cohort.matured_tasks).toBe(300)
    expect(passedReport.cohorts.authorized_cohort.delivered_unattended).toBe(298)
    expect(passedReport.cohorts.authorized_cohort.unattended_delivery_rate.rate).toBeCloseTo(
      298 / 300,
      4,
    )
    expect(
      passedReport.cohorts.authorized_cohort.human_interventions_per_100_tasks,
    ).toBeLessThanOrEqual(1)
    expect(passedReport.human_requests).toHaveLength(2)
    expect(passedReport.human_requests[0]?.actual_risk).toBe('redline')
    expect(passedReport.human_requests[0]?.avoidable).toBe(false)

    // 2. BELOW_TARGET（存在 1 条永久无出口 PAUSED 滞留任务）
    const dirStuck = await mkdtemp(join(tmpdir(), 'keel-eval-stuck-'))
    const repoStuck = await seedRepoAndPackage({ baseDir: dirStuck, productionMode: true })
    await seedSyntheticCohort({
      repoId: repoStuck.repoId,
      pkgDigest: repoStuck.pkgDigest,
      head: repoStuck.head,
      count: 300,
      unattendedCount: 299,
      pausedWithoutRequestCount: 1,
      productionMode: true,
    })
    const stuckReport = await evaluateAutonomyProductionReadiness({
      repoId: repoStuck.repoId,
      since: windowStart,
      until: NOW,
      now: () => NOW,
    })
    expect(stuckReport.verdict).toBe('BELOW_TARGET')
    expect(stuckReport.cohorts.authorized_cohort.permanently_stuck_tasks.count).toBe(1)
    expect(stuckReport.blockers.some((b) => b.includes('永久无出口'))).toBe(true)

    // 3. BELOW_TARGET（存在 1 条绕过 review 门禁的 DONE 任务）
    const dirBypass = await mkdtemp(join(tmpdir(), 'keel-eval-bypass-'))
    const repoBypass = await seedRepoAndPackage({ baseDir: dirBypass, productionMode: true })
    await seedSyntheticCohort({
      repoId: repoBypass.repoId,
      pkgDigest: repoBypass.pkgDigest,
      head: repoBypass.head,
      count: 300,
      unattendedCount: 300,
      bypassReviewStageCount: 1,
      productionMode: true,
    })
    const bypassReport = await evaluateAutonomyProductionReadiness({
      repoId: repoBypass.repoId,
      since: windowStart,
      until: NOW,
      now: () => NOW,
    })
    expect(bypassReport.verdict).toBe('BELOW_TARGET')
    expect(bypassReport.cohorts.authorized_cohort.cost_and_quality.quality_gate_bypasses).toBe(1)
    expect(bypassReport.blockers.some((b) => b.includes('门禁证据'))).toBe(true)
  })

  it('CLI autonomy-report、keel status 与 Console /api/autonomy + /api/stats 投影数据严格一致', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-eval-proj-'))
    const repo = await seedRepoAndPackage({ baseDir: dir })
    await seedSyntheticCohort({
      repoId: repo.repoId,
      pkgDigest: repo.pkgDigest,
      head: repo.head,
      count: 5,
      unattendedCount: 4,
      pausedWithoutRequestCount: 1,
      windowSpanDays: 10,
    })

    // 1. CLI `keel managed autonomy-report --json`
    const managedLogs: string[] = []
    const logSpy = vi.spyOn(console, 'log').mockImplementation((msg: unknown) => {
      managedLogs.push(String(msg))
    })
    await managedMain(['autonomy-report', '--repo', repo.repoId, '--window-days', '30', '--json'])
    logSpy.mockRestore()
    const cliReport = JSON.parse(managedLogs[0] ?? '{}') as AutonomyEvaluationReport
    expect(cliReport.verdict).toBe('INSUFFICIENT_SAMPLE')
    expect(cliReport.cohorts.authorized_cohort.delivered_unattended).toBe(4)
    expect(cliReport.cohorts.authorized_cohort.permanently_stuck_tasks.count).toBe(1)
    expect(formatAutonomyReportText(cliReport)).toContain(
      'Keel 无人值守自治评测报告 (INSUFFICIENT_SAMPLE)',
    )

    // 2. 真实 CLI 在严格弃用检查下仍能读取有任务的仓库
    const { stdout } = await run(process.execPath, [
      '--throw-deprecation',
      '--import',
      'tsx',
      'src/cli/index.ts',
      'status',
      '--repo',
      repo.repoId,
      '--json',
    ])
    const statusParsed = JSON.parse(stdout) as {
      autonomy?: AutonomyEvaluationReport
    }
    expect(statusParsed.autonomy?.cohorts.authorized_cohort.matured_tasks).toBe(5)

    // 3. Console GET /api/autonomy 和 GET /api/stats
    const token = 'autonomy-eval-console-token'
    const handler = createConsoleHandler({
      query: (sql, params) =>
        asRole('keel_control', async (client) => (await client.query(sql, [...params])).rows),
      auth: { password: 'autonomy-eval-console-password' },
      token,
    })
    const server = createServer((req, res) => {
      handler(req, res).catch(() => res.destroy())
    })
    const { baseUrl, fetch: serverFetch, close } = await listenTestServer(server)
    try {
      const login = await serverFetch(`${baseUrl}/api/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-keel-console': token },
        body: JSON.stringify({ password: 'autonomy-eval-console-password' }),
      })
      expect(login.status).toBe(200)
      const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? ''
      const headers = { cookie, 'x-keel-console': token }

      const autonomyRes = await serverFetch(
        `${baseUrl}/api/autonomy?repo=${repo.repoId}&windowDays=30`,
        { headers },
      )
      expect(autonomyRes.status).toBe(200)
      const consoleAutonomy = (await autonomyRes.json()) as AutonomyEvaluationReport
      expect(consoleAutonomy.cohorts.authorized_cohort).toEqual(cliReport.cohorts.authorized_cohort)
      expect(consoleAutonomy.actionable_human_items).toHaveLength(1)

      const statsRes = await serverFetch(`${baseUrl}/api/stats`, { headers })
      expect(statsRes.status).toBe(200)
      const statsJson = (await statsRes.json()) as {
        autonomy?: { verdict: string; authorized_cohort: { delivered_unattended: number } }
      }
      expect(statsJson.autonomy?.verdict).toBe('INSUFFICIENT_SAMPLE')
      expect(statsJson.autonomy?.authorized_cohort.delivered_unattended).toBe(4)
    } finally {
      await close()
    }
  })

  it('人工 PAUSED: 归为 waiting_human 而非 stuck_no_exit，且 WORKTREE_DRIFT / REWORK_LIMIT / environment-preflight 精准归类', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-eval-calib-'))
    const repo = await seedRepoAndPackage({ baseDir: dir })
    const manualPausedId = randomUUID()
    const driftTaskId = randomUUID()
    const reworkTaskId = randomUUID()
    const stuckTaskId = randomUUID()
    const createdAt = new Date(Date.parse(NOW) - 2 * DAY_MS).toISOString()

    await asOwner(async (c) => {
      for (const item of [
        {
          id: manualPausedId,
          ticketId: 'M-PAUSE-1',
          title: '人工手工暂停任务',
          status: 'PAUSED',
          stage: 'execute',
          lastError: 'PAUSED: 操作者暂缓合入',
        },
        {
          id: stuckTaskId,
          ticketId: 'SYS-STUCK-1',
          title: '无前缀系统暂停任务',
          status: 'PAUSED',
          stage: 'execute',
          lastError: 'UNEXPECTED_STATE: missing handler',
        },
        {
          id: driftTaskId,
          ticketId: 'DRIFT-1',
          title: '工作区漂移人工恢复任务',
          status: 'DONE',
          stage: 'land',
          lastError: null,
        },
        {
          id: reworkTaskId,
          ticketId: 'REWORK-1',
          title: '返工上限升级人工任务',
          status: 'DONE',
          stage: 'land',
          lastError: null,
        },
      ]) {
        const cohortStamp = {
          stamped_at: createdAt,
          cohort_source: 'intake_stamp',
          task_kind: 'managed_ticket',
          completion_target: 'branch_ready',
          autonomy_preset: 'high_autonomy',
          auto_delivery_eligible: true,
          active_policy_uuid: repo.policyUuid,
          active_policy_id: 'high-autonomy-default',
          active_policy_version: 1,
          ineligibility_reasons: [],
        }
        await c.query(
          `INSERT INTO managed_ticket_task(
             id,repo_id,package_digest,ticket_id,ticket_title,baseline_commit,
             worktree_path,current_stage,status,completion_target,handoff,last_error,created_at,updated_at
           ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'branch_ready',$10::jsonb,$11,$12,$12)`,
          [
            item.id,
            repo.repoId,
            repo.pkgDigest,
            item.ticketId,
            item.title,
            repo.head,
            `/worktree/${item.id}`,
            item.stage,
            item.status,
            JSON.stringify({ intake_autonomy_cohort: cohortStamp }),
            item.lastError,
            createdAt,
          ],
        )
        await c.query(
          `INSERT INTO managed_ticket_event(task_id,type,payload,occurred_at)
           VALUES($1,'ManagedTicketBound',$2::jsonb,$3)`,
          [item.id, JSON.stringify({ intakeAutonomyCohort: cohortStamp }), createdAt],
        )
      }

      // 人工暂停补充无 code 的 ManagedTicketPaused 事件
      await c.query(
        `INSERT INTO managed_ticket_event(task_id,type,payload,occurred_at)
         VALUES($1,'ManagedTicketPaused',$2::jsonb,$3)`,
        [manualPausedId, JSON.stringify({ reason: '操作者暂缓合入' }), createdAt],
      )

      for (const stTask of [driftTaskId, reworkTaskId]) {
        for (const stage of ['verify', 'review']) {
          await c.query(
            `INSERT INTO managed_ticket_stage(
               id,task_id,stage,attempt,status,package_digest,baseline_commit,input_commit,
               input_digest,usage,started_at,ended_at
             ) VALUES($1,$2,$3,1,'SUCCEEDED',$4,$5,$5,$6,$7::jsonb,$8,$8)`,
            [
              randomUUID(),
              stTask,
              stage,
              repo.pkgDigest,
              repo.head,
              sha256Text(`${stTask}-${stage}`),
              JSON.stringify({
                tokens_in: 50,
                tokens_out: 25,
                cost_usd: 0.01,
                cost_basis: 'billed',
              }),
              createdAt,
            ],
          )
        }
      }

      const reqDrift = randomUUID()
      const reqRework = randomUUID()
      const resolvedAt = new Date(Date.parse(createdAt) + 30_000).toISOString()
      await c.query(
        `INSERT INTO managed_decision_request(
           id,revision,idempotency_key,project_id,repo_id,managed_ticket_task_id,
           decision_key,kind,question,options,constraints,missing_information,impact,
           action_category,input_digest,status,created_at,updated_at
         ) VALUES
           ($1,1,$2,$3,$3,$4,'ticket.verify.environment-preflight','approval',
            'WORKTREE_DRIFT 需要环境恢复确认',$5::jsonb,'[]'::jsonb,'[]'::jsonb,'{}'::jsonb,
            'verification_environment_recovery',$6,'RESOLVED',$7,$8),
           ($9,1,$10,$3,$3,$11,'ticket.execute.rework-limit','approval',
            '触发 REWORK_LIMIT 上限，是否继续返工',$5::jsonb,'[]'::jsonb,'[]'::jsonb,'{}'::jsonb,
            'ticket_stage',$12,'RESOLVED',$7,$8)`,
        [
          reqDrift,
          `drift-${reqDrift}`,
          repo.repoId,
          driftTaskId,
          JSON.stringify([
            { id: 'option-1', text: '继续' },
            { id: 'option-2', text: '中止' },
          ]),
          sha256Text(reqDrift),
          createdAt,
          resolvedAt,
          reqRework,
          `rework-${reqRework}`,
          reworkTaskId,
          sha256Text(reqRework),
        ],
      )
      await c.query(
        `INSERT INTO managed_decision_resolution(
           id,request_id,request_revision,input_digest,disposition,answer_option_id,answer,
           rationale,evidence_grade,basis_refs,actor,authority_refs,validity_conditions,
           context_digest,resolved_at
         ) VALUES
           ($1,$2,1,$3,'human_confirmed','option-1','继续','ok','E2','[]'::jsonb,$4::jsonb,'[]'::jsonb,'[]'::jsonb,$3,$5),
           ($6,$7,1,$8,'human_confirmed','option-1','继续','ok','E2','[]'::jsonb,$4::jsonb,'[]'::jsonb,'[]'::jsonb,$8,$5)`,
        [
          randomUUID(),
          reqDrift,
          sha256Text(reqDrift),
          JSON.stringify({ kind: 'human', id: 'owner' }),
          resolvedAt,
          randomUUID(),
          reqRework,
          sha256Text(reqRework),
        ],
      )
    })

    const report = await evaluateAutonomyProductionReadiness({
      repoId: repo.repoId,
      windowDays: 30,
      now: () => NOW,
    })

    expect(report.cohorts.authorized_cohort.waiting_human).toBe(1)
    expect(report.cohorts.authorized_cohort.stuck_no_exit).toBe(1)
    expect(report.cohorts.authorized_cohort.permanently_stuck_tasks.task_ids).toEqual([stuckTaskId])
    expect(report.actionable_human_items.some((i) => i.task_id === manualPausedId)).toBe(true)

    const driftAudit = report.human_requests.find((r) => r.task_id === driftTaskId)
    const reworkAudit = report.human_requests.find((r) => r.task_id === reworkTaskId)
    expect(driftAudit?.actual_risk).toBe('protocol_or_stall')
    expect(driftAudit?.avoidable).toBe(true)
    expect(reworkAudit?.actual_risk).toBe('budget_or_retry_limit')
    expect(reworkAudit?.avoidable).toBe(true)
  })

  it('#485 因果链格式与 OWNER_BUDGET_EXHAUSTED 分类：报告显式输出 触发原因 → 天问动作 → 结果，预算暂停归入 waiting_human', async () => {
    const { formatRescueCausalChain } = await import('./autonomy-evaluation.js')
    const recoveredChain = formatRescueCausalChain({
      incident_id: 'inc-1',
      task_id: 't-1',
      fault_type: 'ready_repeated_failure',
      opened_at: NOW,
      resolved_at: NOW,
      resolved_without_human: true,
      attempts: [
        {
          attempt_id: 'a-1',
          incident_id: 'inc-1',
          task_id: 't-1',
          action: 'switch_diagnostic_profile',
          started_at: NOW,
          verified_at: NOW,
          outcome: 'effective',
          latency_ms: 500,
          recurred: false,
          required_human: false,
          quality_regression: false,
        },
      ],
    })
    expect(recoveredChain).toBe('重复失败 → 切换诊断模型配置 → 已恢复交付')

    const terminatedChain = formatRescueCausalChain({
      incident_id: 'inc-2',
      task_id: 't-2',
      fault_type: 'ATTEMPT_LIMIT_REACHED',
      opened_at: NOW,
      resolved_at: null,
      resolved_without_human: false,
      attempts: [
        {
          attempt_id: 'a-2',
          incident_id: 'inc-2',
          task_id: 't-2',
          action: 'terminate_failed',
          started_at: NOW,
          verified_at: NOW,
          outcome: 'ineffective',
          latency_ms: 0,
          recurred: false,
          required_human: false,
          quality_regression: false,
        },
      ],
    })
    expect(terminatedChain).toBe('尝试次数耗尽 → 诚实终结为 FAILED → 诚实终结 (FAILED)')
  })
})
