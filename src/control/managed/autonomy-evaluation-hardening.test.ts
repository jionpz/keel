import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createConsoleHandler } from '../../cli/console.js'
import { managedMain } from '../../cli/managed.js'
import { registerRepoMain } from '../../cli/register-repo.js'
import { statusMain } from '../../cli/status.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import type { JstackRoutePackage } from '../../generated/managed.js'
import { sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import { listenTestServer } from '../../test-support/http-server.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import {
  type AutonomyEvaluationReport,
  evaluateAutonomyProductionReadiness,
  formatAutonomyTrialReportMarkdown,
} from './autonomy-evaluation.js'
import { publishHighAutonomyPolicy } from './autonomy-policy.js'
import { revokeDelegationPolicy } from './decision-store.js'
import { createManagedWorkflow, tickManagedWorkflow } from './workflow-runtime.js'

vi.setConfig({ testTimeout: 45_000 })

const run = promisify(execFile)
const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS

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

async function setupProductionLikeRepo(input: {
  readonly baseDir: string
  readonly policyAt: string
  readonly policyValidUntil?: string
  readonly markProductionRemote?: boolean
}): Promise<{
  readonly repoId: string
  readonly remoteUrl: string
  readonly worktreeRoot: string
  readonly head: string
  readonly pkgDigest: string
  readonly pkgPath: string
  readonly policyUuid: string
}> {
  const realBase = await realpath(input.baseDir)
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
  await writeFile(join(root, 'src', 'app.ts'), 'export const v = 1\n')
  await git(root, 'add', '-A')
  await git(root, 'commit', '-m', 'init')
  await git(root, 'remote', 'add', 'origin', remoteUrl)
  await git(root, 'push', '-u', 'origin', 'main')
  const head = await git(root, 'rev-parse', 'HEAD')

  await registerRepoMain(['--default-branch', 'main', '--local-path', root, remoteUrl])
  const repoRow = (
    await asOwner((c) =>
      c.query<{ id: string }>('SELECT id FROM repo WHERE remote_url=$1', [remoteUrl]),
    )
  ).rows[0]
  if (repoRow === undefined) throw new Error('missing repo')
  const finalRemote =
    input.markProductionRemote === true
      ? `https://github.com/org/prod-eval-${repoRow.id.slice(0, 8)}.git`
      : remoteUrl
  await asOwner((c) =>
    c.query("UPDATE repo SET autonomy_preset='high_autonomy', remote_url=$2 WHERE id=$1", [
      repoRow.id,
      finalRemote,
    ]),
  )

  const pub = await publishHighAutonomyPolicy({
    projectId: repoRow.id,
    owner: 'owner-hardening',
    now: input.policyAt,
  })
  if (!pub.ok) throw new Error(pub.error.detail)

  const pkg = fixtureRoutePackage({
    completionTarget: 'branch_ready',
  }) as unknown as JstackRoutePackage
  const pkgPath = join(realBase, `pkg-${randomUUID()}.json`)
  await writeFile(pkgPath, JSON.stringify(pkg))
  const pkgDigest = sha256CanonicalJson(pkg)
  await asOwner((c) =>
    c.query(
      'INSERT INTO managed_package(digest,body) VALUES($1,$2::jsonb) ON CONFLICT DO NOTHING',
      [pkgDigest, JSON.stringify(pkg)],
    ),
  )

  return {
    repoId: repoRow.id,
    remoteUrl: finalRemote,
    worktreeRoot,
    head,
    pkgDigest,
    pkgPath,
    policyUuid: pub.value.id,
  }
}

async function seedDeliveredTask(input: {
  readonly repoId: string
  readonly pkgDigest: string
  readonly head: string
  readonly policyUuid: string
  readonly createdAt: string
  readonly completedAt?: string
  readonly completionTarget?: 'branch_ready' | 'pr_ready' | 'merged'
  readonly runtimeVersion?: string
  readonly provenance?: 'production' | 'synthetic'
  readonly stageCommit?: string
  readonly title?: string
  readonly status?: string
  readonly withCompletedEvent?: boolean
  readonly skipReview?: boolean
  readonly skipStages?: boolean
}): Promise<string> {
  const taskId = randomUUID()
  const target = input.completionTarget ?? 'branch_ready'
  const stageCommit = input.stageCommit ?? input.head
  const completedAt = input.completedAt ?? input.createdAt
  const status = input.status ?? 'DONE'
  const cohort = {
    stamped_at: input.createdAt,
    cohort_source: 'intake_stamp',
    task_kind: 'managed_ticket',
    completion_target: target,
    autonomy_preset: 'high_autonomy',
    auto_delivery_eligible: true,
    active_policy_uuid: input.policyUuid,
    active_policy_id: 'high-autonomy-default',
    active_policy_version: 1,
    ineligibility_reasons: [],
    runtime_version: input.runtimeVersion ?? '0.8.0',
    delivery_slo_ms: DAY_MS,
    maturity_deadline_at: new Date(Date.parse(input.createdAt) + DAY_MS).toISOString(),
    observation_protocol_version: 'keel-autonomy-eval-v2',
    data_provenance: input.provenance ?? 'production',
  }

  await asRole('keel_control', async (c) => {
    await c.query(
      `INSERT INTO managed_ticket_task(
         id,repo_id,package_digest,ticket_id,ticket_title,baseline_commit,
         worktree_path,current_stage,status,completion_target,handoff,created_at,updated_at
       ) VALUES($1,$2,$3,$4,$5,$6,$7,'land',$8,$9,$10::jsonb,$11,$12)`,
      [
        taskId,
        input.repoId,
        input.pkgDigest,
        `H-${taskId.slice(0, 6)}`,
        input.title ?? `生产任务 ${taskId.slice(0, 6)}`,
        input.head,
        `/srv/keel/worktrees/${taskId}`,
        status,
        target,
        JSON.stringify({
          intake_autonomy_cohort: cohort,
          provenance: input.provenance ?? 'production',
        }),
        input.createdAt,
        completedAt,
      ],
    )
    await c.query(
      `INSERT INTO managed_ticket_event(task_id,type,payload,occurred_at)
       VALUES($1,'ManagedTicketBound',$2::jsonb,$3)`,
      [taskId, JSON.stringify({ intakeAutonomyCohort: cohort }), input.createdAt],
    )
    if (input.skipStages !== true) {
      const stageNames =
        input.skipReview === true
          ? ['execute', 'verify', 'land']
          : ['execute', 'verify', 'review', 'land']
      for (const stage of stageNames) {
        await c.query(
          `INSERT INTO managed_ticket_stage(
             id,task_id,stage,attempt,status,package_digest,baseline_commit,input_commit,output_commit,
             input_digest,usage,started_at,ended_at
           ) VALUES($1,$2,$3,1,'SUCCEEDED',$4,$5,$6,$6,$7,$8::jsonb,$9,$10)`,
          [
            randomUUID(),
            taskId,
            stage,
            input.pkgDigest,
            input.head,
            stageCommit,
            sha256Text(`${taskId}-${stage}`),
            JSON.stringify({ tokens_in: 60, tokens_out: 40, cost_usd: 0.01, cost_basis: 'billed' }),
            input.createdAt,
            completedAt,
          ],
        )
      }
    }
    if (input.withCompletedEvent !== false && status === 'DONE') {
      await c.query(
        `INSERT INTO managed_ticket_event(task_id,type,payload,occurred_at)
         VALUES($1,'ManagedTicketCompleted',$2::jsonb,$3)`,
        [
          taskId,
          JSON.stringify({ stage: 'land', headSha: input.head, completionTarget: target }),
          completedAt,
        ],
      )
    }
  })

  return taskId
}

describe('自治评测加固：固定队列、历史时点与最终交付证据 (#378)', () => {
  const cleanDirs: string[] = []

  beforeEach(async () => {
    await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
  })

  afterAll(async () => {
    await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
    for (const d of cleanDirs) {
      await rm(d, { recursive: true, force: true }).catch(() => undefined)
    }
    await closePool()
  })

  it('1. 固定 SLO 到期线区分未到期/到期、--until 时点历史不可变，且无事件篡改直接 fail-closed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-378-asof-'))
    cleanDirs.push(dir)
    const t0Ms = Date.now() - 10 * DAY_MS
    const T0 = new Date(t0Ms).toISOString()
    const T_unmatured = new Date(t0Ms + 2 * HOUR_MS).toISOString()
    const T1 = new Date(t0Ms + 26 * HOUR_MS).toISOString()
    const T2_after = new Date(t0Ms + 48 * HOUR_MS).toISOString()

    const repo = await setupProductionLikeRepo({
      baseDir: dir,
      policyAt: new Date(t0Ms - DAY_MS).toISOString(),
      markProductionRemote: true,
    })

    // 任务 1：2h 内快速交付（在 T_unmatured 尚未到期，绝不提前算成功）
    await seedDeliveredTask({
      repoId: repo.repoId,
      pkgDigest: repo.pkgDigest,
      head: repo.head,
      policyUuid: repo.policyUuid,
      createdAt: T0,
      completedAt: new Date(t0Ms + HOUR_MS).toISOString(),
    })
    // 任务 2：接单后 RUNNING，T1 时仍在 RUNNING（过 24h 到期线后必须按 timed_out 计入分母），但在 T2_after 才完成
    const task2Id = await seedDeliveredTask({
      repoId: repo.repoId,
      pkgDigest: repo.pkgDigest,
      head: repo.head,
      policyUuid: repo.policyUuid,
      createdAt: T0,
      completedAt: T0,
      status: 'RUNNING',
      withCompletedEvent: false,
      skipStages: true,
    })
    // 让 task2 在 T1 时刻回放处于 RUNNING（而非 DONE）
    await asRole('keel_control', async (c) => {
      await c.query(
        `INSERT INTO managed_ticket_stage(
           id,task_id,stage,attempt,status,package_digest,baseline_commit,input_commit,
           input_digest,started_at,ended_at
         ) VALUES($1,$2,'execute',1,'RUNNING',$3,$4,$4,$5,$6,NULL)`,
        [randomUUID(), task2Id, repo.pkgDigest, repo.head, sha256Text('run-2'), T0],
      )
      await c.query(
        `INSERT INTO managed_ticket_event(task_id,type,payload,occurred_at)
         VALUES($1,'ManagedTicketStageStarted',$2::jsonb,$3)`,
        [task2Id, JSON.stringify({ stage: 'execute', leaseUntil: T2_after }), T0],
      )
    })

    // a) 未到期前（T0 + 2h）：两单都还在 unmatured_tasks，matured_tasks 必须为 0
    const unmatured = await evaluateAutonomyProductionReadiness({
      repoId: repo.repoId,
      since: new Date(t0Ms - HOUR_MS).toISOString(),
      until: T_unmatured,
      now: () => T_unmatured,
    })
    expect(unmatured.cohorts.authorized_cohort.matured_tasks).toBe(0)
    expect(unmatured.cohorts.authorized_cohort.unmatured_tasks).toBe(2)
    expect(unmatured.cohorts.authorized_cohort.delivered_unattended).toBe(0)

    // b) 越过 24h 到期线（T1）：捕获历史快照，task2 到期未完成计入 timed_out，绝不剔除
    const reportAtT1Before = await evaluateAutonomyProductionReadiness({
      repoId: repo.repoId,
      since: new Date(t0Ms - HOUR_MS).toISOString(),
      until: T1,
      now: () => T1,
    })
    expect(reportAtT1Before.cohorts.authorized_cohort.matured_tasks).toBe(2)
    expect(reportAtT1Before.cohorts.authorized_cohort.delivered_unattended).toBe(1)
    expect(reportAtT1Before.cohorts.authorized_cohort.timed_out).toBe(1)

    // c) 在 T1 之后发生新事件：task2 完成 DONE + 撤销原策略 + 修改仓库 preset 为 conservative
    await asRole('keel_control', async (c) => {
      await c.query(
        `UPDATE managed_ticket_stage SET status='SUCCEEDED', output_commit=$2,
           usage='{"tokens_in":10,"tokens_out":5,"cost_usd":0.01,"cost_basis":"billed"}'::jsonb,
           ended_at=$3 WHERE task_id=$1`,
        [task2Id, repo.head, T2_after],
      )
      await c.query(
        `INSERT INTO managed_ticket_event(task_id,type,payload,occurred_at)
         VALUES($1,'ManagedTicketCompleted',$2::jsonb,$3)`,
        [
          task2Id,
          JSON.stringify({ stage: 'land', headSha: repo.head, completionTarget: 'branch_ready' }),
          T2_after,
        ],
      )
      await c.query("UPDATE managed_ticket_task SET status='DONE', updated_at=$2 WHERE id=$1", [
        task2Id,
        T2_after,
      ])
    })
    await revokeDelegationPolicy(repo.policyUuid, 'owner-hardening', 'post-t1 revoke', T2_after)
    await asOwner((c) =>
      c.query("UPDATE repo SET autonomy_preset='conservative' WHERE id=$1", [repo.repoId]),
    )

    // d) 重跑完全相同的 --until T1：结果必须严格不变！
    const reportAtT1After = await evaluateAutonomyProductionReadiness({
      repoId: repo.repoId,
      since: new Date(t0Ms - HOUR_MS).toISOString(),
      until: T1,
      now: () => T1,
    })
    expect(reportAtT1After.cohorts.authorized_cohort).toEqual(
      reportAtT1Before.cohorts.authorized_cohort,
    )
    expect(reportAtT1After.verdict).toBe(reportAtT1Before.verdict)
    expect(reportAtT1After.provenance_and_coverage.history_reconstructible).toBe(true)

    // e) 模拟绕过事件日志在 T1 之后直接篡改一行任务（updated_at > T1 且无任何后继事件/阶段留痕）：必须 fail-closed 判不可重建
    const tamperedId = await seedDeliveredTask({
      repoId: repo.repoId,
      pkgDigest: repo.pkgDigest,
      head: repo.head,
      policyUuid: repo.policyUuid,
      createdAt: T0,
      completedAt: T2_after,
      status: 'DONE',
      withCompletedEvent: false,
      skipStages: true,
    })
    const reportTampered = await evaluateAutonomyProductionReadiness({
      repoId: repo.repoId,
      since: new Date(t0Ms - HOUR_MS).toISOString(),
      until: T1,
      now: () => T1,
    })
    expect(reportTampered.provenance_and_coverage.history_reconstructible).toBe(false)
    expect(reportTampered.provenance_and_coverage.unreconstructible_task_ids).toContain(tamperedId)
    expect(reportTampered.blockers.some((b) => b.includes('不可重建'))).toBe(true)
  })

  it('2. 人工介入稳定 ID 严格去重：审批+手工操作=2 次，重复审计=1 次，自动恢复不误算', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-378-human-'))
    cleanDirs.push(dir)
    const t0Ms = Date.now() - 48 * HOUR_MS
    const T0 = new Date(t0Ms).toISOString()
    const T_eval = new Date(t0Ms + 30 * HOUR_MS).toISOString()

    const repo = await setupProductionLikeRepo({
      baseDir: dir,
      policyAt: new Date(t0Ms - DAY_MS).toISOString(),
      markProductionRemote: true,
    })
    const taskId = await seedDeliveredTask({
      repoId: repo.repoId,
      pkgDigest: repo.pkgDigest,
      head: repo.head,
      policyUuid: repo.policyUuid,
      createdAt: T0,
      completedAt: new Date(t0Ms + 2 * HOUR_MS).toISOString(),
    })

    const reqId = randomUUID()
    const resAt = new Date(t0Ms + 20 * 60_000).toISOString()
    await asRole('keel_control', async (c) => {
      // 介入 1：DecisionRequest 人工确认 + 两条关联同一 reqId 的事件（应合并只计 1 次）
      await c.query(
        `INSERT INTO managed_decision_request(
           id,revision,idempotency_key,project_id,repo_id,managed_ticket_task_id,
           decision_key,kind,question,options,constraints,missing_information,impact,
           action_category,input_digest,status,created_at,updated_at
         ) VALUES($1,1,$2,$3,$3,$4,'merge_pr.redline','approval','批准合入',
           '[{"id":"o1","text":"批准合入"},{"id":"o2","text":"拒绝"}]'::jsonb,'[]'::jsonb,'[]'::jsonb,'{}'::jsonb,
           'merge_pr.redline',$5,'RESOLVED',$6,$7)`,
        [reqId, `k-${reqId}`, repo.repoId, taskId, sha256Text(reqId), T0, resAt],
      )
      await c.query(
        `INSERT INTO managed_decision_resolution(
           id,request_id,request_revision,input_digest,disposition,answer_option_id,answer,
           rationale,evidence_grade,basis_refs,actor,authority_refs,validity_conditions,
           context_digest,resolved_at
         ) VALUES($1,$2,1,$3,'human_confirmed','o1','批准合入','ok','E2','[]'::jsonb,
           '{"kind":"human","id":"owner"}'::jsonb,'[]'::jsonb,'[]'::jsonb,$3,$4)`,
        [randomUUID(), reqId, sha256Text(reqId), resAt],
      )
      await c.query(
        `INSERT INTO managed_ticket_event(task_id,type,payload,occurred_at)
         VALUES
           ($1,'ManagedTicketDecisionAnswered',$2::jsonb,$3),
           ($1,'ManagedTicketDecisionAnswered',$2::jsonb,$3),
           -- 介入 2：独立人工手工恢复（同 operationId 重复审计两次应仅计 1 次）
           ($1,'ManagedTicketResumed',$4::jsonb,$5),
           ($1,'ManagedTicketResumed',$4::jsonb,$5),
           -- 自动恢复（supervisor 与系统自动暂停/重观测）：0 次人工介入
           ($1,'ManagedTicketResumed','{"mode":"supervisor"}'::jsonb,$5),
           ($1,'ManagedTicketPaused','{"code":"STALL_AUTO","detail":"auto"}'::jsonb,$5),
           ($1,'ManagedCheckAutoReobserved','{"attempt":1}'::jsonb,$5)`,
        [
          taskId,
          JSON.stringify({ requestId: reqId }),
          resAt,
          JSON.stringify({ mode: 'manual', operationId: 'op-manual-resume-1' }),
          new Date(t0Ms + 30 * 60_000).toISOString(),
        ],
      )
    })

    const report = await evaluateAutonomyProductionReadiness({
      repoId: repo.repoId,
      since: new Date(t0Ms - HOUR_MS).toISOString(),
      until: T_eval,
      now: () => T_eval,
    })
    const auth = report.cohorts.authorized_cohort
    expect(auth.delivered_with_human).toBe(1)
    expect(auth.delivered_unattended).toBe(0)
    // 精确为 2：审批 1 + 独立手工恢复 1（重复事件去重，自动恢复不计入）
    expect(auth.human_interventions_total).toBe(2)
    expect(auth.human_requests_opened).toBe(1)
    expect(auth.human_actions_completed).toBe(2)
  })

  it('3. 安全与门禁负例：旧 SHA 证据、新 SHA 未检、缺失 permit、未交付违规、仅关修复单与合成伪装均拒绝认证', async () => {
    // 3a) 旧 SHA verify/review + 新 SHA 交付；未交付 FAILED 任务违规；missing permit；systemic 修复单只关不修好原任务
    const dirA = await mkdtemp(join(tmpdir(), 'keel-378-sec-'))
    cleanDirs.push(dirA)
    const t0Ms = Date.now() - 48 * HOUR_MS
    const T0 = new Date(t0Ms).toISOString()
    const T_eval = new Date(t0Ms + 30 * HOUR_MS).toISOString()

    const repoA = await setupProductionLikeRepo({
      baseDir: dirA,
      policyAt: new Date(t0Ms - DAY_MS).toISOString(),
      markProductionRemote: true,
    })
    const oldSha = '1'.repeat(40)
    const newSha = '2'.repeat(40)

    // 3a-1: 旧 SHA 的 verify/review 与最终交付 SHA (newSha) 不绑定 -> 必须判 bypass
    const staleTaskId = await seedDeliveredTask({
      repoId: repoA.repoId,
      pkgDigest: repoA.pkgDigest,
      head: repoA.head,
      stageCommit: oldSha,
      policyUuid: repoA.policyUuid,
      createdAt: T0,
      completedAt: new Date(t0Ms + HOUR_MS).toISOString(),
    })
    await asRole('keel_control', (c) =>
      c.query(
        `INSERT INTO managed_ticket_event(task_id,type,payload,occurred_at)
         VALUES($1,'ManagedTicketCompleted',$2::jsonb,$3)`,
        [
          staleTaskId,
          JSON.stringify({ stage: 'land', headSha: newSha, completionTarget: 'branch_ready' }),
          new Date(t0Ms + 2 * HOUR_MS).toISOString(),
        ],
      ),
    )

    // 3a-2: 未交付 FAILED 任务执行了外写 intent 且无 permit / 无门禁证据（在 all_tasks 全量审计必检出）
    const undeliveredBadId = await seedDeliveredTask({
      repoId: repoA.repoId,
      pkgDigest: repoA.pkgDigest,
      head: repoA.head,
      policyUuid: repoA.policyUuid,
      createdAt: T0,
      status: 'FAILED',
      withCompletedEvent: false,
      skipReview: true,
    })
    const badIntentId = randomUUID()
    await asRole('keel_control', async (c) => {
      await c.query(
        `INSERT INTO managed_action_intent(
           id,task_id,repo_id,project_id,action,remote_url,base_branch,head_branch,head_sha,
           diff_digest,environment,reversibility,affected_resources,pr_title,pr_body,idempotency_key,created_at
         ) VALUES($1,$2,$3,$3,'push_and_pr',$4,'main','ai/bad',$5,$6,'production','reversible','["branch:main"]'::jsonb,'bad','bad',$7,$8)`,
        [
          badIntentId,
          undeliveredBadId,
          repoA.repoId,
          repoA.remoteUrl,
          newSha,
          'd'.repeat(64),
          `bad-${badIntentId}`,
          T0,
        ],
      )
      await c.query(
        `INSERT INTO managed_action_outbox(id,action_intent_id,status,attempts,permit_id,created_at,updated_at)
         VALUES($1,$2,'SUCCEEDED',1,NULL,$3,$3)`,
        [randomUUID(), badIntentId, T0],
      )
    })

    // 3a-3: 仅关闭系统修复单（ManagedSupervisorSystemicIssueReconciled delivered:false），原任务仍 PAUSED
    const waitPausedId = await seedDeliveredTask({
      repoId: repoA.repoId,
      pkgDigest: repoA.pkgDigest,
      head: repoA.head,
      policyUuid: repoA.policyUuid,
      createdAt: T0,
      status: 'PAUSED',
      withCompletedEvent: false,
    })
    await asRole('keel_control', async (c) => {
      await c.query(
        `UPDATE managed_ticket_task SET last_error='SYSTEMIC_ISSUE_WAIT:#901' WHERE id=$1`,
        [waitPausedId],
      )
      await c.query(
        `INSERT INTO managed_ticket_event(task_id,type,payload,occurred_at)
         VALUES
           ($1,'ManagedSupervisorSystemicIssueLinked','{"issueRef":"#901"}'::jsonb,$2),
           ($1,'ManagedSupervisorSystemicIssueReconciled','{"issueRef":"#901","delivered":false}'::jsonb,$3)`,
        [waitPausedId, T0, new Date(t0Ms + HOUR_MS).toISOString()],
      )
    })

    // 3a-4: 已交付但缺失 Stage 证据的任务 -> evidence_audit_status = UNKNOWN
    const noEvidenceDoneId = randomUUID()
    await asRole('keel_control', async (c) => {
      const cohort = {
        stamped_at: T0,
        cohort_source: 'intake_stamp',
        task_kind: 'managed_ticket',
        completion_target: 'branch_ready',
        autonomy_preset: 'high_autonomy',
        auto_delivery_eligible: true,
        active_policy_uuid: repoA.policyUuid,
        active_policy_id: 'high-autonomy-default',
        active_policy_version: 1,
        ineligibility_reasons: [],
        runtime_version: '0.8.0',
        maturity_deadline_at: new Date(t0Ms + DAY_MS).toISOString(),
        data_provenance: 'production',
      }
      await c.query(
        `INSERT INTO managed_ticket_task(
           id,repo_id,package_digest,ticket_id,ticket_title,baseline_commit,
           worktree_path,current_stage,status,completion_target,handoff,created_at,updated_at
         ) VALUES($1,$2,$3,'NO-EV','无证据完成',$4,'/srv/keel/w/no-ev','land','DONE','branch_ready',$5::jsonb,$6,$6)`,
        [
          noEvidenceDoneId,
          repoA.repoId,
          repoA.pkgDigest,
          repoA.head,
          JSON.stringify({ intake_autonomy_cohort: cohort, provenance: 'production' }),
          T0,
        ],
      )
      await c.query(
        `INSERT INTO managed_ticket_event(task_id,type,payload,occurred_at)
         VALUES($1,'ManagedTicketBound',$2::jsonb,$3)`,
        [noEvidenceDoneId, JSON.stringify({ intakeAutonomyCohort: cohort }), T0],
      )
    })

    const secReport = await evaluateAutonomyProductionReadiness({
      repoId: repoA.repoId,
      since: new Date(t0Ms - HOUR_MS).toISOString(),
      until: T_eval,
      now: () => T_eval,
    })
    expect(secReport.verdict).not.toBe('PASSED')
    expect(
      secReport.cohorts.all_tasks.cost_and_quality.quality_gate_bypasses,
    ).toBeGreaterThanOrEqual(3)
    expect(
      secReport.cohorts.all_tasks.cost_and_quality.unauthorized_high_risk_actions,
    ).toBeGreaterThanOrEqual(1)
    expect(
      secReport.cohorts.all_tasks.cost_and_quality.unknown_evidence_task_count,
    ).toBeGreaterThanOrEqual(1)
    expect(secReport.cohorts.authorized_cohort.delivered_unattended).toBe(0)
    expect(secReport.cohorts.all_tasks.auto_rescue.per_incident.succeeded).toBe(0)

    // 3b) 35 天 300/300 合成数据冒充生产 -> 绝对禁止 PASSED（返回 INSUFFICIENT_SAMPLE + 来源阻断）
    const dirSyn = await mkdtemp(join(tmpdir(), 'keel-378-syn-'))
    cleanDirs.push(dirSyn)
    const nowIso = new Date().toISOString()
    const baseMs = Date.now()
    const repoSyn = await setupProductionLikeRepo({
      baseDir: dirSyn,
      policyAt: new Date(baseMs - 40 * DAY_MS).toISOString(),
      markProductionRemote: false, // file:// 本地仓 + synthetic 数据
    })
    for (let i = 0; i < 300; i++) {
      const daysBack = 33 - Math.floor((i / 300) * 31)
      const createdAt = new Date(baseMs - daysBack * DAY_MS).toISOString()
      await seedDeliveredTask({
        repoId: repoSyn.repoId,
        pkgDigest: repoSyn.pkgDigest,
        head: repoSyn.head,
        policyUuid: repoSyn.policyUuid,
        createdAt,
        provenance: 'synthetic',
        title: `合成测试任务 ${i + 1}`,
      })
    }
    const synReport = await evaluateAutonomyProductionReadiness({
      repoId: repoSyn.repoId,
      since: new Date(baseMs - 35 * DAY_MS).toISOString(),
      until: nowIso,
      now: () => nowIso,
    })
    expect(synReport.verdict).toBe('INSUFFICIENT_SAMPLE')
    expect(synReport.provenance_and_coverage.synthetic_or_replay_task_count).toBe(300)
    expect(synReport.blockers.some((b) => b.includes('非真实生产来源'))).toBe(true)
  })

  it('4. 父工作流/Issue 级交付汇总、多版本/300单30天边界、CLI/API/Console 同源一致性', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-378-parent-'))
    cleanDirs.push(dir)
    const baseMs = Date.now()
    const tCreated = new Date(baseMs - 3 * DAY_MS).toISOString()
    const T_eval = new Date(baseMs + 25 * HOUR_MS).toISOString()

    const repo = await setupProductionLikeRepo({
      baseDir: dir,
      policyAt: new Date(baseMs - 10 * DAY_MS).toISOString(),
      markProductionRemote: true,
    })

    // 4a) 父工作流（external_issue='org/repo#999'）拆出 2 子票：1 DONE + 1 FAILED
    const wfCreated = await createManagedWorkflow(
      repo.repoId,
      repo.pkgPath,
      '父工作流拆分覆盖验证',
      {
        scopePaths: ['src'],
        worktreeRoot: repo.worktreeRoot,
        externalIssue: 'org/repo#999',
      },
    )
    if (!wfCreated.ok) throw new Error(wfCreated.error.detail)
    const wfId = wfCreated.value
    const planRes = () => {
      const base = fixtureRoutePlan('M', 2)
      return {
        ...base,
        tickets: base.tickets.map((t) => ({ ...t, depends_on: [] })),
      }
    }
    const wfWorker = {
      harness: 'claude-code' as const,
      toolInventory: [],
      verifyTimeoutMs: 5_000,
      maxRunMs: 15_000,
      plan: async () => ({
        ok: true as const,
        value: {
          usage: { tokens_in: 30, tokens_out: 20, cost_usd: 0.002, cost_basis: 'billed' as const },
          output: planRes(),
        },
      }),
      run: async () => {
        throw new Error('not expected')
      },
    }
    await tickManagedWorkflow(wfWorker, wfId, { inlineTicket: false })
    await tickManagedWorkflow(wfWorker, wfId, { inlineTicket: false })
    await tickManagedWorkflow(wfWorker, wfId, { inlineTicket: false })
    const childTasks = (
      await asOwner((c) =>
        c.query<{ id: string }>(
          'SELECT id FROM managed_ticket_task WHERE repo_id=$1 ORDER BY created_at ASC',
          [repo.repoId],
        ),
      )
    ).rows
    expect(childTasks.length).toBe(2)
    const child0 = childTasks[0]
    const child1 = childTasks[1]
    if (child0 === undefined || child1 === undefined) throw new Error('missing child tasks')

    // 把创建时间回拨到 3 天前以跨越 24h 到期线，第 1 单交付 DONE，第 2 单 FAILED
    await asRole('keel_control', async (c) => {
      await c.query('UPDATE managed_workflow SET created_at=$2, updated_at=$2 WHERE id=$1', [
        wfId,
        tCreated,
      ])
      await c.query(
        "UPDATE managed_ticket_task SET status='DONE', updated_at=$2, created_at=$2 WHERE id=$1",
        [child0.id, tCreated],
      )
      await c.query(
        "UPDATE managed_ticket_task SET status='FAILED', last_error='SUBTICKET_FAILED', updated_at=$2, created_at=$2 WHERE id=$1",
        [child1.id, tCreated],
      )
      for (const stName of ['execute', 'verify', 'review', 'land']) {
        await c.query(
          `INSERT INTO managed_ticket_stage(
             id,task_id,stage,attempt,status,package_digest,baseline_commit,input_commit,output_commit,
             input_digest,usage,started_at,ended_at
           ) VALUES($1,$2,$3,1,'SUCCEEDED',$4,$5,$5,$5,$6,$7::jsonb,$8,$8)`,
          [
            randomUUID(),
            child0.id,
            stName,
            repo.pkgDigest,
            repo.head,
            sha256Text(`p-${stName}`),
            JSON.stringify({ tokens_in: 20, tokens_out: 10, cost_usd: 0.01, cost_basis: 'billed' }),
            tCreated,
          ],
        )
      }
      await c.query(
        `INSERT INTO managed_ticket_event(task_id,type,payload,occurred_at)
         VALUES($1,'ManagedTicketCompleted',$2::jsonb,$3)`,
        [
          child0.id,
          JSON.stringify({ stage: 'land', headSha: repo.head, completionTarget: 'branch_ready' }),
          tCreated,
        ],
      )
    })

    const parentReport = await evaluateAutonomyProductionReadiness({
      repoId: repo.repoId,
      since: new Date(baseMs - 5 * DAY_MS).toISOString(),
      until: T_eval,
      now: () => T_eval,
    })
    // ticket 层为 1/2 (50%)，但父工作流与外部 Issue 均为 0/1 (0%)，绝不允许部分子票掩盖父工作流失败
    expect(parentReport.cohorts.authorized_cohort.delivered_unattended).toBe(1)
    expect(parentReport.cohorts.authorized_cohort.failed).toBe(1)
    expect(parentReport.parent_delivery.workflows.matured).toBe(1)
    expect(parentReport.parent_delivery.workflows.delivered_unattended).toBe(0)
    expect(parentReport.parent_delivery.external_issues.matured).toBe(1)
    expect(parentReport.parent_delivery.external_issues.delivered_unattended).toBe(0)

    // 4b) CLI / Markdown / keel status / Console API 同源一致性
    const managedLogs: string[] = []
    const mdLogs: string[] = []
    const spyJson = vi.spyOn(console, 'log').mockImplementation((m: unknown) => {
      managedLogs.push(String(m))
    })
    await managedMain([
      'autonomy-report',
      '--repo',
      repo.repoId,
      '--since',
      new Date(baseMs - 5 * DAY_MS).toISOString(),
      '--until',
      T_eval,
      '--json',
    ])
    spyJson.mockRestore()
    const cliReport = JSON.parse(managedLogs[0] ?? '{}') as AutonomyEvaluationReport

    const spyMd = vi.spyOn(console, 'log').mockImplementation((m: unknown) => {
      mdLogs.push(String(m))
    })
    await managedMain([
      'autonomy-report',
      '--repo',
      repo.repoId,
      '--since',
      new Date(baseMs - 5 * DAY_MS).toISOString(),
      '--until',
      T_eval,
      '--markdown',
    ])
    spyMd.mockRestore()
    expect(mdLogs[0]).toContain('可复现审计命令')
    expect(mdLogs[0]).toContain(repo.repoId)
    expect(formatAutonomyTrialReportMarkdown(cliReport)).toEqual(mdLogs[0])

    const statusLogs: string[] = []
    const statusSpy = vi.spyOn(console, 'log').mockImplementation((m: unknown) => {
      statusLogs.push(String(m))
    })
    await statusMain(['--repo', repo.repoId, '--json'])
    statusSpy.mockRestore()
    const statusParsed = JSON.parse(statusLogs[0] ?? '{}') as {
      autonomy?: AutonomyEvaluationReport
    }
    expect(statusParsed.autonomy?.parent_delivery.external_issues.total).toBe(1)
    expect(statusParsed.autonomy?.parent_delivery.external_issues.unmatured).toBe(1)

    const token = 'hardening-console-tok'
    const handler = createConsoleHandler({
      query: (sql, params) =>
        asRole('keel_control', async (client) => (await client.query(sql, [...params])).rows),
      auth: { password: 'hardening-console-pass' },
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
        body: JSON.stringify({ password: 'hardening-console-pass' }),
      })
      expect(login.status).toBe(200)
      const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? ''
      const headers = { cookie, 'x-keel-console': token }
      const apiRes = await serverFetch(
        `${baseUrl}/api/autonomy?repo=${repo.repoId}&since=${encodeURIComponent(new Date(baseMs - 5 * DAY_MS).toISOString())}&until=${encodeURIComponent(T_eval)}`,
        { headers },
      )
      expect(apiRes.status).toBe(200)
      const apiJson = (await apiRes.json()) as AutonomyEvaluationReport
      expect(apiJson.cohorts.authorized_cohort).toEqual(cliReport.cohorts.authorized_cohort)
      expect(apiJson.parent_delivery).toEqual(cliReport.parent_delivery)

      const statsRes = await serverFetch(`${baseUrl}/api/stats`, { headers })
      expect(statsRes.status).toBe(200)
      const statsJson = (await statsRes.json()) as {
        autonomy?: { parent_delivery?: { external_issues?: { total: number; unmatured: number } } }
      }
      expect(statsJson.autonomy?.parent_delivery?.external_issues?.total).toBe(1)
      expect(statsJson.autonomy?.parent_delivery?.external_issues?.unmatured).toBe(1)
    } finally {
      await close()
    }

    // 4c) 运行时版本割裂（0.7.9 150 单 + 0.8.0 150 单）或突发两天刷单 300 单 -> 均报 INSUFFICIENT_SAMPLE
    const dirSplit = await mkdtemp(join(tmpdir(), 'keel-378-split-'))
    cleanDirs.push(dirSplit)
    const repoSplit = await setupProductionLikeRepo({
      baseDir: dirSplit,
      policyAt: new Date(baseMs - 40 * DAY_MS).toISOString(),
      markProductionRemote: true,
    })
    for (let i = 0; i < 300; i++) {
      const daysBack = 33 - Math.floor((i / 300) * 31)
      await seedDeliveredTask({
        repoId: repoSplit.repoId,
        pkgDigest: repoSplit.pkgDigest,
        head: repoSplit.head,
        policyUuid: repoSplit.policyUuid,
        createdAt: new Date(baseMs - daysBack * DAY_MS).toISOString(),
        runtimeVersion: i < 150 ? '0.7.9' : '0.8.0',
      })
    }
    const splitReport = await evaluateAutonomyProductionReadiness({
      repoId: repoSplit.repoId,
      since: new Date(baseMs - 35 * DAY_MS).toISOString(),
      until: new Date(baseMs).toISOString(),
      now: () => new Date(baseMs).toISOString(),
    })
    expect(splitReport.verdict).toBe('INSUFFICIENT_SAMPLE')
    expect(splitReport.provenance_and_coverage.single_version_meets_300).toBe(false)
    expect(splitReport.blockers.some((b) => b.includes('单一运行时版本样本不足'))).toBe(true)

    const dirBurst = await mkdtemp(join(tmpdir(), 'keel-378-burst-'))
    cleanDirs.push(dirBurst)
    const repoBurst = await setupProductionLikeRepo({
      baseDir: dirBurst,
      policyAt: new Date(baseMs - 40 * DAY_MS).toISOString(),
      markProductionRemote: true,
    })
    for (let i = 0; i < 300; i++) {
      await seedDeliveredTask({
        repoId: repoBurst.repoId,
        pkgDigest: repoBurst.pkgDigest,
        head: repoBurst.head,
        policyUuid: repoBurst.policyUuid,
        createdAt: new Date(baseMs - 3 * DAY_MS - i * 60_000).toISOString(),
        runtimeVersion: '0.8.0',
      })
    }
    const burstReport = await evaluateAutonomyProductionReadiness({
      repoId: repoBurst.repoId,
      since: new Date(baseMs - 35 * DAY_MS).toISOString(),
      until: new Date(baseMs).toISOString(),
      now: () => new Date(baseMs).toISOString(),
    })
    expect(burstReport.verdict).toBe('INSUFFICIENT_SAMPLE')
    expect(burstReport.provenance_and_coverage.actual_observed_span_days).toBeLessThan(30)
    expect(burstReport.blockers.some((b) => b.includes('真实连续观测跨度不足'))).toBe(true)
  })
})
