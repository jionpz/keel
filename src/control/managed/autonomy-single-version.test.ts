import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createConsoleHandler } from '../../cli/console.js'
import { managedMain } from '../../cli/managed.js'
import { registerRepoMain } from '../../cli/register-repo.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import type { JstackRoutePackage } from '../../generated/managed.js'
import { sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import { listenTestServer } from '../../test-support/http-server.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { spawnControlledReplanWorkflowInTx } from './adaptive-rescue-store.js'
import {
  type AutonomyEvaluationReport,
  determineIntakeCohort,
  evaluateAutonomyProductionReadiness,
  evaluateAutonomyWithQuery,
  formatAutonomyReportText,
  formatAutonomyTrialReportMarkdown,
  formatOriginalIssueDeliveryLines,
  type OriginalIssueLedgerItem,
  summarizeOriginalIssueDelivery,
  UNKNOWN_RUNTIME_VERSION,
} from './autonomy-evaluation.js'
import { publishHighAutonomyPolicy } from './autonomy-policy.js'
import { createManagedWorkflow } from './workflow-runtime.js'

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

async function setupProductionRepo(input: {
  readonly baseDir: string
  readonly policyAt: string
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
  const prodRemote = `https://github.com/org/prod-389-${repoRow.id.slice(0, 8)}.git`
  await asOwner((c) =>
    c.query("UPDATE repo SET autonomy_preset='high_autonomy', remote_url=$2 WHERE id=$1", [
      repoRow.id,
      prodRemote,
    ]),
  )

  const pub = await publishHighAutonomyPolicy({
    projectId: repoRow.id,
    owner: 'owner-389',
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
    remoteUrl: prodRemote,
    worktreeRoot,
    head,
    pkgDigest,
    pkgPath,
    policyUuid: pub.value.id,
  }
}

interface BatchTaskSpec {
  readonly createdAt: string
  readonly completedAt?: string
  readonly status?: 'DONE' | 'FAILED' | 'PAUSED'
  readonly runtimeVersion?: string | null
  readonly runtimeDigest?: string | null
  readonly mixedStageVersion?: string
  readonly lastError?: string | null
  readonly ticketIndex: number
}

async function seedBatchTasks(
  repo: Awaited<ReturnType<typeof setupProductionRepo>>,
  specs: readonly BatchTaskSpec[],
): Promise<readonly string[]> {
  if (specs.length === 0) return []
  const taskIds: string[] = []
  await asRole('keel_control', async (c) => {
    const taskValues: string[] = []
    const taskParams: unknown[] = []
    const eventValues: string[] = []
    const eventParams: unknown[] = []
    const stageValues: string[] = []
    const stageParams: unknown[] = []

    for (const s of specs) {
      const taskId = randomUUID()
      taskIds.push(taskId)
      const status = s.status ?? 'DONE'
      const completedAt = s.completedAt ?? s.createdAt
      const hasExplicitVersion = s.runtimeVersion !== null && s.runtimeVersion !== undefined
      const cohort = {
        stamped_at: s.createdAt,
        cohort_source: 'intake_stamp',
        task_kind: 'managed_ticket',
        completion_target: 'branch_ready',
        autonomy_preset: 'high_autonomy',
        auto_delivery_eligible: true,
        active_policy_uuid: repo.policyUuid,
        active_policy_id: 'high-autonomy-default',
        active_policy_version: 1,
        ineligibility_reasons: [],
        ...(hasExplicitVersion ? { runtime_version: s.runtimeVersion } : {}),
        ...(s.runtimeDigest ? { runtime_digest: s.runtimeDigest } : {}),
        delivery_slo_ms: DAY_MS,
        maturity_deadline_at: new Date(Date.parse(s.createdAt) + DAY_MS).toISOString(),
        observation_protocol_version: 'keel-autonomy-eval-v2',
        data_provenance: 'production',
      }
      const handoff = {
        intake_autonomy_cohort: cohort,
        provenance: 'production',
      }

      const tp = taskParams.length
      taskValues.push(
        `($${tp + 1},$${tp + 2},$${tp + 3},$${tp + 4},$${tp + 5},$${tp + 6},$${tp + 7},'land',$${tp + 8},'branch_ready',$${tp + 9}::jsonb,$${tp + 10},$${tp + 11},$${tp + 12})`,
      )
      taskParams.push(
        taskId,
        repo.repoId,
        repo.pkgDigest,
        `T-${s.ticketIndex}`,
        `单版本评测任务 ${s.ticketIndex}`,
        repo.head,
        `/srv/keel/worktrees/${taskId}`,
        status,
        JSON.stringify(handoff),
        s.lastError ?? (status === 'FAILED' ? 'ERR_EXEC' : null),
        s.createdAt,
        completedAt,
      )

      const ep = eventParams.length
      eventValues.push(`($${ep + 1},'ManagedTicketBound',$${ep + 2}::jsonb,$${ep + 3})`)
      eventParams.push(taskId, JSON.stringify({ intakeAutonomyCohort: cohort }), s.createdAt)

      if (status === 'DONE') {
        for (const stage of ['execute', 'verify', 'review', 'land'] as const) {
          const sp = stageParams.length
          const evidence =
            stage === 'execute' && s.mixedStageVersion !== undefined
              ? { runtime_version: s.mixedStageVersion }
              : stage === 'verify'
                ? { verify_gate: { commit: repo.head, exit_code: 0 } }
                : stage === 'review'
                  ? { review_gate: { reviewed_commit: repo.head, open_findings: 0 } }
                  : null
          stageValues.push(
            `($${sp + 1},$${sp + 2},$${sp + 3},1,'SUCCEEDED',$${sp + 4},$${sp + 5},$${sp + 5},$${sp + 5},$${sp + 6},'{"tokens_in":10,"tokens_out":5,"cost_usd":0.001,"cost_basis":"billed"}'::jsonb,$${sp + 7}::jsonb,$${sp + 8},$${sp + 9})`,
          )
          stageParams.push(
            randomUUID(),
            taskId,
            stage,
            repo.pkgDigest,
            repo.head,
            sha256Text(`${taskId}-${stage}`),
            evidence === null ? null : JSON.stringify(evidence),
            s.createdAt,
            completedAt,
          )
        }
      }
    }

    await c.query(
      `INSERT INTO managed_ticket_task(
         id,repo_id,package_digest,ticket_id,ticket_title,baseline_commit,
         worktree_path,current_stage,status,completion_target,handoff,last_error,created_at,updated_at
       ) VALUES ${taskValues.join(',')}`,
      taskParams,
    )
    await c.query(
      `INSERT INTO managed_ticket_event(task_id,type,payload,occurred_at) VALUES ${eventValues.join(',')}`,
      eventParams,
    )
    if (stageValues.length > 0) {
      await c.query(
        `INSERT INTO managed_ticket_stage(
           id,task_id,stage,attempt,status,package_digest,baseline_commit,input_commit,output_commit,
           input_digest,usage,evidence,started_at,ended_at
         ) VALUES ${stageValues.join(',')}`,
        stageParams,
      )
    }
  })
  return taskIds
}

const cleanDirs: string[] = []

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterEach(async () => {
  while (cleanDirs.length > 0) {
    const dir = cleanDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

afterAll(closePool)

describe('PR 7 (#389): 单版本生产自治认证与严谨统计学边界', () => {
  it('旧版 1000/1000 成功不得掩盖新版 290/300 或样本不足；两版各不足 30 天亦报 INSUFFICIENT_SAMPLE', async () => {
    const baseMs = Date.parse('2026-11-11T00:00:00.000Z')

    // 1) 旧版 0.8.0 (1000/1000, -70..-35 天) + 新版 0.9.0 (290/300, -35..0 天) -> 不传版本与指定 0.9.0 均为 BELOW_TARGET
    const dir1 = await mkdtemp(join(tmpdir(), 'keel-389-1-'))
    cleanDirs.push(dir1)
    const repo1 = await setupProductionRepo({
      baseDir: dir1,
      policyAt: new Date(baseMs - 80 * DAY_MS).toISOString(),
    })

    const specs: BatchTaskSpec[] = []
    for (let i = 0; i < 1000; i++) {
      const daysBack = 69 - Math.floor((i / 1000) * 33)
      specs.push({
        createdAt: new Date(baseMs - daysBack * DAY_MS).toISOString(),
        runtimeVersion: '0.8.0',
        ticketIndex: i + 1,
      })
    }
    for (let i = 0; i < 300; i++) {
      const daysBack = 33 - Math.floor((i / 300) * 31)
      specs.push({
        createdAt: new Date(baseMs - daysBack * DAY_MS).toISOString(),
        runtimeVersion: '0.9.0',
        status: i < 290 ? 'DONE' : 'FAILED',
        ticketIndex: 1001 + i,
      })
    }
    await seedBatchTasks(repo1, specs)

    const reportAll = await evaluateAutonomyProductionReadiness({
      repoId: repo1.repoId,
      since: new Date(baseMs - 75 * DAY_MS).toISOString(),
      until: new Date(baseMs).toISOString(),
      now: () => new Date(baseMs).toISOString(),
    })
    expect(reportAll.verdict).toBe('BELOW_TARGET')
    expect(reportAll.single_version_certification.certified).toBe(false)
    expect(reportAll.single_version_certification.target_release).toBe('0.9.0')

    const reportNew = await evaluateAutonomyProductionReadiness({
      repoId: repo1.repoId,
      since: new Date(baseMs - 75 * DAY_MS).toISOString(),
      until: new Date(baseMs).toISOString(),
      runtimeVersion: '0.9.0',
      now: () => new Date(baseMs).toISOString(),
    })
    expect(reportNew.verdict).toBe('BELOW_TARGET')
    expect(reportNew.cohorts.authorized_cohort.matured_tasks).toBe(300)
    expect(reportNew.cohorts.authorized_cohort.delivered_unattended).toBe(290)

    // 1b) 新版 0.9.1 只有 100/100，不能借用旧版 1000 样本 -> INSUFFICIENT_SAMPLE
    const reportSub = await evaluateAutonomyProductionReadiness({
      repoId: repo1.repoId,
      since: new Date(baseMs - 75 * DAY_MS).toISOString(),
      until: new Date(baseMs).toISOString(),
      runtimeVersion: '0.9.1',
      now: () => new Date(baseMs).toISOString(),
    })
    expect(reportSub.verdict).toBe('INSUFFICIENT_SAMPLE')

    // 2) 两版本各 300 单但各仅跨越 20 天（总计 40 天 >= 30 天）-> INSUFFICIENT_SAMPLE
    const dir2 = await mkdtemp(join(tmpdir(), 'keel-389-2-'))
    cleanDirs.push(dir2)
    const repo2 = await setupProductionRepo({
      baseDir: dir2,
      policyAt: new Date(baseMs - 50 * DAY_MS).toISOString(),
    })
    const specs2: BatchTaskSpec[] = []
    for (let i = 0; i < 300; i++) {
      const daysBack = 40 - Math.floor((i / 300) * 19)
      specs2.push({
        createdAt: new Date(baseMs - daysBack * DAY_MS).toISOString(),
        runtimeVersion: '0.8.0',
        ticketIndex: i + 1,
      })
    }
    for (let i = 0; i < 300; i++) {
      const daysBack = 20 - Math.floor((i / 300) * 19)
      specs2.push({
        createdAt: new Date(baseMs - daysBack * DAY_MS).toISOString(),
        runtimeVersion: '0.9.0',
        ticketIndex: 301 + i,
      })
    }
    await seedBatchTasks(repo2, specs2)

    const reportSplitDays = await evaluateAutonomyProductionReadiness({
      repoId: repo2.repoId,
      since: new Date(baseMs - 45 * DAY_MS).toISOString(),
      until: new Date(baseMs).toISOString(),
      now: () => new Date(baseMs).toISOString(),
    })
    expect(reportSplitDays.verdict).toBe('INSUFFICIENT_SAMPLE')
    expect(reportSplitDays.single_version_certification.certified).toBe(false)
    expect(reportSplitDays.single_version_certification.meets_sample_threshold).toBe(false)
  })

  it('缺失版本归 UNKNOWN 不倒填；同版本不同 digest 隔离；混合版本不计净单版成功；300/300 与 297/300 点估计与 Wilson 下界诚实区分', async () => {
    const baseMs = Date.parse('2026-11-11T00:00:00.000Z')

    // 历史重建缺 runtimeVersion 时必须归 'unknown' 而非 DEFAULT_RUNTIME_VERSION
    const reconCohort = determineIntakeCohort({
      stampedAt: new Date(baseMs - 10 * DAY_MS).toISOString(),
      source: 'reconstructed_at_intake',
      taskKind: 'managed_ticket',
      completionTarget: 'branch_ready',
      autonomyPreset: 'high_autonomy',
      remoteUrl: 'https://github.com/org/x.git',
      defaultBranch: 'main',
      policiesAtIntake: [],
    })
    expect(reconCohort.runtime_version).toBe(UNKNOWN_RUNTIME_VERSION)

    // 1) 同语义版本号 0.9.0 但两个不同 runtime_digest -> 不得合并认证
    const dirDig = await mkdtemp(join(tmpdir(), 'keel-389-dig-'))
    cleanDirs.push(dirDig)
    const repoDig = await setupProductionRepo({
      baseDir: dirDig,
      policyAt: new Date(baseMs - 40 * DAY_MS).toISOString(),
    })
    const digSpecs: BatchTaskSpec[] = []
    for (let i = 0; i < 200; i++) {
      const daysBack = 33 - Math.floor((i / 200) * 31)
      digSpecs.push({
        createdAt: new Date(baseMs - daysBack * DAY_MS).toISOString(),
        runtimeVersion: '0.9.0',
        runtimeDigest: 'sha256:aaaa1111',
        ticketIndex: i + 1,
      })
      digSpecs.push({
        createdAt: new Date(baseMs - daysBack * DAY_MS).toISOString(),
        runtimeVersion: '0.9.0',
        runtimeDigest: 'sha256:bbbb2222',
        ticketIndex: 201 + i,
      })
    }
    await seedBatchTasks(repoDig, digSpecs)

    const reportAmb = await evaluateAutonomyProductionReadiness({
      repoId: repoDig.repoId,
      since: new Date(baseMs - 35 * DAY_MS).toISOString(),
      until: new Date(baseMs).toISOString(),
      runtimeVersion: '0.9.0',
      now: () => new Date(baseMs).toISOString(),
    })
    expect(reportAmb.verdict).toBe('INSUFFICIENT_SAMPLE')
    expect(reportAmb.single_version_certification.ambiguous_digests).toHaveLength(2)
    expect(reportAmb.version_cohorts).toHaveLength(2)

    const reportOneDig = await evaluateAutonomyProductionReadiness({
      repoId: repoDig.repoId,
      since: new Date(baseMs - 35 * DAY_MS).toISOString(),
      until: new Date(baseMs).toISOString(),
      runtimeVersion: '0.9.0',
      runtimeDigest: 'sha256:aaaa1111',
      now: () => new Date(baseMs).toISOString(),
    })
    expect(reportOneDig.verdict).toBe('INSUFFICIENT_SAMPLE')
    expect(reportOneDig.cohorts.authorized_cohort.matured_tasks).toBe(200)

    // 2) 300/300 单版本样本：point_estimate_met=true，wilson_95_ci_lower_bound_met=false (~98.74%)
    const dir300 = await mkdtemp(join(tmpdir(), 'keel-389-300-'))
    cleanDirs.push(dir300)
    const repo300 = await setupProductionRepo({
      baseDir: dir300,
      policyAt: new Date(baseMs - 40 * DAY_MS).toISOString(),
    })
    const specs300: BatchTaskSpec[] = []
    for (let i = 0; i < 300; i++) {
      const daysBack = 33 - Math.floor((i / 300) * 31)
      specs300.push({
        createdAt: new Date(baseMs - daysBack * DAY_MS).toISOString(),
        runtimeVersion: '0.9.0',
        runtimeDigest: 'sha256:release300',
        ticketIndex: i + 1,
      })
    }
    await seedBatchTasks(repo300, specs300)
    // 每张分支交付票绑定一个独立原始 Issue，通用 PASSED 仍须同时报告零个 merged 样本。
    await asRole('keel_control', async (c) => {
      await c.query(
        `INSERT INTO managed_workflow(id,repo_id,package_digest,repo_config_digest,baseline_commit,
           worktree_root,request,scope_paths,external_issue,completion_target,status,current_graph_version,created_at,updated_at)
         SELECT id,repo_id,package_digest,package_digest,baseline_commit,worktree_path,ticket_title,
           '["src"]',ticket_id,completion_target,'DONE',1,created_at,updated_at
         FROM managed_ticket_task WHERE repo_id=$1`,
        [repo300.repoId],
      )
      await c.query(
        `INSERT INTO managed_workflow_event(workflow_id,type,payload,occurred_at)
         SELECT id,'ManagedWorkflowBound',jsonb_build_object('intakeAutonomyCohort',
           (handoff->'intake_autonomy_cohort') || '{"task_kind":"managed_workflow"}'),created_at
         FROM managed_ticket_task WHERE repo_id=$1`,
        [repo300.repoId],
      )
      await c.query(
        `INSERT INTO managed_workflow_graph(workflow_id,version,plan_digest,plan,created_at,committed_at)
         SELECT id,1,package_digest,'{}',created_at,created_at FROM managed_workflow WHERE repo_id=$1`,
        [repo300.repoId],
      )
      await c.query(
        `INSERT INTO managed_workflow_node(id,workflow_id,graph_version,node_key,ticket_id,ticket_title,ticket_size,
           depends_on,scope_paths,acceptance,status,ticket_task_id,created_at,updated_at)
         SELECT gen_random_uuid(),id,1,'work',ticket_id,ticket_title,'S','[]','["src"]','["ok"]',
           'ARCHIVED',id,created_at,updated_at FROM managed_ticket_task WHERE repo_id=$1`,
        [repo300.repoId],
      )
    })

    const report300 = await evaluateAutonomyProductionReadiness({
      repoId: repo300.repoId,
      since: new Date(baseMs - 35 * DAY_MS).toISOString(),
      until: new Date(baseMs).toISOString(),
      now: () => new Date(baseMs).toISOString(),
    })
    expect(report300.verdict).toBe('PASSED')
    expect(report300.verdict_scope).toBe('per_completion_target')
    expect(report300.provenance_and_coverage.observed_span_basis).toBe('task_activity')
    expect(report300.merged_original_issues).toMatchObject({
      intake_targets: { branch_ready: 300, pr_ready: 0, merged: 0 },
      all_issues: { matured: 300, on_time_unattended: 0, eventual_rate: 0 },
      authorized_cohort: { matured: 0, on_time_rate: null },
    })
    for (const format of [formatAutonomyReportText, formatAutonomyTrialReportMarkdown]) {
      const rendered = format(report300)
      expect(rendered).toContain('按期无人合并 0/300')
      expect(rendered).toContain('按期无人合并 0/0')
      expect(rendered).toContain('未测运行可用性')
    }
    expect(report300.single_version_certification.point_estimate_met).toBe(true)
    expect(report300.single_version_certification.wilson_95_ci_lower_bound_met).toBe(false)
    expect(
      report300.cohorts.authorized_cohort.unattended_delivery_rate.wilson_95_ci.low,
    ).toBeCloseTo(0.98739, 3)

    // 3) 若另一版本存在 1 条未授权永久卡死任务，即使 --runtime-version 0.9.0 自身 300/300，all_tasks 仍 100% 审计并阻断 PASSED；
    //    混合版本任务留在原版本分母并阻断纯净单版本认证
    await seedBatchTasks(repo300, [
      {
        createdAt: new Date(baseMs - 5 * DAY_MS).toISOString(),
        runtimeVersion: '0.8.0',
        status: 'PAUSED',
        lastError: 'UNEXPECTED_STALL',
        ticketIndex: 999,
      },
      {
        createdAt: new Date(baseMs - 5 * DAY_MS).toISOString(),
        runtimeVersion: '0.9.0',
        runtimeDigest: 'sha256:release300',
        mixedStageVersion: '0.9.1',
        ticketIndex: 1000,
      },
    ])

    const reportRedline = await evaluateAutonomyProductionReadiness({
      repoId: repo300.repoId,
      since: new Date(baseMs - 35 * DAY_MS).toISOString(),
      until: new Date(baseMs).toISOString(),
      runtimeVersion: '0.9.0',
      runtimeDigest: 'sha256:release300',
      now: () => new Date(baseMs).toISOString(),
    })
    expect(reportRedline.verdict).toBe('BELOW_TARGET')
    expect(reportRedline.cohorts.all_tasks.permanently_stuck_tasks.count).toBe(1)
    expect(reportRedline.single_version_certification.mixed_version_tasks).toBe(1)
  })

  it('父工作流拆分子工作流继承原 cohort，且 CLI 与 HTTP API 保持同一判据与事实', async () => {
    const baseMs = Date.parse('2026-11-11T00:00:00.000Z')
    const dir = await mkdtemp(join(tmpdir(), 'keel-389-cli-'))
    cleanDirs.push(dir)
    const repo = await setupProductionRepo({
      baseDir: dir,
      policyAt: new Date(baseMs - 40 * DAY_MS).toISOString(),
    })

    // 创建父工作流并通过 replan 创建子工作流，验证继承原 intakeAutonomyCohort
    const wfRes = await createManagedWorkflow(repo.repoId, repo.pkgPath, '父工作流拆分测试', {
      scopePaths: ['src'],
      worktreeRoot: repo.worktreeRoot,
      externalIssue: 'org/repo#389',
    })
    if (!wfRes.ok) throw new Error(wfRes.error.detail)
    const parentWfId = wfRes.value

    await asRole('keel_control', async (c) => {
      const dummyTaskId = randomUUID()
      const origCohort = {
        stamped_at: '2026-10-01T00:00:00.000Z',
        cohort_source: 'intake_stamp',
        task_kind: 'managed_workflow',
        completion_target: 'branch_ready',
        autonomy_preset: 'high_autonomy',
        auto_delivery_eligible: true,
        active_policy_uuid: repo.policyUuid,
        active_policy_id: 'high-autonomy-default',
        active_policy_version: 1,
        ineligibility_reasons: [],
        runtime_version: '0.8.5',
        runtime_digest: 'sha256:parent85',
        delivery_slo_ms: DAY_MS,
        maturity_deadline_at: '2026-10-02T00:00:00.000Z',
      }
      const wfMeta = (
        await c.query<{ package_digest: string; repo_config_digest: string }>(
          'SELECT package_digest, repo_config_digest FROM managed_workflow WHERE id=$1',
          [parentWfId],
        )
      ).rows[0]
      if (wfMeta === undefined) throw new Error('missing parent workflow row')
      const seededParentWfId = randomUUID()
      const plan = fixtureRoutePlan('XS', 1)
      await c.query(
        `INSERT INTO managed_workflow(
           id,repo_id,package_digest,repo_config_digest,baseline_commit,baseline_source,
           worktree_root,request,scope_paths,external_issue,completion_target,status
         ) VALUES($1,$2,$3,$4,$5,'local',$6,'父工作流','["src"]'::jsonb,'org/repo#389','branch_ready','PAUSED')`,
        [
          seededParentWfId,
          repo.repoId,
          wfMeta.package_digest,
          wfMeta.repo_config_digest,
          repo.head,
          repo.worktreeRoot,
        ],
      )
      await c.query(
        `INSERT INTO managed_workflow_graph(workflow_id,version,plan_digest,plan,status)
         VALUES($1,1,$2,$3::jsonb,'COMMITTED')`,
        [seededParentWfId, sha256CanonicalJson(plan), JSON.stringify(plan)],
      )
      await c.query(`UPDATE managed_workflow SET current_graph_version=1 WHERE id=$1`, [
        seededParentWfId,
      ])
      await c.query(
        `INSERT INTO managed_workflow_event(workflow_id,type,payload)
         VALUES($1,'ManagedWorkflowBound',$2::jsonb)`,
        [seededParentWfId, JSON.stringify({ intakeAutonomyCohort: origCohort })],
      )
      await c.query(
        `INSERT INTO managed_ticket_task(
           id,repo_id,package_digest,ticket_id,ticket_title,baseline_commit,
           worktree_path,current_stage,status,completion_target,handoff
         ) VALUES($1,$2,$3,'T-PARENT','父票',$4,'/worktree/p','execute','PAUSED','branch_ready',$5::jsonb)`,
        [
          dummyTaskId,
          repo.repoId,
          repo.pkgDigest,
          repo.head,
          JSON.stringify({ intake_autonomy_cohort: origCohort }),
        ],
      )
      await c.query(
        `INSERT INTO managed_workflow_node(
           id,workflow_id,graph_version,node_key,ticket_id,ticket_title,ticket_size,depends_on,scope_paths,acceptance,status,ticket_task_id
         ) VALUES($1,$2,1,'n1','T-PARENT','父票','XS','[]'::jsonb,'["src"]'::jsonb,'["ok"]'::jsonb,'FAILED',$3)`,
        [randomUUID(), seededParentWfId, dummyTaskId],
      )
      const taskRow = (
        await c.query('SELECT * FROM managed_ticket_task WHERE id=$1', [dummyTaskId])
      ).rows[0] as Parameters<typeof spawnControlledReplanWorkflowInTx>[1]['task']
      const spawned = await spawnControlledReplanWorkflowInTx(c, {
        task: taskRow,
        faultClass: 'scope_or_plan_adjustment',
        faultFingerprint: 'fp-fault-1',
        spec: {
          reason: 'split child for regression test',
          sub_tickets: [
            {
              key: 'c1',
              title: '子票 1',
              size: 'XS',
              depends_on: [],
              scope_paths: ['src'],
              acceptance: ['ok'],
            },
          ],
        },
        ledger: {
          tokens: 10,
          cost_usd: 0.01,
          supervisory_rescue_count: 1,
          inherited_cost_usd: 0,
          inherited_tokens: 0,
          inherited_rescues: 0,
          total_rescues: 1,
          total_cost_usd: 0.01,
          total_tokens: 10,
        } as unknown as Parameters<typeof spawnControlledReplanWorkflowInTx>[1]['ledger'],
        strategyFingerprint: 'fp-1',
        now: '2026-11-10T00:00:00.000Z',
      })
      if (!spawned.ok) throw new Error(spawned.error.detail)
      const childBound = (
        await c.query<{
          payload: { intakeAutonomyCohort?: { runtime_version?: string; stamped_at?: string } }
        }>(
          `SELECT payload FROM managed_workflow_event WHERE workflow_id=$1 AND type='ManagedWorkflowBound'`,
          [spawned.value.childWorkflowId],
        )
      ).rows[0]
      expect(childBound?.payload.intakeAutonomyCohort?.runtime_version).toBe('0.8.5')
      expect(childBound?.payload.intakeAutonomyCohort?.stamped_at).toBe('2026-10-01T00:00:00.000Z')
    })

    // CLI `--runtime-version` & `--runtime-digest` 与 HTTP API `/api/autonomy` 输出完全一致
    const sinceIso = new Date(baseMs - 35 * DAY_MS).toISOString()
    const untilIso = new Date(baseMs).toISOString()
    const cliLogs: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((m: unknown) => cliLogs.push(String(m)))
    await managedMain([
      'autonomy-report',
      '--repo',
      repo.repoId,
      '--since',
      sinceIso,
      '--until',
      untilIso,
      '--runtime-version',
      '0.9.0',
      '--runtime-digest',
      'sha256:cli-check',
      '--json',
    ])
    spy.mockRestore()
    const cliJson = JSON.parse(cliLogs[0] ?? '{}') as AutonomyEvaluationReport

    const token = 'single-ver-console-tok'
    const handler = createConsoleHandler({
      query: (sql, params) =>
        asRole('keel_control', async (client) => (await client.query(sql, [...params])).rows),
      auth: { password: 'pass-389' },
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
        body: JSON.stringify({ password: 'pass-389' }),
      })
      const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? ''
      const apiRes = await serverFetch(
        `${baseUrl}/api/autonomy?repo=${repo.repoId}&since=${encodeURIComponent(sinceIso)}&until=${encodeURIComponent(untilIso)}&runtimeVersion=0.9.0&runtimeDigest=${encodeURIComponent('sha256:cli-check')}`,
        { headers: { cookie, 'x-keel-console': token } },
      )
      const apiJson = (await apiRes.json()) as AutonomyEvaluationReport
      expect(apiJson.verdict).toBe(cliJson.verdict)
      expect(apiJson.single_version_certification).toEqual(cliJson.single_version_certification)
      expect(apiJson.cohorts.all_tasks).toEqual(cliJson.cohorts.all_tasks)
    } finally {
      await close()
    }
  })

  it('原单口径计算 Wilson 95% 置信区间并在小样本 N/N 或护栏异常时诚实标明未认证 (#516)', () => {
    const baseMs = Date.parse('2026-11-11T00:00:00.000Z')
    const makeItem = (
      index: number,
      overrides?: Partial<{
        provenance: OriginalIssueLedgerItem['provenance']
        unattended: boolean
        onTime: boolean
        avoidableAsks: number
        evidenceStatus: OriginalIssueLedgerItem['evidence_status']
        daysBack: number
      }>,
    ): OriginalIssueLedgerItem => {
      const daysBack = overrides?.daysBack ?? 31 - Math.floor((index / 300) * 31)
      const intakeAt = new Date(baseMs - daysBack * DAY_MS).toISOString()
      const completedAt = new Date(Date.parse(intakeAt) + HOUR_MS).toISOString()
      const unattended = overrides?.unattended ?? true
      const onTime = overrides?.onTime ?? unattended
      return {
        canonical_key: `github.com/org/prod#${index}`,
        github_host: 'github.com',
        repo_identity: 'org/prod',
        issue_ref: `#${index}`,
        repo_id: 'repo-prod',
        root_workflow_id: `wf-${index}`,
        child_workflow_ids: [],
        child_task_ids: [`task-${index}`],
        intake_source: 'ingested',
        provenance: overrides?.provenance ?? 'production',
        authorized_at_intake: true,
        ineligibility_reasons: [],
        original_completion_target: 'merged',
        first_intake_at: intakeAt,
        due_deadline_at: new Date(Date.parse(intakeAt) + DAY_MS).toISOString(),
        completed_at: completedAt,
        runtime_version: '0.11.6',
        runtime_digest: 'sha256:cand516',
        mixed_version: false,
        matured: true,
        reconstructible: true,
        obligations: {
          total_active: 1,
          satisfied: 1,
          uncovered_ids: [],
          stale_ids: [],
          root_verification_status: 'PASSED',
        },
        outcome: onTime
          ? unattended
            ? 'on_time_unattended'
            : 'on_time_human_decided'
          : 'overdue_incomplete',
        on_time_delivered: onTime,
        unattended_on_time_delivered: onTime && unattended,
        late_delivered: false,
        late_unattended_delivered: false,
        interventions: {
          total: unattended ? 0 : 1,
          human_actions: unattended ? 0 : 1,
          necessary_owner_decisions: unattended ? 0 : 1,
          avoidable_technical_asks: overrides?.avoidableAsks ?? 0,
          repeated_decision_asks: 0,
          workflow_manual_ops: 0,
          wait_ms: [],
        },
        cost: {
          known_cost_usd: 0.1,
          total_cost_usd: 0.1,
          known_tokens: 100,
          unknown_usage: false,
        },
        latency_ms: HOUR_MS,
        evidence_status: overrides?.evidenceStatus ?? 'VERIFIED',
        reopen_or_rollback_count: 0,
        unauthorized_or_bypass_count: 0,
        diagnostics: {
          owner: 'completed',
          last_progress_at: completedAt,
          next_trigger: '已完成并验证交付',
          missing_evidence: [],
        },
      }
    }

    // 1) 小样本 7/7 或合成验收样本：绝不写成长期 100% 保证，必须标 UNCERTIFIED_INSUFFICIENT_OBSERVATION
    const synthSmall = Array.from({ length: 7 }, (_, i) =>
      makeItem(i + 1, { provenance: 'synthetic', daysBack: 1 }),
    )
    const smallReport = summarizeOriginalIssueDelivery(
      synthSmall,
      undefined,
      '0.11.6',
      'sha256:cand516',
      { window_duration_days: 1, observed_activity_span_days: 0.1 },
    )
    expect(
      smallReport.authorized_original_issues.unattended_on_time_delivery_rate.wilson_95_ci.low,
    ).toBeCloseTo(0.645661, 4)
    expect(smallReport.production_scale_certification.certified).toBe(false)
    expect(smallReport.production_scale_certification.status).toBe(
      'UNCERTIFIED_INSUFFICIENT_OBSERVATION',
    )
    expect(smallReport.production_scale_certification.window_statement).toContain(
      '未认证：该窗口 0/0',
    )
    expect(
      smallReport.production_scale_certification.uncertified_gaps.length,
    ).toBeGreaterThanOrEqual(3)
    expect(formatOriginalIssueDeliveryLines(smallReport).join('\n')).toContain(
      '原单生产规模认证：status=UNCERTIFIED_INSUFFICIENT_OBSERVATION certified=false',
    )

    // 2) >=30 天且 >=300 单真实生产授权原单 300/300：达窗口门槛，但明确区分点估计与 Wilson 95% 下界 (~98.74%)
    const prod300 = Array.from({ length: 300 }, (_, i) =>
      makeItem(i + 1, { daysBack: 32 - Math.floor((i / 300) * 31) }),
    )
    const report300 = summarizeOriginalIssueDelivery(
      prod300,
      undefined,
      '0.11.6',
      'sha256:cand516',
      { window_duration_days: 35, observed_activity_span_days: 31 },
    )
    expect(report300.production_scale_certification.certified).toBe(true)
    expect(report300.production_scale_certification.status).toBe('CERTIFIED_WINDOW_THRESHOLD')
    expect(report300.production_scale_certification.wilson_95_ci_lower_bound_met).toBe(false)
    expect(report300.production_scale_certification.unattended_wilson_95_ci.low).toBeCloseTo(
      0.987389,
      4,
    )
    expect(report300.production_scale_certification.window_statement).toContain('该窗口 300/300')
    expect(report300.production_scale_certification.window_statement).toContain(
      '不承诺未知任务永远成功',
    )

    // 3) 护栏失败（可避免技术误问 / UNKNOWN 证据）：即使仅小样本也立即判 FAILED_GUARDRAIL
    const violated = summarizeOriginalIssueDelivery(
      [makeItem(1, { avoidableAsks: 1, evidenceStatus: 'UNKNOWN', daysBack: 1 })],
      undefined,
      '0.11.6',
      'sha256:cand516',
      { window_duration_days: 35, observed_activity_span_days: 31 },
    )
    expect(violated.production_scale_certification.certified).toBe(false)
    expect(violated.production_scale_certification.status).toBe('FAILED_GUARDRAIL')
    expect(violated.production_scale_certification.uncertified_gaps).toEqual(
      expect.arrayContaining([
        expect.stringContaining('UNKNOWN'),
        expect.stringContaining('可避免技术误问'),
      ]),
    )
  })

  it('#549 严格绑定单一非空制品摘要与真实原单活动毫秒跨度：4 组负例阻断认证并核对 3 种筛选入口', async () => {
    const DAY_MS = 86_400_000
    const HOUR_MS = 3_600_000
    const baseEndMs = Date.parse('2026-10-31T00:00:00.000Z')
    const makeProdItem = (
      idx: number,
      opts: {
        readonly version?: string
        readonly digest?: string | null
        readonly daysBack?: number
        readonly provenance?: 'production' | 'synthetic' | 'replay'
        readonly authorized?: boolean
        readonly sameDayOneHour?: boolean
      } = {},
    ) => {
      const startMs = opts.sameDayOneHour
        ? baseEndMs - 5 * DAY_MS
        : baseEndMs - (opts.daysBack ?? 31) * DAY_MS
      const doneMs = startMs + HOUR_MS
      const firstAt = new Date(startMs).toISOString()
      const doneAt = new Date(doneMs).toISOString()
      const ver = opts.version ?? '0.9.0'
      const dig = opts.digest === undefined ? 'sha256:digest-a' : opts.digest
      return {
        canonical_key: `github.com/acme/sv549#${idx}`,
        github_host: 'github.com',
        repo_identity: 'acme/sv549',
        issue_ref: `#${idx}`,
        repo_id: 'repo-sv549',
        root_workflow_id: `wf-${idx}`,
        child_workflow_ids: [],
        child_task_ids: [`t-${idx}`],
        intake_source: 'ingested' as const,
        provenance: opts.provenance ?? ('production' as const),
        authorized_at_intake: opts.authorized ?? true,
        ineligibility_reasons: [],
        original_completion_target: 'merged' as const,
        first_intake_at: firstAt,
        due_deadline_at: new Date(startMs + DAY_MS).toISOString(),
        completed_at: doneAt,
        runtime_version: ver,
        runtime_digest: dig,
        mixed_version: false,
        matured: true,
        reconstructible: true,
        obligations: {
          total_active: 1,
          satisfied: 1,
          uncovered_ids: [],
          stale_ids: [],
          root_verification_status: 'PASSED' as const,
        },
        outcome: 'on_time_unattended' as const,
        on_time_delivered: true,
        unattended_on_time_delivered: true,
        late_delivered: false,
        late_unattended_delivered: false,
        interventions: {
          total: 0,
          human_actions: 0,
          necessary_owner_decisions: 0,
          avoidable_technical_asks: 0,
          repeated_decision_asks: 0,
          workflow_manual_ops: 0,
          wait_ms: [],
        },
        cost: {
          known_cost_usd: 0.01,
          total_cost_usd: 0.01,
          known_tokens: 100,
          unknown_usage: false,
        },
        latency_ms: HOUR_MS,
        evidence_status: 'VERIFIED' as const,
        reopen_or_rollback_count: 0,
        unauthorized_or_bypass_count: 0,
        diagnostics: {
          owner: 'completed',
          last_progress_at: doneAt,
          next_trigger: '已完成并验证交付',
          missing_evidence: [],
        },
      }
    }

    // 变体 1：仅传 versionFilter=0.9.0，同版本下 150 条摘要 A + 150 条摘要 B -> 禁止认证
    const splitDigests = [
      ...Array.from({ length: 150 }, (_, i) =>
        makeProdItem(i + 1, { digest: 'sha256:digest-a', daysBack: 32 - (i % 10) }),
      ),
      ...Array.from({ length: 150 }, (_, i) =>
        makeProdItem(151 + i, { digest: 'sha256:digest-b', daysBack: 15 - (i % 10) }),
      ),
    ]
    const var1 = summarizeOriginalIssueDelivery(splitDigests, undefined, '0.9.0', undefined, {
      window_duration_days: 35,
      observed_activity_span_days: 31,
    })
    expect(var1.production_scale_certification.certified).toBe(false)
    expect(var1.production_scale_certification.status).toBe('UNCERTIFIED_INSUFFICIENT_OBSERVATION')
    expect(var1.production_scale_certification.distinct_production_artifacts).toHaveLength(2)
    expect(
      var1.production_scale_certification.uncertified_gaps.some((g) => g.includes('制品摘要')),
    ).toBe(true)
    // 单独锁定摘要 A 或 B 时各剩 150/300 -> 同样不认证
    const onlyA = summarizeOriginalIssueDelivery(
      splitDigests,
      undefined,
      '0.9.0',
      'sha256:digest-a',
      { window_duration_days: 35 },
    )
    const onlyB = summarizeOriginalIssueDelivery(
      splitDigests,
      undefined,
      '0.9.0',
      'sha256:digest-b',
      { window_duration_days: 35 },
    )
    expect(onlyA.production_scale_certification.observed_due_original_issues).toBe(150)
    expect(onlyA.production_scale_certification.certified).toBe(false)
    expect(onlyB.production_scale_certification.observed_due_original_issues).toBe(150)
    expect(onlyB.production_scale_certification.certified).toBe(false)

    // 变体 2：300 条 runtime_digest 为 null -> 禁止认证
    const nullDigests = Array.from({ length: 300 }, (_, i) =>
      makeProdItem(i + 1, { digest: null, daysBack: 32 - Math.floor((i / 300) * 31) }),
    )
    const var2 = summarizeOriginalIssueDelivery(nullDigests, undefined, '0.9.0', undefined, {
      window_duration_days: 35,
      observed_activity_span_days: 31,
    })
    expect(var2.production_scale_certification.certified).toBe(false)
    expect(
      var2.production_scale_certification.uncertified_gaps.some((g) =>
        g.includes('runtime_digest 为空'),
      ),
    ).toBe(true)

    // 变体 3：同日 1 小时完成 + 传入外层 31 天跨度 -> 严格按原单真实活动 (~0.04天) 拒签
    const oneHourItems = Array.from({ length: 300 }, (_, i) =>
      makeProdItem(i + 1, { digest: 'sha256:digest-a', sameDayOneHour: true }),
    )
    const var3 = summarizeOriginalIssueDelivery(oneHourItems, undefined, '0.9.0', undefined, {
      window_duration_days: 35,
      observed_activity_span_days: 31,
    })
    expect(var3.production_scale_certification.certified).toBe(false)
    expect(var3.production_scale_certification.observed_activity_span_ms).toBe(HOUR_MS)
    expect(var3.production_scale_certification.observed_activity_span_days).toBeLessThan(1)

    // 变体 4：29.999 天 / 30 天前 1 毫秒边界 -> 禁止舍入进位成 30 天
    const full30Plus = Array.from({ length: 300 }, (_, i) =>
      makeProdItem(i + 1, { digest: 'sha256:digest-a', daysBack: 32 - Math.floor((i / 300) * 31) }),
    )
    const var4Days = summarizeOriginalIssueDelivery(full30Plus, undefined, '0.9.0', undefined, {
      window_duration_days: 35,
      observed_activity_span_days: 29.999,
    })
    expect(var4Days.production_scale_certification.certified).toBe(false)
    expect(var4Days.production_scale_certification.observed_activity_span_days).toBeLessThan(30)

    const borderWinMinus1Ms = summarizeOriginalIssueDelivery(
      full30Plus,
      undefined,
      '0.9.0',
      'sha256:digest-a',
      {
        window_duration_ms: 30 * DAY_MS - 1,
        window_duration_days: 30,
      },
    )
    expect(borderWinMinus1Ms.production_scale_certification.certified).toBe(false)
    expect(borderWinMinus1Ms.production_scale_certification.observed_window_days).toBeLessThan(30)

    // 299/300 不足样本 vs 恰好 30 天且 300/300 单一制品正例
    const exact30Items = Array.from({ length: 300 }, (_, i) => ({
      ...makeProdItem(i + 1, { digest: 'sha256:digest-a' }),
      first_intake_at: new Date(
        baseEndMs - 30 * DAY_MS + Math.floor((i / 299) * (30 * DAY_MS - HOUR_MS)),
      ).toISOString(),
      completed_at: new Date(
        baseEndMs - 30 * DAY_MS + Math.floor((i / 299) * (30 * DAY_MS - HOUR_MS)) + HOUR_MS,
      ).toISOString(),
    }))
    const sample299 = summarizeOriginalIssueDelivery(
      exact30Items.slice(0, 299),
      undefined,
      '0.9.0',
      'sha256:digest-a',
      { window_duration_ms: 30 * DAY_MS },
    )
    expect(sample299.production_scale_certification.certified).toBe(false)

    const exact30Pass = summarizeOriginalIssueDelivery(
      exact30Items,
      undefined,
      '0.9.0',
      'sha256:digest-a',
      { window_duration_ms: 30 * DAY_MS },
    )
    expect(exact30Pass.production_scale_certification.certified).toBe(true)
    expect(exact30Pass.production_scale_certification.status).toBe('CERTIFIED_WINDOW_THRESHOLD')
    expect(exact30Pass.production_scale_certification.target_artifact).toBe('0.9.0@sha256:digest-a')

    // 中段插入另一制品/未授权/合成/回放与窗口外活动，对比无筛选、只选版本、指定真实摘要三种入口
    const midRunB = Array.from({ length: 10 }, (_, i) =>
      makeProdItem(500 + i, { version: '0.9.0', digest: 'sha256:digest-b', daysBack: 15 - i }),
    )
    const syntheticItem = makeProdItem(601, {
      digest: 'sha256:digest-a',
      provenance: 'synthetic',
      daysBack: 40,
    })
    const unauthItem = makeProdItem(602, {
      digest: 'sha256:digest-a',
      authorized: false,
      daysBack: 40,
    })
    const mixedRun = [...exact30Items, ...midRunB, syntheticItem, unauthItem]
    const modeUnfiltered = summarizeOriginalIssueDelivery(
      mixedRun,
      undefined,
      undefined,
      undefined,
      {
        window_start: new Date(baseEndMs - 30 * DAY_MS).toISOString(),
        window_end: new Date(baseEndMs).toISOString(),
        window_duration_ms: 30 * DAY_MS,
      },
    )
    const modeVersionOnly = summarizeOriginalIssueDelivery(
      mixedRun,
      undefined,
      '0.9.0',
      undefined,
      {
        window_start: new Date(baseEndMs - 30 * DAY_MS).toISOString(),
        window_end: new Date(baseEndMs).toISOString(),
        window_duration_ms: 30 * DAY_MS,
      },
    )
    const modeExactArtifact = summarizeOriginalIssueDelivery(
      mixedRun,
      undefined,
      '0.9.0',
      'sha256:digest-a',
      {
        window_start: new Date(baseEndMs - 30 * DAY_MS).toISOString(),
        window_end: new Date(baseEndMs).toISOString(),
        window_duration_ms: 30 * DAY_MS,
      },
    )
    expect(modeUnfiltered.production_scale_certification.certified).toBe(false)
    expect(modeVersionOnly.production_scale_certification.certified).toBe(false)
    expect(modeExactArtifact.production_scale_certification.certified).toBe(true)
    expect(modeExactArtifact.production_scale_certification.first_activity_issue).toBe(
      'github.com/acme/sv549#1',
    )
    expect(modeExactArtifact.production_scale_certification.last_activity_issue).toBe(
      'github.com/acme/sv549#300',
    )
    expect(
      modeExactArtifact.cohort_filter_audit.find(
        (a) => a.canonical_key === 'github.com/acme/sv549#500',
      )?.exclusion_reasons,
    ).toContain('runtime_digest_mismatch:sha256:digest-b!=sha256:digest-a')
    expect(
      modeExactArtifact.cohort_filter_audit.find(
        (a) => a.canonical_key === 'github.com/acme/sv549#601',
      )?.exclusion_reasons,
    ).toContain('non_production_provenance:synthetic')
    expect(
      modeExactArtifact.cohort_filter_audit.find(
        (a) => a.canonical_key === 'github.com/acme/sv549#602',
      )?.exclusion_reasons,
    ).toContain('not_authorized_at_intake')
  })

  it('#549 真实评测入口与 CLI 复算：外层任务 31 天跨度不得拉高原单真实跨度，且无筛选/只选版本/指定摘要严格对齐', async () => {
    const repoId = randomUUID()
    const pkgDigest = sha256Text('pkg-549-cli')
    const cfgDigest = sha256Text('cfg-549-cli')
    const headSha = 'd'.repeat(40)
    const remoteUrl = 'https://github.com/acme/cli-549.git'
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo (id, provider, remote_url, default_branch, ingress_engine, issue_label, autonomy_preset)
         VALUES ($1, 'github', $2, 'main', 'managed', 'keel', 'high_autonomy')`,
        [repoId, remoteUrl],
      )
      await c.query(
        `INSERT INTO managed_package (digest, body) VALUES ($1, '{}'::jsonb) ON CONFLICT DO NOTHING`,
        [pkgDigest],
      )
    })
    const pub = await publishHighAutonomyPolicy({
      projectId: repoId,
      owner: 'owner-549',
      now: '2026-09-01T00:00:00.000Z',
    })
    if (!pub.ok) throw new Error(pub.error.detail)

    const seedIssueWf = async (
      issueNum: number,
      createdIso: string,
      doneIso: string,
      digest: string | null,
    ) => {
      const wfId = randomUUID()
      const nodeId = randomUUID()
      const taskId = randomUUID()
      const createdMs = Date.parse(createdIso)
      const cohort = {
        stamped_at: createdIso,
        cohort_source: 'intake_stamp',
        task_kind: 'managed_workflow',
        completion_target: 'branch_ready',
        autonomy_preset: 'high_autonomy',
        auto_delivery_eligible: true,
        active_policy_uuid: pub.value.id,
        active_policy_id: 'high-autonomy-default',
        active_policy_version: 1,
        ineligibility_reasons: [],
        runtime_version: '0.9.0',
        ...(digest === null ? {} : { runtime_digest: digest }),
        delivery_slo_ms: DAY_MS,
        maturity_deadline_at: new Date(createdMs + DAY_MS).toISOString(),
        observation_protocol_version: 'keel-autonomy-eval-v2',
        data_provenance: 'production',
      }
      const evDigest = sha256Text(`ev-549-${taskId}`)
      await asRole('keel_control', async (c) => {
        await c.query(
          `INSERT INTO managed_workflow (
             id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
             request, scope_paths, external_issue, completion_target, status,
             current_graph_version, created_at, updated_at
           ) VALUES ($1,$2,$3,$4,$5,'/srv/keel/wt',$6,'["src"]'::jsonb,$7,'branch_ready','DONE',1,$8,$9)`,
          [
            wfId,
            repoId,
            pkgDigest,
            cfgDigest,
            headSha,
            `交付 #${issueNum}`,
            `acme/cli-549#${issueNum}`,
            createdIso,
            doneIso,
          ],
        )
        await c.query(
          `INSERT INTO managed_workflow_event (workflow_id, type, payload, occurred_at)
           VALUES
             ($1, 'ManagedWorkflowBound', $2::jsonb, $3),
             ($1, 'ManagedWorkflowGraphCommitted', '{"version":1}'::jsonb, $3)`,
          [wfId, JSON.stringify({ intakeAutonomyCohort: cohort }), createdIso],
        )
        await c.query(
          `INSERT INTO managed_workflow_graph (workflow_id, version, plan_digest, plan, status, created_at)
           VALUES ($1, 1, $2, '{}'::jsonb, 'COMMITTED', $3)`,
          [wfId, sha256Text(`plan-${wfId}`), createdIso],
        )
        await c.query(
          `INSERT INTO managed_ticket_task (
             id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
             worktree_path, current_stage, status, completion_target, handoff, created_at, updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,'land','DONE','branch_ready',$8::jsonb,$9,$10)`,
          [
            taskId,
            repoId,
            pkgDigest,
            `T-${issueNum}`,
            `子任务 #${issueNum}`,
            headSha,
            `/srv/keel/wt/${taskId}`,
            JSON.stringify({
              intake_autonomy_cohort: { ...cohort, task_kind: 'managed_ticket' },
              provenance: 'production',
            }),
            createdIso,
            doneIso,
          ],
        )
        await c.query(
          `INSERT INTO managed_ticket_event (task_id, type, payload, occurred_at)
           VALUES
             ($1, 'ManagedTicketBound', $2::jsonb, $3),
             ($1, 'ManagedTicketCompleted', '{"stage":"land","completionTarget":"branch_ready"}'::jsonb, $4)`,
          [
            taskId,
            JSON.stringify({ intakeAutonomyCohort: { ...cohort, task_kind: 'managed_ticket' } }),
            createdIso,
            doneIso,
          ],
        )
        for (const stName of ['execute', 'verify', 'review', 'land'] as const) {
          const stEv =
            stName === 'verify'
              ? { verify_gate: { commit: headSha, exit_code: 0 } }
              : stName === 'review'
                ? { review_gate: { reviewed_commit: headSha, open_findings: 0 } }
                : null
          await c.query(
            `INSERT INTO managed_ticket_stage (
               id, task_id, stage, attempt, status, package_digest, baseline_commit, input_commit,
               output_commit, input_digest, usage, evidence, started_at, ended_at
             ) VALUES ($1,$2,$3,1,'SUCCEEDED',$4,$5,$5,$5,$6,'{"tokens_in":10,"tokens_out":10,"cost_usd":0.01,"cost_basis":"billed"}'::jsonb,$7::jsonb,$8,$9)`,
            [
              randomUUID(),
              taskId,
              stName,
              pkgDigest,
              headSha,
              sha256Text(`${taskId}-${stName}`),
              stEv === null ? null : JSON.stringify(stEv),
              createdIso,
              doneIso,
            ],
          )
        }
        await c.query(
          `INSERT INTO managed_workflow_node (
             id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
             depends_on, scope_paths, acceptance, status, ticket_task_id, output_commit, created_at, updated_at
           ) VALUES ($1,$2,1,'n1',$3,$4,'XS','[]'::jsonb,'["src"]'::jsonb,'["ok"]'::jsonb,'ARCHIVED',$5,$6,$7,$8)`,
          [
            nodeId,
            wfId,
            `T-${issueNum}`,
            `子任务 #${issueNum}`,
            taskId,
            headSha,
            createdIso,
            doneIso,
          ],
        )
        await c.query(
          `INSERT INTO managed_workflow_evidence (
             id, workflow_id, graph_version, node_id, stage, input_commit,
             diff_digest, stage_digest, target_digest, result_digest, evidence_digest,
             result, evidence, status, created_at
           ) VALUES ($1,$2,1,$3,'verify',$4,$5,$6,$7,$8,$9,'{}'::jsonb,'{}'::jsonb,'VALID',$10)`,
          [
            randomUUID(),
            wfId,
            nodeId,
            headSha,
            sha256Text(`d-${taskId}`),
            sha256Text(`s-${taskId}`),
            sha256Text(`t-${taskId}`),
            sha256Text(`r-${taskId}`),
            evDigest,
            doneIso,
          ],
        )
        await c.query(
          `INSERT INTO managed_workflow_event (workflow_id, type, payload, occurred_at)
           VALUES
             ($1, 'ManagedWorkflowNodeArchived', $2::jsonb, $3),
             ($1, 'ManagedWorkflowStatusChanged', '{"to":"DONE"}'::jsonb, $3),
             ($1, 'ManagedWorkflowObligationLedgerUpdated', $4::jsonb, $3),
             ($1, 'ManagedWorkflowRootVerificationPassed', $5::jsonb, $3)`,
          [
            wfId,
            JSON.stringify({ nodeId, nodeKey: 'n1' }),
            doneIso,
            JSON.stringify({
              ledger_revision: 1,
              source_revision: 1,
              source_kind: 'intake',
              completion_target: 'branch_ready',
              obligations: [
                {
                  obligation_id: 'obl-1',
                  text: '需求条款 1',
                  text_digest: sha256Text('obl-1'),
                  origin: 'requirements_checklist',
                  status: 'ACTIVE',
                  source_kind: 'intake',
                  source_revision: 1,
                  source_ref: {
                    source_revision: 1,
                    source_kind: 'intake',
                    source_digest: sha256Text('src'),
                    section_heading: null,
                    line_start: 1,
                    line_end: 1,
                    char_start: 0,
                    char_end: 5,
                  },
                  min_valid_ledger_revision: 1,
                  assigned_node_keys: ['n1'],
                  assigned_node_ids: [nodeId],
                  satisfied_by: {
                    node_id: nodeId,
                    node_key: 'n1',
                    stage: 'verify',
                    commit_sha: headSha,
                    evidence_digest: evDigest,
                    ledger_revision: 1,
                    verified_at: doneIso,
                  },
                },
              ],
              non_goals: [],
              reason: 'seeded',
              updated_at: doneIso,
            }),
            JSON.stringify({
              status: 'PASSED',
              graph_version: 1,
              ledger_revision: 1,
              completion_target: 'branch_ready',
              integrated_commit: headSha,
              reused_single_node: true,
              items: [
                {
                  obligation_id: 'obl-1',
                  text: '需求条款 1',
                  node_key: 'n1',
                  commit_sha: headSha,
                  evidence_digest: evDigest,
                  ledger_revision: 1,
                },
              ],
              verified_at: doneIso,
            }),
          ],
        )
      })
    }

    // 同一天 1 小时完成的两张同版本不同摘要原单（外加一张更早 31 天前的独立任务试图拉长任务级跨度）
    await seedIssueWf(1, '2026-10-15T00:00:00.000Z', '2026-10-15T01:00:00.000Z', 'sha256:cand-a')
    await seedIssueWf(2, '2026-10-10T00:00:00.000Z', '2026-10-10T01:00:00.000Z', 'sha256:cand-b')
    // 插入一条 31 天前的独立子任务（不属原单），外层任务级跨度 > 30 天，原单跨度严禁被它拉长
    const standaloneTaskId = randomUUID()
    await asRole('keel_control', async (c) => {
      await c.query(
        `INSERT INTO managed_ticket_task (
           id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
           worktree_path, current_stage, status, completion_target, handoff, created_at, updated_at
         ) VALUES ($1,$2,$3,'T-LONG','31 天前任务',$4,$5,'land','DONE','branch_ready',$6::jsonb,'2026-09-10T00:00:00.000Z','2026-09-10T01:00:00.000Z')`,
        [
          standaloneTaskId,
          repoId,
          pkgDigest,
          headSha,
          `/srv/keel/wt/${standaloneTaskId}`,
          JSON.stringify({
            intake_autonomy_cohort: {
              stamped_at: '2026-09-10T00:00:00.000Z',
              cohort_source: 'intake_stamp',
              task_kind: 'managed_ticket',
              completion_target: 'branch_ready',
              autonomy_preset: 'high_autonomy',
              auto_delivery_eligible: true,
              active_policy_uuid: pub.value.id,
              runtime_version: '0.9.0',
              runtime_digest: 'sha256:cand-a',
              delivery_slo_ms: DAY_MS,
              maturity_deadline_at: '2026-09-11T00:00:00.000Z',
              observation_protocol_version: 'keel-autonomy-eval-v2',
              data_provenance: 'production',
            },
            provenance: 'production',
          }),
        ],
      )
    })

    const runCli = async (extraArgs: readonly string[]) => {
      const logs: string[] = []
      const spy = vi.spyOn(console, 'log').mockImplementation((msg: unknown) => {
        logs.push(String(msg))
      })
      try {
        await managedMain([
          'autonomy-report',
          '--repo',
          repoId,
          '--since',
          '2026-09-09T00:00:00.000Z',
          '--until',
          '2026-10-18T00:00:00.000Z',
          ...extraArgs,
          '--json',
        ])
      } finally {
        spy.mockRestore()
      }
      return JSON.parse(logs[0] ?? '{}') as AutonomyEvaluationReport
    }

    const repUnfiltered = await evaluateAutonomyProductionReadiness({
      repoId,
      since: '2026-09-09T00:00:00.000Z',
      until: '2026-10-18T00:00:00.000Z',
      now: () => '2026-10-18T00:00:00.000Z',
    })
    const repVersionOnly = await runCli(['--runtime-version', '0.9.0'])
    const repExactDigest = await runCli([
      '--runtime-version',
      '0.9.0',
      '--runtime-digest',
      'sha256:cand-a',
    ])

    // 外层任务实际跨度超过 35 天，但原单按自身单一制品仅 1 小时 (3_600_000 ms)
    expect(repUnfiltered.provenance_and_coverage.actual_observed_span_days).toBeGreaterThan(30)
    expect(
      repUnfiltered.original_issue_delivery.production_scale_certification
        .distinct_production_artifacts,
    ).toHaveLength(2)
    expect(
      repUnfiltered.original_issue_delivery.production_scale_certification
        .observed_activity_span_ms,
    ).toBe(HOUR_MS)
    expect(repVersionOnly.original_issue_delivery.production_scale_certification.certified).toBe(
      false,
    )
    expect(
      repVersionOnly.original_issue_delivery.production_scale_certification
        .observed_activity_span_ms,
    ).toBe(HOUR_MS)
    expect(
      repExactDigest.original_issue_delivery.production_scale_certification.target_artifact,
    ).toBe('0.9.0@sha256:cand-a')
    expect(
      repExactDigest.original_issue_delivery.production_scale_certification
        .observed_activity_span_ms,
    ).toBe(HOUR_MS)
    expect(
      repExactDigest.original_issue_delivery.production_scale_certification.first_activity_issue,
    ).toBe('github.com/acme/cli-549#1')
  })

  it('#566 双百单打扰与人工介入上限、全量违规阻断、四态活性判断与历史口径回归', async () => {
    const baseEndMs = Date.parse('2026-10-31T00:00:00.000Z')
    const windowStart = new Date(baseEndMs - 35 * DAY_MS).toISOString()
    const windowEnd = new Date(baseEndMs).toISOString()
    const mkItem = (
      idx: number,
      opts: {
        readonly onTime?: boolean
        readonly authorized?: boolean
        readonly matured?: boolean
        readonly necessaryDecisions?: number
        readonly humanActions?: number
        readonly avoidableAsks?: number
        readonly repeatedAsks?: number
        readonly reachabilityUnknown?: number
        readonly unauthorizedOrBypass?: number
        readonly outcome?: OriginalIssueLedgerItem['outcome']
        readonly nextTrigger?: string | null
        readonly livenessClass?: OriginalIssueLedgerItem['diagnostics']['liveness_classification']
        readonly consumerBacked?: boolean | null
        readonly livenessAnomaly?: string | null
      } = {},
    ): OriginalIssueLedgerItem => {
      const daysBack = 32 - Math.floor((idx / 300) * 31)
      const tIntake = new Date(baseEndMs - daysBack * DAY_MS).toISOString()
      const tDue = new Date(baseEndMs - (daysBack - 1) * DAY_MS).toISOString()
      const onTime = opts.onTime ?? true
      const matured = opts.matured ?? true
      const humanActions = opts.humanActions ?? 0
      const necessaryDecisions = opts.necessaryDecisions ?? 0
      const avoidableAsks = opts.avoidableAsks ?? 0
      const repeatedAsks = opts.repeatedAsks ?? 0
      const effectiveOutreaches = necessaryDecisions + avoidableAsks
      const outcome: OriginalIssueLedgerItem['outcome'] =
        opts.outcome ??
        (!matured
          ? 'in_flight_unmatured'
          : onTime
            ? humanActions > 0
              ? 'on_time_human_decided'
              : 'on_time_unattended'
            : 'overdue_incomplete')
      return {
        canonical_key: `github.com/acme/g566#${idx}`,
        github_host: 'github.com',
        repo_identity: 'acme/g566',
        issue_ref: `#${idx}`,
        repo_id: 'repo-566',
        root_workflow_id: `wf-${idx}`,
        child_workflow_ids: [],
        child_task_ids: [`task-${idx}`],
        intake_source: 'ingested',
        provenance: 'production',
        authorized_at_intake: opts.authorized ?? true,
        ineligibility_reasons: [],
        original_completion_target: 'merged',
        first_intake_at: tIntake,
        due_deadline_at: tDue,
        completed_at: onTime && matured ? tDue : null,
        runtime_version: '0.12.0',
        runtime_digest: 'sha256:g566',
        mixed_version: false,
        matured,
        reconstructible: true,
        obligations: {
          total_active: 1,
          satisfied: onTime ? 1 : 0,
          uncovered_ids: [],
          stale_ids: [],
          root_verification_status: onTime ? 'PASSED' : 'MISSING',
        },
        outcome,
        on_time_delivered: onTime && matured,
        unattended_on_time_delivered:
          onTime &&
          matured &&
          humanActions === 0 &&
          necessaryDecisions === 0 &&
          avoidableAsks === 0,
        late_delivered: false,
        late_unattended_delivered: false,
        interventions: {
          total: necessaryDecisions + avoidableAsks + humanActions,
          human_actions: humanActions,
          necessary_owner_decisions: necessaryDecisions,
          avoidable_technical_asks: avoidableAsks,
          repeated_decision_asks: repeatedAsks,
          workflow_manual_ops: 0,
          wait_ms: [],
          outreach: {
            effective_outreaches: effectiveOutreaches,
            delivered_notifications: effectiveOutreaches,
            undelivered_notifications: 0,
            local_only_prompts: 0,
            reachability_unknown: opts.reachabilityUnknown ?? 0,
            deduplicated_retry_attempts: 0,
          },
        },
        cost: {
          known_cost_usd: 0.05,
          total_cost_usd: 0.05,
          known_tokens: 100,
          unknown_usage: false,
        },
        latency_ms: onTime ? DAY_MS : null,
        evidence_status: (opts.unauthorizedOrBypass ?? 0) > 0 ? 'VIOLATION' : 'VERIFIED',
        reopen_or_rollback_count: 0,
        unauthorized_or_bypass_count: opts.unauthorizedOrBypass ?? 0,
        diagnostics: {
          owner: onTime ? 'completed' : 'check_gateway',
          last_progress_at: tIntake,
          next_trigger:
            opts.nextTrigger === undefined
              ? onTime
                ? '已完成并验证交付'
                : 'WAITING_CI'
              : opts.nextTrigger,
          missing_evidence: [],
          liveness_classification:
            opts.livenessClass ?? (onTime ? 'terminal_delivered' : 'valid_external_wait'),
          consumer_backed:
            opts.consumerBacked === undefined ? (onTime ? null : true) : opts.consumerBacked,
          liveness_anomaly: opts.livenessAnomaly ?? null,
        },
      }
    }

    const summarize = (items: readonly OriginalIssueLedgerItem[]) =>
      summarizeOriginalIssueDelivery(items, undefined, '0.12.0', 'sha256:g566', {
        window_start: windowStart,
        window_end: windowEnd,
        window_duration_days: 35,
        observed_activity_span_days: 31,
      })

    // 1) 固定 300 单：297/300 (99.00%) 且 3 次独立必要触达 (1.00/100 <= 1) -> 通过
    const items297With3Asks = [
      ...Array.from({ length: 297 }, (_, i) => mkItem(i + 1)),
      ...Array.from({ length: 3 }, (_, i) =>
        mkItem(298 + i, {
          onTime: false,
          necessaryDecisions: 1,
          humanActions: 0,
          livenessClass: 'valid_external_wait',
          consumerBacked: true,
        }),
      ),
    ]
    const rep3Asks = summarize(items297With3Asks)
    expect(rep3Asks.production_authorized_original_issues.unattended_on_time_delivered).toBe(297)
    expect(
      rep3Asks.production_authorized_original_issues.interventions.owner_outreaches_per_100,
    ).toBe(1)
    expect(rep3Asks.production_scale_certification.certified).toBe(true)

    // 2) 变体 1：299/300，逾期那单 4 次必要询问、0 次人工答复 (1.33/100 > 1) -> FAILED_GUARDRAIL
    const items299With4Asks = [
      ...Array.from({ length: 299 }, (_, i) => mkItem(i + 1)),
      mkItem(300, {
        onTime: false,
        necessaryDecisions: 4,
        humanActions: 0,
        livenessClass: 'valid_external_wait',
        consumerBacked: true,
      }),
    ]
    const rep4Asks = summarize(items299With4Asks)
    expect(rep4Asks.production_scale_certification.status).toBe('FAILED_GUARDRAIL')
    expect(rep4Asks.production_scale_certification.owner_outreaches_per_100).toBeCloseTo(1.3333, 3)
    expect(
      rep4Asks.production_scale_certification.uncertified_gaps.some((g) => g.includes('真实打扰')),
    ).toBe(true)

    // 重复询问/技术误问/触达未知：第一例即阻断
    const repRepeated = summarize([
      ...Array.from({ length: 299 }, (_, i) => mkItem(i + 1)),
      mkItem(300, { repeatedAsks: 1 }),
    ])
    expect(repRepeated.production_scale_certification.status).toBe('FAILED_GUARDRAIL')
    const repReachUnknown = summarize([
      ...Array.from({ length: 299 }, (_, i) => mkItem(i + 1)),
      mkItem(300, { reachabilityUnknown: 1 }),
    ])
    expect(repReachUnknown.production_scale_certification.status).toBe('FAILED_GUARDRAIL')

    // 3) 296/300 (< 99%) 阻断；D=0 样本不足与比率 null 保留
    const rep296 = summarize([
      ...Array.from({ length: 296 }, (_, i) => mkItem(i + 1)),
      ...Array.from({ length: 4 }, (_, i) =>
        mkItem(297 + i, {
          onTime: false,
          livenessClass: 'valid_external_wait',
          consumerBacked: true,
        }),
      ),
    ])
    expect(rep296.production_scale_certification.status).toBe('FAILED_GUARDRAIL')
    const repD0 = summarize([])
    expect(repD0.all_original_issues.due_issues).toBe(0)
    expect(repD0.all_original_issues.unattended_on_time_delivery_rate.rate).toBeNull()

    // 4) 变体 2：300 授权成功 + 1 条同范围未授权违规 (保留 300/300 原值但总认证阻断并精确列出 blocking_issues)
    const itemsWithUnauthViolation = [
      ...Array.from({ length: 300 }, (_, i) => mkItem(i + 1)),
      mkItem(999, { authorized: false, unauthorizedOrBypass: 1 }),
    ]
    const repUnauthViolation = summarize(itemsWithUnauthViolation)
    expect(repUnauthViolation.production_authorized_original_issues.due_issues).toBe(300)
    expect(
      repUnauthViolation.production_authorized_original_issues.unattended_on_time_delivered,
    ).toBe(300)
    expect(repUnauthViolation.production_scale_certification.status).toBe('FAILED_GUARDRAIL')
    expect(repUnauthViolation.production_scale_certification.certified).toBe(false)
    expect(repUnauthViolation.production_scale_certification.blocking_issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          canonical_key: 'github.com/acme/g566#999',
          authorized_at_intake: false,
        }),
      ]),
    )

    // 未到期项出现违规同样阻断
    const itemsWithUnmaturedViolation = [
      ...Array.from({ length: 300 }, (_, i) => mkItem(i + 1)),
      mkItem(1000, { matured: false, onTime: false, unauthorizedOrBypass: 1 }),
    ]
    const repUnmaturedViolation = summarize(itemsWithUnmaturedViolation)
    expect(repUnmaturedViolation.production_scale_certification.status).toBe('FAILED_GUARDRAIL')
    expect(
      repUnmaturedViolation.production_scale_certification.blocking_issues?.some(
        (b) => b.canonical_key === 'github.com/acme/g566#1000' && b.matured === false,
      ),
    ).toBe(true)

    // 5) 变体 3：299/300 余下 1 单逾期，分别测空 trigger、无消费者、仅心跳、合法外部等待
    const base299 = Array.from({ length: 299 }, (_, i) => mkItem(i + 1))
    const nullTrig = summarize([
      ...base299,
      mkItem(300, {
        onTime: false,
        nextTrigger: null,
        livenessClass: 'missing_liveness_evidence',
      }),
    ])
    expect(nullTrig.production_scale_certification.status).toBe('FAILED_GUARDRAIL')
    expect(nullTrig.production_scale_certification.blocking_issues?.[0]?.canonical_key).toBe(
      'github.com/acme/g566#300',
    )

    const noConsumer = summarize([
      ...base299,
      mkItem(300, {
        onTime: false,
        nextTrigger: 'WAITING_GATEWAY',
        livenessClass: 'stalled_no_consumer',
        consumerBacked: false,
        livenessAnomaly: 'orphaned_gateway_wait',
      }),
    ])
    expect(noConsumer.production_scale_certification.status).toBe('FAILED_GUARDRAIL')

    const heartbeatStall = summarize([
      ...base299,
      mkItem(300, {
        onTime: false,
        nextTrigger: 'RUNNING',
        livenessClass: 'heartbeat_only_stall',
        consumerBacked: false,
        livenessAnomaly: 'heartbeat_only_stall',
      }),
    ])
    expect(heartbeatStall.production_scale_certification.status).toBe('FAILED_GUARDRAIL')

    const validWait = summarize([
      ...base299,
      mkItem(300, {
        onTime: false,
        nextTrigger: 'WAITING_CI',
        livenessClass: 'valid_external_wait',
        consumerBacked: true,
      }),
    ])
    expect(validWait.production_scale_certification.status).toBe('CERTIFIED_WINDOW_THRESHOLD')
    expect(validWait.production_scale_certification.certified).toBe(true)

    // 验证 Markdown / Text 报告输出可追到 blocking_issues（基于真实 evaluateAutonomyWithQuery 报告基线）
    const baseReport = await evaluateAutonomyWithQuery(async () => [], {
      since: windowStart,
      until: windowEnd,
      runtimeVersion: '0.12.0',
      runtimeDigest: 'sha256:g566',
      now: () => windowEnd,
    })
    const rendered = formatAutonomyTrialReportMarkdown({
      ...baseReport,
      original_issue_delivery: repUnauthViolation,
    })
    expect(rendered).toContain('github.com/acme/g566#999')
    expect(rendered).toContain('全量范围阻断原单')
    const renderedText = formatAutonomyReportText({
      ...baseReport,
      original_issue_delivery: repUnauthViolation,
    })
    expect(renderedText).toContain('github.com/acme/g566#999')
    expect(renderedText).toContain('百单[打扰=0')
  })

  it('#566 真实数据库联调：结合 liveness-policy 与 managed_service_observation 区分合法等待与无消费者停滞', async () => {
    const repoDir = await mkdtemp(join(tmpdir(), 'keel-566-live-'))
    try {
      const setup = await setupProductionRepo({
        baseDir: repoDir,
        policyAt: '2026-09-01T00:00:00.000Z',
      })
      const tIntake = '2026-10-01T00:00:00.000Z'
      const tUntil = '2026-10-02T01:00:00.000Z'

      const wfId = randomUUID()
      const nodeId = randomUUID()
      const taskId = randomUUID()
      const intentId = randomUUID()
      const outboxId = randomUUID()
      const cfgDigest = sha256Text(`cfg-566-${wfId}`)
      const cohort = {
        stamped_at: tIntake,
        cohort_source: 'intake_stamp',
        task_kind: 'managed_workflow',
        completion_target: 'merged',
        autonomy_preset: 'high_autonomy',
        auto_delivery_eligible: true,
        active_policy_uuid: setup.policyUuid,
        active_policy_id: 'high-autonomy-default',
        active_policy_version: 1,
        ineligibility_reasons: [],
        runtime_version: '0.12.0',
        runtime_digest: 'sha256:live-566',
        delivery_slo_ms: DAY_MS,
        maturity_deadline_at: '2026-10-02T00:00:00.000Z',
        observation_protocol_version: 'keel-autonomy-eval-v2',
        data_provenance: 'production',
      }
      await asRole('keel_control', async (c) => {
        await c.query(
          `INSERT INTO managed_workflow (
             id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
             request, scope_paths, external_issue, completion_target, status,
             current_graph_version, created_at, updated_at
           ) VALUES ($1,$2,$3,$4,$5,'/srv/keel/wt','等待 outbox','["src"]'::jsonb,'#701','merged','RUNNING',1,$6,$6)`,
          [wfId, setup.repoId, setup.pkgDigest, cfgDigest, setup.head, tIntake],
        )
        await c.query(
          `INSERT INTO managed_workflow_graph (workflow_id, version, plan_digest, plan, status, created_at)
           VALUES ($1, 1, $2, '{}'::jsonb, 'COMMITTED', $3)`,
          [wfId, sha256Text(`plan-${wfId}`), tIntake],
        )
        await c.query(
          `INSERT INTO managed_workflow_event (workflow_id, type, payload, occurred_at)
           VALUES ($1, 'ManagedWorkflowBound', $2::jsonb, $3)`,
          [wfId, JSON.stringify({ intakeAutonomyCohort: cohort }), tIntake],
        )
        await c.query(
          `INSERT INTO managed_ticket_task (
             id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
             worktree_path, status, current_stage, completion_target, handoff, created_at, updated_at
           ) VALUES ($1,$2,$3,'T-701','Wait outbox',$4,$5,'WAITING_GATEWAY','execute','merged',$6::jsonb,$7,$7)`,
          [
            taskId,
            setup.repoId,
            setup.pkgDigest,
            setup.head,
            join(setup.worktreeRoot, taskId),
            JSON.stringify({
              intake_autonomy_cohort: { ...cohort, task_kind: 'managed_ticket' },
              provenance: 'production',
            }),
            tIntake,
          ],
        )
        await c.query(
          `INSERT INTO managed_workflow_node (
             id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
             depends_on, scope_paths, acceptance, status, ticket_task_id, output_commit, created_at, updated_at
           ) VALUES ($1,$2,1,'n-1','T-701','Wait outbox','XS','[]'::jsonb,'["src"]'::jsonb,'["ok"]'::jsonb,'RUNNING',$3,$4,$5,$5)`,
          [nodeId, wfId, taskId, setup.head, tIntake],
        )
        await c.query(
          `INSERT INTO managed_ticket_event (task_id, type, payload, occurred_at)
           VALUES ($1, 'ManagedTicketBound', $2::jsonb, $3)`,
          [
            taskId,
            JSON.stringify({
              intakeAutonomyCohort: { ...cohort, task_kind: 'managed_ticket' },
            }),
            tIntake,
          ],
        )
        await c.query(
          `INSERT INTO managed_action_intent (
             id, task_id, repo_id, project_id, action, remote_url, base_branch, head_branch,
             head_sha, diff_digest, environment, reversibility, affected_resources,
             pr_title, pr_body, idempotency_key, created_at
           ) VALUES ($1,$2,$3,$3,'push_and_pr',$4,'main','ai/wait',$5,$6,'production','partially_reversible','["base:main"]'::jsonb,'PR','PR',$7,$8)`,
          [
            intentId,
            taskId,
            setup.repoId,
            setup.remoteUrl,
            setup.head,
            'd'.repeat(64),
            `idem-${taskId}`,
            '2026-10-02T00:55:00.000Z',
          ],
        )
        await c.query(
          `INSERT INTO managed_action_outbox (id, action_intent_id, status, attempts, next_attempt_at, created_at, updated_at)
           VALUES ($1, $2, 'PENDING', 0, '2026-10-02T01:05:00.000Z', '2026-10-02T00:55:00.000Z', '2026-10-02T00:55:00.000Z')`,
          [outboxId, intentId],
        )
      })

      const fullObs = (['ingress', 'managed', 'outbox', 'checks'] as const).map((role) => ({
        observation_key: `live-all:${role}`,
        role,
        runtime_version: '0.12.0',
        runtime_digest: 'sha256:live-566',
        observation_kind: 'running_scan' as const,
        status: 'RUNNING' as const,
        scan_completed: true,
        consume_completed: true,
        segment_started_at: '2026-09-30T00:00:00.000Z',
        segment_ended_at: tUntil,
      }))

      // 情形 A：所有消费者包括 outbox 均活跃 -> 判定为 valid_external_wait，无 blocking_issues
      const repActive = await evaluateAutonomyProductionReadiness({
        repoId: setup.repoId,
        since: '2026-09-30T00:00:00.000Z',
        until: tUntil,
        runtimeVersion: '0.12.0',
        runtimeDigest: 'sha256:live-566',
        serviceObservations: fullObs,
        now: () => tUntil,
      })
      const itemActive = repActive.original_issue_delivery.items[0]
      expect(itemActive?.diagnostics.liveness_classification).toBe('valid_external_wait')
      expect(itemActive?.diagnostics.consumer_backed).toBe(true)

      // 情形 B：outbox 消费者停止观测 -> 判定为 stalled_no_consumer，consumer_backed=false 且进入 blocking_issues
      const withoutOutboxObs = fullObs.filter((o) => o.role !== 'outbox')
      const repNoConsumer = await evaluateAutonomyProductionReadiness({
        repoId: setup.repoId,
        since: '2026-09-30T00:00:00.000Z',
        until: tUntil,
        runtimeVersion: '0.12.0',
        runtimeDigest: 'sha256:live-566',
        serviceObservations: withoutOutboxObs,
        now: () => tUntil,
      })
      const itemDead = repNoConsumer.original_issue_delivery.items[0]
      expect(itemDead?.diagnostics.liveness_classification).toBe('stalled_no_consumer')
      expect(itemDead?.diagnostics.consumer_backed).toBe(false)
      expect(repNoConsumer.original_issue_delivery.production_scale_certification.status).toBe(
        'FAILED_GUARDRAIL',
      )
      expect(
        repNoConsumer.original_issue_delivery.production_scale_certification.blocking_issues?.some(
          (b) => b.canonical_key === itemDead?.canonical_key,
        ),
      ).toBe(true)

      // 情形 C：--until 时点处于 WAITING_HUMAN（已送达 GitHub 询问），人工在 --until 之后才答复使 DB 状态变成 RESOLVED：
      // 回放历史 --until 快照不得被时点后 RESOLVED 污染误判为 orphaned_waiting_human / stalled_no_consumer
      const wfHumanId = randomUUID()
      const nodeHumanId = randomUUID()
      const taskHumanId = randomUUID()
      const reqHumanId = randomUUID()
      const postUntilResolveAt = '2026-10-02T03:00:00.000Z'
      const askCreatedAt = '2026-10-02T00:30:00.000Z'
      await asRole('keel_control', async (c) => {
        await c.query(
          `INSERT INTO managed_workflow (
             id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
             request, scope_paths, external_issue, completion_target, status,
             current_graph_version, created_at, updated_at
           ) VALUES ($1,$2,$3,$4,$5,'/srv/keel/wt','等人拍板','["src"]'::jsonb,'#702','merged','RUNNING',1,$6,$7)`,
          [
            wfHumanId,
            setup.repoId,
            setup.pkgDigest,
            cfgDigest,
            setup.head,
            tIntake,
            postUntilResolveAt,
          ],
        )
        await c.query(
          `INSERT INTO managed_workflow_graph (workflow_id, version, plan_digest, plan, status, created_at)
           VALUES ($1, 1, $2, '{}'::jsonb, 'COMMITTED', $3)`,
          [wfHumanId, sha256Text(`plan-${wfHumanId}`), tIntake],
        )
        await c.query(
          `INSERT INTO managed_workflow_event (workflow_id, type, payload, occurred_at)
           VALUES
             ($1, 'ManagedWorkflowBound', $2::jsonb, $3),
             ($1, 'ManagedWorkflowGraphCommitted', '{"version":1}'::jsonb, $3),
             ($1, 'ManagedWorkflowStatusChanged', '{"to":"RUNNING"}'::jsonb, $4)`,
          [
            wfHumanId,
            JSON.stringify({ intakeAutonomyCohort: cohort }),
            tIntake,
            postUntilResolveAt,
          ],
        )
        await c.query(
          `INSERT INTO managed_ticket_task (
             id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
             worktree_path, status, current_stage, completion_target, pending_decision_id,
             handoff, created_at, updated_at
           ) VALUES ($1,$2,$3,'T-702','Wait human',$4,$5,'RUNNING','execute','merged',NULL,$6::jsonb,$7,$8)`,
          [
            taskHumanId,
            setup.repoId,
            setup.pkgDigest,
            setup.head,
            join(setup.worktreeRoot, taskHumanId),
            JSON.stringify({
              intake_autonomy_cohort: { ...cohort, task_kind: 'managed_ticket' },
              provenance: 'production',
            }),
            tIntake,
            postUntilResolveAt,
          ],
        )
        await c.query(
          `INSERT INTO managed_workflow_node (
             id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
             depends_on, scope_paths, acceptance, status, ticket_task_id, output_commit, created_at, updated_at
           ) VALUES ($1,$2,1,'n-1','T-702','Wait human','XS','[]'::jsonb,'["src"]'::jsonb,'["ok"]'::jsonb,'RUNNING',$3,$4,$5,$6)`,
          [nodeHumanId, wfHumanId, taskHumanId, setup.head, tIntake, postUntilResolveAt],
        )
        await c.query(
          `INSERT INTO managed_ticket_event (task_id, type, payload, occurred_at)
           VALUES
             ($1, 'ManagedTicketBound', $2::jsonb, $3),
             ($1, 'ManagedTicketDecisionRequested', $4::jsonb, $5),
             ($1, 'ManagedTicketDecisionEscalated', $6::jsonb, $5),
             ($1, 'ManagedTicketDecisionAnswered', $7::jsonb, $8),
             ($1, 'ManagedTicketResumed', $9::jsonb, $8)`,
          [
            taskHumanId,
            JSON.stringify({
              intakeAutonomyCohort: { ...cohort, task_kind: 'managed_ticket' },
            }),
            tIntake,
            JSON.stringify({ requestId: reqHumanId, revision: 1, stage: 'execute' }),
            askCreatedAt,
            JSON.stringify({ requestId: reqHumanId, requestRevision: 1 }),
            JSON.stringify({ requestId: reqHumanId, revision: 1 }),
            postUntilResolveAt,
            JSON.stringify({ requestId: reqHumanId }),
          ],
        )
        await c.query(
          `INSERT INTO managed_decision_request (
             id, revision, idempotency_key, project_id, repo_id, managed_ticket_task_id,
             decision_key, kind, question, options, constraints, missing_information,
             impact, action_category, input_digest, status, created_at, updated_at
           ) VALUES ($1,1,$2,$3,$3,$4,'product.tradeoff','preference','产品语义取舍：是否保留旧行为？',
             '[{"id":"opt-1","text":"保留"},{"id":"opt-2","text":"改造"}]'::jsonb,'[]'::jsonb,'[]'::jsonb,
             '{"environment":"production","reversibility":"reversible","affected_resources":["src"]}'::jsonb,
             'business_tradeoff',$5,'RESOLVED',$6,$7)`,
          [
            reqHumanId,
            `k-${reqHumanId}`,
            setup.repoId,
            taskHumanId,
            sha256Text(reqHumanId),
            askCreatedAt,
            postUntilResolveAt,
          ],
        )
        await c.query(
          `INSERT INTO managed_decision_resolution (
             id, request_id, request_revision, input_digest, disposition,
             answer_option_id, answer, rationale, evidence_grade,
             basis_refs, actor, authority_refs, validity_conditions, context_digest, resolved_at
           ) VALUES ($1,$2,1,$3,'human_confirmed','opt-1','保留','owner','E3','[]'::jsonb,
             '{"kind":"human","id":"owner"}'::jsonb,'[]'::jsonb,'[]'::jsonb,$3,$4)`,
          [randomUUID(), reqHumanId, sha256Text(reqHumanId), postUntilResolveAt],
        )
        await c.query(
          `INSERT INTO issue_delivery (
             managed_workflow_id, repo_id, remote_url, issue_number, target_kind,
             event_name, dedupe_key, body, attempts, delivered_at, comment_id, created_at
           ) VALUES ($1, $2, $3, 702, 'issue', 'waiting_human', $4, 'waiting human', 1, $5, 7021, $5)`,
          [wfHumanId, setup.repoId, setup.remoteUrl, `waiting_human:${reqHumanId}:1`, askCreatedAt],
        )
      })

      const repAsOfBeforeReply = await evaluateAutonomyProductionReadiness({
        repoId: setup.repoId,
        since: '2026-09-30T00:00:00.000Z',
        until: tUntil,
        runtimeVersion: '0.12.0',
        runtimeDigest: 'sha256:live-566',
        serviceObservations: fullObs,
        now: () => postUntilResolveAt,
      })
      const humanItemAsOf = repAsOfBeforeReply.original_issue_delivery.items.find(
        (it) => it.issue_ref === '#702',
      )
      expect(humanItemAsOf?.diagnostics.liveness_classification).toBe('valid_external_wait')
      expect(humanItemAsOf?.interventions.necessary_owner_decisions).toBe(1)
      expect(humanItemAsOf?.interventions.outreach?.effective_outreaches).toBe(1)
    } finally {
      await rm(repoDir, { recursive: true, force: true })
    }
  })
})
