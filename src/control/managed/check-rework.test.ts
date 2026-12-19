import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ok, type Result } from '../../contracts/errors.js'
import type {
  PullRequestGateway,
  PullRequestInfo,
  PullRequestInput,
} from '../../contracts/git-provider.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import type {
  RequiredCheckFact,
  RequiredCheckGateway,
  RequiredCheckObservationInput,
  RequiredCheckSnapshot,
} from '../../contracts/required-checks.js'
import type { Context } from '../../contracts/types.js'
import { asOwner, asOwnerTx, asRole, closePool } from '../../fact/db.js'
import { GitCliPushGateway, syncTicketBranchWithBase } from '../../fact/git-push.js'
import type { DelegationPolicyVersion } from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'
import { fixtureTicketPackage } from '../../test-support/ticket-test-utils.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { publishHighAutonomyPolicy } from './autonomy-policy.js'
import { extractTaskGitHubObservationFromHandoff } from './budget-evidence.js'
import { runCheckGatewayOnce } from './check-gateway.js'
import { reobserveClearedPrConflict, requestCheckReobservation } from './check-recovery.js'
import { recoverFailedPrChecks } from './check-rework.js'
import { listCheckEvidence } from './check-store.js'
import {
  listDelegationPolicies,
  recordDelegationPolicy,
  revokeDelegationPolicy,
} from './decision-store.js'
import { tickTianwenSupervisor } from './tianwen-supervisor.js'
import { pauseManagedTicket, resumeManagedTicket } from './ticket-control.js'
import {
  createManagedTicketTask,
  getManagedTicket,
  type ManagedTicketWorker,
  tickManagedTicket,
} from './ticket-runtime.js'
import { diffDigest } from './ticket-workspace.js'

vi.setConfig({ testTimeout: 30_000 })

const run = promisify(execFile)
const NOW = '2026-11-11T00:00:00.000Z'
const LATER = '2026-11-11T00:01:00.000Z'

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

function policyFor(projectId: string): DelegationPolicyVersion {
  return {
    schema_version: '1.0',
    id: randomUUID(),
    policy_id: 'ci-rework-delivery',
    version: 1,
    project_id: projectId,
    approved_by_owner: 'owner-test',
    approved_at: '2026-11-01T00:00:00.000Z',
    valid_from: '2026-11-01T00:00:00.000Z',
    rules: [
      {
        id: 'push-and-pr',
        decision_kinds: ['approval'],
        actions: ['push_and_pr'],
        resource_selectors: ['*'],
        environments: ['production'],
        reversibility: 'reversible',
        impact_limits: {
          environments: ['production'],
          reversibilities: ['reversible'],
          max_affected_resources: 8,
        },
        budget_limits: {},
        required_evidence: [],
        required_checks: ['ci/test'],
        mode: 'delegated',
      },
    ],
    created_at: '2026-11-01T00:00:00.000Z',
  } as unknown as DelegationPolicyVersion
}

class TrackingPullRequestGateway implements PullRequestGateway {
  readonly calls: PullRequestInput[] = []
  private prNumber: number | null = null

  async createPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo>> {
    this.calls.push(input)
    if (this.prNumber === null) {
      this.prNumber = 17
      return ok({ number: 17, url: 'https://github.com/acme/widget/pull/17', created: true })
    }
    return ok({
      number: this.prNumber,
      url: 'https://github.com/acme/widget/pull/17',
      created: false,
    })
  }
}

class DynamicChecksGateway implements RequiredCheckGateway {
  readonly bySha = new Map<string, readonly RequiredCheckFact[]>()
  readonly patchBySha = new Map<string, Partial<RequiredCheckSnapshot>>()

  async observeRequiredChecks(
    input: RequiredCheckObservationInput,
  ): Promise<Result<RequiredCheckSnapshot>> {
    const sha = input.expectedHeadSha ?? ''
    const checks = this.bySha.get(sha) ?? []
    return ok({
      repoId: input.repoId,
      repo: 'acme/widget',
      remoteUrl: input.remoteUrl,
      prNumber: input.prNumber,
      prUrl: 'https://github.com/acme/widget/pull/17',
      prState: 'open',
      headBranch: 'ai/ci-rework',
      baseBranch: 'main',
      headSha: sha,
      observedAt: input.observedAt,
      checks,
      ...this.patchBySha.get(sha),
    })
  }
}

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

async function setupRepoAndTask() {
  const base = await mkdtemp(join(tmpdir(), 'keel-ci-rework-'))
  const remote = join(base, 'remote.git')
  const root = join(base, 'repo')
  await run('git', ['init', '--bare', remote])
  await run('git', ['init', '-b', 'main', root])
  await git(root, 'config', 'user.name', 'Keel Test')
  await git(root, 'config', 'user.email', 'keel@example.test')
  await writeFile(join(root, 'app.ts'), 'export const value = 0\n')
  await git(root, 'add', '-A')
  await git(root, 'commit', '-m', 'initial')
  await git(root, 'checkout', '-b', 'ai/ci-rework')
  const baseline = await git(root, 'rev-parse', 'HEAD')

  const repoId = randomUUID()
  const remoteUrl = `file://${remote}`
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(id,provider,remote_url,default_branch,local_path)
       VALUES($1,'local',$2,'main',$3)`,
      [repoId, remoteUrl, root],
    ),
  )
  const recorded = await recordDelegationPolicy(policyFor(repoId))
  if (!recorded.ok) throw new Error(recorded.error.detail)

  const packagePath = join(base, 'ticket-package.json')
  await writeFile(
    packagePath,
    JSON.stringify({
      ...fixtureTicketPackage({
        ticketId: 'T3-CI-REWORK',
        routeSize: 'XS',
        completionTarget: 'pr_ready',
      }),
    }),
  )
  const created = await createManagedTicketTask(repoId, packagePath, root)
  if (!created.ok) throw new Error(created.error.detail)
  return {
    base,
    remote,
    remoteUrl,
    root,
    baseline,
    repoId,
    taskId: created.value,
  }
}

const workerTools = [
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

function makeWorker(options: {
  readonly root: string
  readonly baseline: string
  readonly ciReworkLimit?: number
  readonly onExecuteContext?: (ctx: Context) => void
  readonly fixVersion?: { value: number }
}): ManagedTicketWorker {
  const fixVersion = options.fixVersion ?? { value: 1 }
  return {
    harness: 'pi',
    toolInventory: workerTools,
    ...(options.ciReworkLimit === undefined ? {} : { ciReworkLimit: options.ciReworkLimit }),
    async run({ stage, context }) {
      const usage = {
        tokens_in: 10,
        tokens_out: 10,
        cost_usd: 0.01,
        cost_basis: 'estimated' as const,
      }
      if (stage === 'execute') {
        options.onExecuteContext?.(context)
        const round = fixVersion.value++
        await writeFile(join(options.root, 'app.ts'), `export const value = ${round}\n`)
        await git(options.root, 'add', '-A')
        await git(options.root, 'commit', '-m', `fix round ${round}`)
        const commit = await git(options.root, 'rev-parse', 'HEAD')
        return {
          ok: true,
          value: {
            usage,
            output: {
              schema_version: '1.0',
              stage: 'execute',
              status: 'completed',
              summary: `commit round ${round}`,
              commit,
            },
          },
        }
      }
      const head = await git(options.root, 'rev-parse', 'HEAD')
      if (stage === 'verify') {
        return {
          ok: true,
          value: {
            usage,
            output: {
              schema_version: '1.0',
              stage: 'verify',
              status: 'completed',
              summary: 'local checks ok',
              worktree_head: head,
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
          },
        }
      }
      if (stage === 'review') {
        const diff = await diffDigest(options.root, options.baseline, head)
        if (!diff.ok) throw new Error(diff.error.detail)
        return {
          ok: true,
          value: {
            usage,
            output: {
              schema_version: '1.0',
              stage: 'review',
              status: 'completed',
              summary: 'lgtm',
              review: {
                reviewed_commit: head,
                diff_digest: diff.value,
                findings: [],
              },
            },
          },
        }
      }
      return {
        ok: true,
        value: {
          usage,
          output: {
            schema_version: '1.0',
            stage: 'land',
            status: 'completed',
            summary: 'ready to push',
            land: {
              branch: 'ai/ci-rework',
              commit: head,
              action_intent: {
                kind: 'push_and_pr',
                remote: 'origin',
                pr_title: 'T3 CI rework fixture',
                pr_body: 'T3 CI rework body',
              },
            },
          },
        },
      }
    },
  }
}

async function driveTicketToGateway(
  taskId: string,
  worker: ReturnType<typeof makeWorker>,
): Promise<string> {
  for (let i = 0; i < 6; i++) {
    const tick = await tickManagedTicket(worker, taskId)
    expect(tick.ok).toBe(true)
    if (!tick.ok || tick.value === null) break
    if (tick.value.status === 'WAITING_GATEWAY') break
  }
  const task = await getManagedTicket(taskId)
  expect(task.ok).toBe(true)
  if (!task.ok) throw new Error('missing task')
  if (task.value.status !== 'WAITING_GATEWAY') {
    throw new Error(`unexpected task status ${task.value.status}: ${task.value.last_error ?? ''}`)
  }
  return await git(task.value.worktree_path, 'rev-parse', 'HEAD')
}

describe('PR_CHECKS_FAILED 自动返工与重推闭环（T3 #232）', () => {
  it('PR_CHECKS_FAILED 自动提取脱敏摘要回流修复，复用同一 PR fast-forward 重推直到 PR_READY', async () => {
    const seeded = await setupRepoAndTask()
    const pullRequests = new TrackingPullRequestGateway()
    const checks = new DynamicChecksGateway()
    const push = new GitCliPushGateway(null)
    const executeContexts: Context[] = []
    const worker = makeWorker({
      root: seeded.root,
      baseline: seeded.baseline,
      onExecuteContext: (ctx) => executeContexts.push(ctx),
    })

    // 第一轮：完成四阶段并推送 SHA1 创建 PR #17
    const sha1 = await driveTicketToGateway(seeded.taskId, worker)
    checks.bySha.set(sha1, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'failure',
        externalId: 'run-101',
        detailsUrl: 'https://github.com/acme/widget/runs/101',
        failureTitle: 'Unit test failed',
        failureSummary: 'Assertion failed with ghp_secretToken1234567890abcdef',
        failureExcerpt: 'src/app.ts:1 expected 1 got 0',
        failedSteps: ['ci/test: Run unit tests'],
      },
    ])
    const action1 = await runActionGatewayOnce({ push, pullRequests, now: () => NOW })
    expect(action1.ok && action1.value?.status).toBe('SUCCEEDED')
    expect(await git(seeded.remote, 'rev-parse', 'refs/heads/ai/ci-rework')).toBe(sha1)

    // 远端 required check 红灯 → PR_CHECKS_FAILED，保存脱敏后的 failed_checks
    const check1 = await runCheckGatewayOnce({ checks, now: () => LATER })
    expect(check1.ok && check1.value?.status).toBe('FAILED')
    const failedTask = await getManagedTicket(seeded.taskId)
    expect(failedTask.ok && failedTask.value.status).toBe('PR_CHECKS_FAILED')
    if (failedTask.ok) {
      expect(
        extractTaskGitHubObservationFromHandoff(failedTask.value.handoff, [])?.check_gate
          ?.failed_checks,
      ).toMatchObject([
        { check_name: 'ci/test', conclusion: 'failure', failed_steps: ['ci/test: Run unit tests'] },
      ])
      expect(JSON.stringify(failedTask.value.handoff)).not.toContain(
        'ghp_secretToken1234567890abcdef',
      )
    }

    // 不创建人工决策，tickManagedTicket 自动回流 execute
    const reworkTick = await tickManagedTicket(worker, seeded.taskId)
    expect(reworkTick).toEqual({
      ok: true,
      value: { taskId: seeded.taskId, status: 'READY', stage: 'land' },
    })
    const decisionRows = await asRole('keel_control', (c) =>
      c.query('SELECT id FROM managed_decision_request WHERE managed_ticket_task_id=$1', [
        seeded.taskId,
      ]),
    )
    expect(decisionRows.rowCount).toBe(0)

    // 第二轮 execute 注入 ci_failure 上下文与 ci_rework 指令
    const sha2 = await driveTicketToGateway(seeded.taskId, worker)
    expect(sha2).not.toBe(sha1)
    expect(executeContexts.length).toBe(2)
    const secondExecute = executeContexts[1]
    expect(
      secondExecute?.sections.find((section) => section.id === 'ci_rework')?.content,
    ).toContain('不要创建空提交')
    const facts = JSON.parse(
      secondExecute?.sections.find((section) => section.id === 'facts')?.content ?? '{}',
    ) as {
      ci_failure?: {
        pr_number: number
        round: number
        failed_checks: Array<{ summary?: string; failedSteps?: string[] }>
      }
    }
    expect(facts.ci_failure).toMatchObject({
      pr_number: 17,
      round: 1,
    })
    expect(facts.ci_failure?.failed_checks[0]?.summary).not.toContain('ghp_secretToken')
    expect(facts.ci_failure?.failed_checks[0]?.failedSteps).toEqual(['ci/test: Run unit tests'])

    // 第二轮 action gateway fast-forward 推送 SHA2 并复用 PR #17
    checks.bySha.set(sha2, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'success',
        externalId: 'run-202',
        detailsUrl: 'https://github.com/acme/widget/runs/202',
      },
    ])
    const action2 = await runActionGatewayOnce({ push, pullRequests, now: () => LATER })
    expect(action2.ok && action2.value?.status).toBe('SUCCEEDED')
    expect(pullRequests.calls).toHaveLength(2)
    expect(await git(seeded.remote, 'rev-parse', 'refs/heads/ai/ci-rework')).toBe(sha2)

    // 新 target 观测 SHA2 全绿 → PR_READY
    const check2 = await runCheckGatewayOnce({ checks, now: () => LATER })
    expect(check2.ok && check2.value?.status).toBe('READY')
    const readyTask = await getManagedTicket(seeded.taskId)
    expect(readyTask.ok && readyTask.value.status).toBe('PR_READY')
    const evidence = await listCheckEvidence({ taskId: seeded.taskId })
    expect(evidence).toHaveLength(2)
  })

  it('已绑定 PR 的失败返工只在人工暂停后备份恢复，原 SHA 和检查证据不变', async () => {
    const seeded = await setupRepoAndTask()
    const pullRequests = new TrackingPullRequestGateway()
    const checks = new DynamicChecksGateway()
    const push = new GitCliPushGateway(null)
    const fixVersion = { value: 1 }
    const worker = makeWorker({ root: seeded.root, baseline: seeded.baseline, fixVersion })
    const original = await driveTicketToGateway(seeded.taskId, worker)
    checks.bySha.set(original, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'failure',
        externalId: 'old-failed-run',
        detailsUrl: null,
      },
    ])
    await runActionGatewayOnce({ push, pullRequests, now: () => NOW })
    await runCheckGatewayOnce({ checks, now: () => LATER })
    const rework = await tickManagedTicket(worker, seeded.taskId)
    expect(rework).toMatchObject({ ok: true, value: { status: 'READY' } })

    // 以真正 Git 记录重现失败返工后只多一个空提交；不把空提交当可交付修复。
    const task = await getManagedTicket(seeded.taskId)
    if (!task.ok) throw new Error(task.error.detail)
    await git(task.value.worktree_path, 'commit', '--allow-empty', '-m', 'test: empty CI retrigger')
    const empty = await git(task.value.worktree_path, 'rev-parse', 'HEAD')
    const [before] = await listCheckEvidence({ taskId: seeded.taskId })
    if (before === undefined) throw new Error('expected failed check evidence')
    expect(before.target.status).toBe('FAILED')
    expect(await requestCheckReobservation(before.target.id, LATER)).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT' },
    })
    expect(
      await resumeManagedTicket(seeded.taskId, LATER, { mode: 'reset-worktree' }),
    ).toMatchObject({ ok: false })
    expect(
      await pauseManagedTicket(seeded.taskId, 'operator explicitly pauses failed CI rework', LATER),
    ).toMatchObject({ ok: true })
    expect(await resumeManagedTicket(seeded.taskId, LATER)).toMatchObject({ ok: false })
    expect(
      await resumeManagedTicket(seeded.taskId, LATER, {
        mode: 'reset-worktree',
        expandScope: ['app.ts'],
      }),
    ).toMatchObject({ ok: false })
    // 精确绑定被更新或更换时，不能替远端 PR 假定正确的原提交。
    await asOwner((c) =>
      c.query(
        "UPDATE managed_ticket_task SET handoff=jsonb_set(handoff,'{ci_rework,head_sha}',to_jsonb($2::text)) WHERE id=$1",
        [seeded.taskId, empty],
      ),
    )
    expect(
      await resumeManagedTicket(seeded.taskId, LATER, { mode: 'reset-worktree' }),
    ).toMatchObject({ ok: false, error: { kind: 'CONFLICT' } })
    expect(await git(task.value.worktree_path, 'rev-parse', 'HEAD')).toBe(empty)
    await asOwner((c) =>
      c.query(
        "UPDATE managed_ticket_task SET handoff=jsonb_set(handoff,'{ci_rework,head_sha}',to_jsonb($2::text)) WHERE id=$1",
        [seeded.taskId, original],
      ),
    )
    const resumed = await resumeManagedTicket(seeded.taskId, LATER, { mode: 'reset-worktree' })
    expect(resumed).toMatchObject({ ok: true, value: { status: 'READY', stage: 'execute' } })
    if (!resumed.ok || resumed.value.worktreeBackupRef === undefined)
      throw new Error('expected backed-up local worktree before resuming')
    expect(await git(task.value.worktree_path, 'rev-parse', resumed.value.worktreeBackupRef)).toBe(
      empty,
    )
    expect(await git(task.value.worktree_path, 'rev-parse', 'HEAD')).toBe(original)
    expect(await git(seeded.remote, 'rev-parse', 'refs/heads/ai/ci-rework')).toBe(original)
    expect(await listCheckEvidence({ taskId: seeded.taskId })).toEqual([before])
    expect(pullRequests.calls).toHaveLength(1)

    fixVersion.value = 2
    const repaired = await driveTicketToGateway(seeded.taskId, worker)
    expect(repaired).not.toBe(original)
    checks.bySha.set(repaired, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'success',
        externalId: 'new-verified-run',
        detailsUrl: null,
      },
    ])
    expect((await runActionGatewayOnce({ push, pullRequests, now: () => LATER })).ok).toBe(true)
    const observed = await runCheckGatewayOnce({ checks, now: () => LATER })
    expect(observed).toMatchObject({ ok: true, value: { status: 'READY' } })
    expect(pullRequests.calls).toHaveLength(2)
    expect(await git(seeded.remote, 'rev-parse', 'refs/heads/ai/ci-rework')).toBe(repaired)
    expect(await listCheckEvidence({ taskId: seeded.taskId })).toHaveLength(2)
  })

  it.each([
    {
      label: 'round cap',
      high: false,
      limit: 1,
      attempts: false,
      status: 'WAITING_HUMAN',
      code: 'CI_REWORK_LIMIT',
    },
    {
      label: 'local attempt boundary',
      high: false,
      limit: 4,
      attempts: true,
      status: 'WAITING_HUMAN',
      code: 'ATTEMPT_LIMIT',
    },
    {
      label: 'technical progress continues',
      high: false,
      limit: 4,
      attempts: false,
      status: 'READY',
      code: null,
    },
    {
      label: 'high autonomy with explicit CI limit',
      high: true,
      limit: 1,
      attempts: false,
      status: 'PAUSED',
      code: 'CI_REWORK_LIMIT',
    },
    {
      label: 'high autonomy local attempt boundary',
      high: true,
      limit: undefined,
      attempts: true,
      status: 'READY',
      code: null,
    },
    {
      label: 'owner attempt max',
      high: true,
      limit: undefined,
      attempts: false,
      status: 'PAUSED',
      code: 'OWNER_BUDGET_EXHAUSTED',
    },
  ])('#589 达到 CI 返工上限、切片与真实所有者上限各有独立生产者（$label）', async (scenario) => {
    const seeded = await setupRepoAndTask()
    const pullRequests = new TrackingPullRequestGateway()
    const checks = new DynamicChecksGateway()
    const push = new GitCliPushGateway(null)
    const worker = makeWorker({
      root: seeded.root,
      baseline: seeded.baseline,
      ...(scenario.limit === undefined ? {} : { ciReworkLimit: scenario.limit }),
    })

    // 第 1 次失败 → 自动返工
    const sha1 = await driveTicketToGateway(seeded.taskId, worker)
    checks.bySha.set(sha1, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'failure',
        externalId: 'run-1',
        detailsUrl: null,
        failureSummary: 'first failure',
      },
    ])
    expect((await runActionGatewayOnce({ push, pullRequests, now: () => NOW })).ok).toBe(true)
    expect((await runCheckGatewayOnce({ checks, now: () => LATER })).ok).toBe(true)
    expect(await tickManagedTicket(worker, seeded.taskId)).toMatchObject({
      ok: true,
      value: { status: 'READY', stage: 'land' },
    })

    // 保持当前失败快照与可验证的本地 Git；只变政策/额度或切片。
    const sha2 = await driveTicketToGateway(seeded.taskId, worker)
    checks.bySha.set(sha2, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'failure',
        externalId: 'run-2',
        detailsUrl: null,
        failureSummary: 'new assertion path for application inputs',
      },
    ])
    expect((await runActionGatewayOnce({ push, pullRequests, now: () => LATER })).ok).toBe(true)
    expect((await runCheckGatewayOnce({ checks, now: () => LATER })).ok).toBe(true)

    expect(sha2).not.toBe(sha1)
    await asOwner(async (c) => {
      if (scenario.high)
        await c.query("UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1", [
          seeded.repoId,
        ])
      if (scenario.attempts)
        await c.query('UPDATE managed_ticket_task SET attempts=max_attempts WHERE id=$1', [
          seeded.taskId,
        ])
    })
    if (scenario.label === 'owner attempt max') {
      const policy = await publishHighAutonomyPolicy({
        projectId: seeded.repoId,
        owner: 'owner-test',
        now: LATER,
        maxAttempts: 1,
      })
      if (!policy.ok) throw new Error(policy.error.detail)
    }
    const recover = () =>
      recoverFailedPrChecks({
        taskId: seeded.taskId,
        ...(scenario.limit === undefined ? {} : { ciReworkLimit: scenario.limit }),
        now: () => LATER,
      })
    expect(await recover()).toEqual({
      ok: true,
      value: { taskId: seeded.taskId, status: scenario.status, stage: 'land' },
    })
    const task = await getManagedTicket(seeded.taskId)
    if (!task.ok) throw new Error(task.error.detail)
    expect(task.value.status).toBe(scenario.status)
    if (scenario.code === null) expect(task.value.last_error).toBeNull()
    else expect(task.value.last_error).toContain(scenario.code)
    const decisions = await asOwner((c) =>
      c.query<{ status: string; action_category: string }>(
        'SELECT status,action_category FROM managed_decision_request WHERE managed_ticket_task_id=$1',
        [seeded.taskId],
      ),
    )
    if (scenario.status === 'WAITING_HUMAN') {
      expect(task.value.pending_decision_id).not.toBeNull()
      expect(decisions.rows).toEqual([
        { status: 'WAITING_HUMAN', action_category: 'ticket.ci.rework-limit' },
      ])
    } else {
      expect(task.value.pending_decision_id).toBeNull()
      expect(decisions.rows).toEqual([])
      if (scenario.status === 'PAUSED') {
        if (scenario.label === 'owner attempt max') {
          expect(task.value.handoff).toMatchObject({
            ci_rework_blocked: { reason: 'OWNER_BUDGET_EXHAUSTED' },
          })
        } else {
          expect(task.value.handoff).toMatchObject({
            supervision: {
              non_business_exit: {
                attribution: 'no_feasible_path',
                code: scenario.code,
                next_retry_at: null,
              },
            },
          })
        }
      }
    }
    expect(await recover()).toEqual({ ok: true, value: null })
    expect(pullRequests.calls).toHaveLength(2)
  })

  it('CHECK_TIMEOUT 不触发自动 CI 返工，GitCliPushGateway 拒绝非 fast-forward 分叉覆盖', async () => {
    const seeded = await setupRepoAndTask()
    const pullRequests = new TrackingPullRequestGateway()
    const checks = new DynamicChecksGateway()
    const push = new GitCliPushGateway(null)
    const worker = makeWorker({
      root: seeded.root,
      baseline: seeded.baseline,
    })

    const sha1 = await driveTicketToGateway(seeded.taskId, worker)
    expect(
      await runActionGatewayOnce({
        push,
        pullRequests,
        now: () => NOW,
        checkTimeoutMs: 1_000,
      }),
    ).toMatchObject({ ok: true, value: { status: 'SUCCEEDED' } })

    // 超时导致 PR_CHECKS_FAILED (failure_kind = 'CHECK_TIMEOUT')，仅触发单次 MT-059 自动重观测而非 CI 代码返工
    const timedOut = await runCheckGatewayOnce({
      checks,
      now: () => '2026-11-11T00:05:00.000Z',
    })
    expect(timedOut.ok && timedOut.value?.status).toBe('FAILED')
    expect(await recoverFailedPrChecks({ taskId: seeded.taskId })).toEqual({
      ok: true,
      value: { taskId: seeded.taskId, status: 'CHECKING', stage: 'land' },
    })

    // 远端 HEAD 不等于 expectedParentSha 时拒绝推送
    await writeFile(join(seeded.root, 'app.ts'), 'export const value = 99\n')
    await git(seeded.root, 'add', '-A')
    await git(seeded.root, 'commit', '-m', 'second commit')
    const sha2 = await git(seeded.root, 'rev-parse', 'HEAD')
    const rejected = await push.push({
      worktreePath: seeded.root,
      remoteUrl: seeded.remoteUrl,
      headBranch: 'ai/ci-rework',
      headSha: sha2,
      expectedParentSha: '0'.repeat(40),
    })
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) expect(rejected.error.kind).toBe('CONFLICT')

    // 若 expectedParentSha 匹配远端 sha1 但目标 sha 并不是 sha1 的后代（如回退到 baseline），同样拒绝
    const nonAncestor = await push.push({
      worktreePath: seeded.root,
      remoteUrl: seeded.remoteUrl,
      headBranch: 'ai/ci-rework',
      headSha: seeded.baseline,
      expectedParentSha: sha1,
    })
    expect(nonAncestor.ok).toBe(false)
    if (!nonAncestor.ok) expect(nonAncestor.error.kind).toBe('CONFLICT')
  })

  it('CI 返工升级 WAITING_HUMAN 时同步将 FAILED 节点与 PAUSED 工作流切至 WAITING_HUMAN', async () => {
    const seeded = await setupRepoAndTask()
    const pullRequests = new TrackingPullRequestGateway()
    const checks = new DynamicChecksGateway()
    const push = new GitCliPushGateway(null)
    const worker = makeWorker({
      root: seeded.root,
      baseline: seeded.baseline,
      ciReworkLimit: 0,
    })

    const sha1 = await driveTicketToGateway(seeded.taskId, worker)
    checks.bySha.set(sha1, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'failure',
        externalId: 'run-escalate-1',
        detailsUrl: null,
        failureSummary: 'required check failed',
      },
    ])
    expect((await runActionGatewayOnce({ push, pullRequests, now: () => NOW })).ok).toBe(true)
    expect((await runCheckGatewayOnce({ checks, now: () => LATER })).ok).toBe(true)

    // 绑定父 workflow（PAUSED）与节点（FAILED + CHECK_FAILED），验证升级事务遵守 PG 触发器迁移到 WAITING_HUMAN
    const workflowId = randomUUID()
    const nodeId = randomUUID()
    const taskRes = await getManagedTicket(seeded.taskId)
    if (!taskRes.ok) throw new Error('missing task')
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO managed_workflow(
           id,repo_id,package_digest,repo_config_digest,baseline_commit,worktree_root,
           request,scope_paths,completion_target,status,current_graph_version,last_error
         ) VALUES($1,$2,$3,$4,$5,'/tmp/wf-escalate','ci escalate test','["app.ts"]'::jsonb,
                  'pr_ready','PAUSED',1,'CHECK_FAILED: ci/test=failure')`,
        [workflowId, seeded.repoId, taskRes.value.package_digest, 'a'.repeat(64), seeded.baseline],
      )
      await c.query(
        `INSERT INTO managed_workflow_graph(workflow_id,version,plan_digest,plan)
         VALUES($1,1,$2,'{}'::jsonb)`,
        [workflowId, 'b'.repeat(64)],
      )
      await c.query(
        `INSERT INTO managed_workflow_node(
           id,workflow_id,graph_version,node_key,ticket_id,ticket_title,
           ticket_size,depends_on,scope_paths,acceptance,status,ticket_task_id,last_error
         ) VALUES($1,$2,1,'n1','T-ESCALATE','ci escalate node','S','[]'::jsonb,
                  '["app.ts"]'::jsonb,'["pass"]'::jsonb,'FAILED',$3,'CHECK_FAILED: ci/test=failure')`,
        [nodeId, workflowId, seeded.taskId],
      )
    })

    const escalated = await recoverFailedPrChecks({
      taskId: seeded.taskId,
      ciReworkLimit: 0,
      now: () => LATER,
    })
    expect(escalated).toEqual({
      ok: true,
      value: { taskId: seeded.taskId, status: 'WAITING_HUMAN', stage: 'land' },
    })

    const state = await asRole('keel_control', async (c) => {
      const wf = (
        await c.query<{ status: string }>('SELECT status FROM managed_workflow WHERE id=$1', [
          workflowId,
        ])
      ).rows[0]
      const node = (
        await c.query<{ status: string }>('SELECT status FROM managed_workflow_node WHERE id=$1', [
          nodeId,
        ])
      ).rows[0]
      return { wfStatus: wf?.status, nodeStatus: node?.status }
    })
    expect(state).toEqual({ wfStatus: 'WAITING_HUMAN', nodeStatus: 'WAITING_HUMAN' })
  })

  it.each([undefined, 0] as const)(
    'PR_CONFLICT 无冲突时：默认与零 CI 轮次（ciReworkLimit=%s）均先探测纯基线同步并从 verify 重走 (#351/#593)',
    async (ciReworkLimit) => {
      const seeded = await setupRepoAndTask()
      const pullRequests = new TrackingPullRequestGateway()
      const checks = new DynamicChecksGateway()
      const push = new GitCliPushGateway(null)
      const worker = makeWorker({
        root: seeded.root,
        baseline: seeded.baseline,
        ...(ciReworkLimit === undefined ? {} : { ciReworkLimit }),
      })

      const sha1 = await driveTicketToGateway(seeded.taskId, worker)
      expect((await runActionGatewayOnce({ push, pullRequests, now: () => NOW })).ok).toBe(true)

      // 推进远端 main（不与 app.ts 冲突），并标记 PR_CONFLICT
      await git(seeded.root, 'push', seeded.remote, 'main:main')
      const upstream = await mkdtemp(join(tmpdir(), 'keel-pr-conflict-clean-'))
      await run('git', ['clone', '--branch', 'main', seeded.remote, upstream])
      await git(upstream, 'config', 'user.name', 'Upstream')
      await git(upstream, 'config', 'user.email', 'upstream@example.test')
      await writeFile(join(upstream, 'UPSTREAM.md'), '# upstream\n')
      await git(upstream, 'add', '-A')
      await git(upstream, 'commit', '-m', 'upstream doc')
      await git(upstream, 'push', 'origin', 'HEAD:main')

      checks.bySha.set(sha1, [])
      checks.patchBySha.set(sha1, { prMergeable: false, prMergeableState: 'dirty' })
      const failed = await runCheckGatewayOnce({ checks, now: () => LATER })
      expect(failed.ok && failed.value?.status).toBe('FAILED')
      expect(failed.ok && failed.value?.error).toContain('PR_CONFLICT:')

      // 第一轮 tick 自动调用 recoverFailedPrChecks 同步基线并置回 READY/verify
      const recoveredTick = await tickManagedTicket(worker, seeded.taskId)
      expect(recoveredTick).toEqual({
        ok: true,
        value: { taskId: seeded.taskId, status: 'READY', stage: 'land' },
      })
      const syncedTask = await getManagedTicket(seeded.taskId)
      expect(syncedTask.ok && syncedTask.value.status).toBe('READY')
      expect(syncedTask.ok && syncedTask.value.current_stage).toBe('verify')
      const syncedHead = await git(seeded.root, 'rev-parse', 'HEAD')
      expect(syncedHead).not.toBe(sha1)
      const cleanNotices = await asOwner((c) =>
        c.query<{ id: string }>(
          "SELECT id FROM issue_delivery WHERE repo_id=$1 AND event_name='waiting_human'",
          [seeded.repoId],
        ),
      )
      expect(cleanNotices.rows).toEqual([])

      // 后续 verify -> review -> land 顺利推进，不报 WORKTREE_DRIFT
      const nextSha = await driveTicketToGateway(seeded.taskId, worker)
      expect(nextSha).toBe(syncedHead)
      expect((await runActionGatewayOnce({ push, pullRequests, now: () => LATER })).ok).toBe(true)

      checks.bySha.set(nextSha, [
        {
          name: 'ci/test',
          source: 'check_run',
          conclusion: 'success',
          externalId: 'run-clean-sync',
          detailsUrl: null,
        },
      ])
      checks.patchBySha.set(nextSha, { prMergeable: true, prMergeableState: 'clean' })
      const ready = await runCheckGatewayOnce({ checks, now: () => LATER })
      expect(ready.ok && ready.value?.status).toBe('READY')
      const finalTask = await getManagedTicket(seeded.taskId)
      expect(finalTask.ok && finalTask.value.status).toBe('PR_READY')
    },
  )

  it.each(['still authorized', 'revoked'] as const)(
    'PR 冲突解除后只复检原提交，保留真实冲突、改头和撤权：%s',
    async (authorization) => {
      const seeded = await setupRepoAndTask()
      const pullRequests = new TrackingPullRequestGateway()
      const checks = new DynamicChecksGateway()
      const push = new GitCliPushGateway(null)
      const worker = makeWorker({
        root: seeded.root,
        baseline: seeded.baseline,
        ciReworkLimit: 0,
      })

      const sha1 = await driveTicketToGateway(seeded.taskId, worker)
      expect((await runActionGatewayOnce({ push, pullRequests, now: () => NOW })).ok).toBe(true)

      await git(seeded.root, 'push', seeded.remote, 'main:main')
      const upstream = await mkdtemp(join(tmpdir(), 'keel-pr-conflict-real-'))
      await run('git', ['clone', '--branch', 'main', seeded.remote, upstream])
      await git(upstream, 'config', 'user.name', 'Upstream')
      await git(upstream, 'config', 'user.email', 'upstream@example.test')
      await writeFile(join(upstream, 'app.ts'), 'export const value = 99\n')
      await git(upstream, 'add', '-A')
      await git(upstream, 'commit', '-m', 'upstream conflict on app.ts')
      await git(upstream, 'push', 'origin', 'HEAD:main')

      checks.bySha.set(sha1, [])
      checks.patchBySha.set(sha1, { prMergeable: false, prMergeableState: 'dirty' })
      const failed = await runCheckGatewayOnce({ checks, now: () => LATER })
      expect(failed.ok && failed.value?.status).toBe('FAILED')
      expect(failed.ok && failed.value?.error).toContain('PR_CONFLICT:')

      const recoveredTick = await tickManagedTicket(worker, seeded.taskId)
      expect(recoveredTick).toEqual({
        ok: true,
        value: { taskId: seeded.taskId, status: 'WAITING_HUMAN', stage: 'land' },
      })
      expect(await git(seeded.root, 'rev-parse', 'HEAD')).toBe(sha1)
      const task = await getManagedTicket(seeded.taskId)
      expect(task).toMatchObject({
        ok: true,
        value: { last_error: expect.stringContaining('CI_REWORK_LIMIT') },
      })
      const audit = await asOwner(async (c) => ({
        syncReceipts: (
          await c.query(
            "SELECT seq FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedBranchSyncReverifyRequested'",
            [seeded.taskId],
          )
        ).rows,
        decisions: (
          await c.query<{ status: string; action_category: string }>(
            'SELECT status,action_category FROM managed_decision_request WHERE managed_ticket_task_id=$1',
            [seeded.taskId],
          )
        ).rows,
      }))
      expect(audit.syncReceipts).toEqual([])
      expect(audit.decisions).toEqual([
        { status: 'WAITING_HUMAN', action_category: 'ticket.ci.rework-limit' },
      ])

      let reportedHead = sha1
      let clear = false
      let reportedBase = await git(upstream, 'rev-parse', 'HEAD')
      const pr: PullRequestStateGateway = {
        async getPullRequest() {
          return ok({
            number: 17,
            url: 'https://github.com/acme/widget/pull/17',
            headSha: reportedHead,
            headBranch: 'ai/ci-rework',
            baseBranch: 'main',
            baseSha: reportedBase,
            state: 'open',
            merged: false,
            mergedAt: null,
            mergeSha: null,
            closedAt: null,
            mergeable: clear,
            mergeableState: clear ? 'clean' : 'dirty',
          })
        },
      }
      const resumeAt = () => '2026-11-11T00:02:00.000Z'
      expect(await reobserveClearedPrConflict(seeded.taskId, pr, resumeAt)).toBe(false)
      clear = true
      reportedHead = seeded.baseline
      expect(await reobserveClearedPrConflict(seeded.taskId, pr, resumeAt)).toBe(false)
      reportedHead = sha1
      await writeFile(join(upstream, 'app.ts'), 'export const value = 0\n')
      await git(upstream, 'add', '-A')
      await git(upstream, 'commit', '-m', 'resolve upstream conflict')
      await git(upstream, 'push', 'origin', 'HEAD:main')
      reportedBase = await git(upstream, 'rev-parse', 'HEAD')
      if (authorization === 'revoked') {
        const outboxPolicy = (await listDelegationPolicies(seeded.repoId))[0]
        if (outboxPolicy === undefined) throw new Error('fixture missing delegation')
        expect(
          await revokeDelegationPolicy(outboxPolicy.id, 'owner-test', 'fixture revoke', resumeAt()),
        ).toMatchObject({ ok: true })
      }
      const [current] = await listCheckEvidence({ taskId: seeded.taskId })
      if (current === undefined) throw new Error('fixture missing target')
      expect(
        await reobserveClearedPrConflict(seeded.taskId, pr, resumeAt, {
          targetId: current.target.id,
          headSha: seeded.baseline,
        }),
      ).toBe(false)
      expect(
        await reobserveClearedPrConflict(seeded.taskId, pr, resumeAt, {
          targetId: current.target.id,
          headSha: sha1,
        }),
      ).toBe(authorization === 'still authorized')
      expect(await reobserveClearedPrConflict(seeded.taskId, pr, resumeAt)).toBe(false)
      expect(await git(seeded.root, 'rev-parse', 'HEAD')).toBe(sha1)
      expect(await getManagedTicket(seeded.taskId)).toMatchObject({
        ok: true,
        value: { status: authorization === 'still authorized' ? 'CHECKING' : 'WAITING_HUMAN' },
      })

      if (authorization === 'still authorized') {
        const newReceipt = await asOwner(async (c) => ({
          decisions: (
            await c.query(
              'SELECT status FROM managed_decision_request WHERE managed_ticket_task_id=$1',
              [seeded.taskId],
            )
          ).rows,
          outbox: (
            await c.query('SELECT count(*)::int AS n FROM managed_action_intent WHERE task_id=$1', [
              seeded.taskId,
            ])
          ).rows[0]?.n,
        }))
        expect(newReceipt).toEqual({ decisions: [{ status: 'CANCELLED' }], outbox: 1 })
        await git(seeded.root, 'fetch', seeded.remote, 'main')
        checks.bySha.set(sha1, [
          {
            name: 'ci/test',
            source: 'check_run',
            conclusion: 'success',
            externalId: 'fresh-ci',
            detailsUrl: null,
          },
        ])
        checks.patchBySha.set(sha1, {
          prMergeable: true,
          prMergeableState: 'clean',
          baseSha: reportedBase,
        })
        expect(await runCheckGatewayOnce({ checks, now: resumeAt })).toMatchObject({
          ok: true,
          value: { status: 'READY' },
        })
      }
    },
  )

  it('PR_CONFLICT 存在真实文件冲突时退回 execute 离线合并基线，且上游越界文件不触发 SCOPE_VIOLATION (#351)', async () => {
    const seeded = await setupRepoAndTask()
    const pullRequests = new TrackingPullRequestGateway()
    const checks = new DynamicChecksGateway()
    const push = new GitCliPushGateway(null)
    const executeContexts: Context[] = []
    let mode: 'initial' | 'resolve_conflict' = 'initial'
    const worker: ManagedTicketWorker = {
      harness: 'pi',
      toolInventory: workerTools,
      async run({ stage, context }) {
        if (stage === 'execute') {
          executeContexts.push(context)
          if (mode === 'initial') {
            await writeFile(join(seeded.root, 'app.ts'), 'export const value = 1\n')
            await git(seeded.root, 'add', '-A')
            await git(seeded.root, 'commit', '-m', 'ticket change')
          } else {
            const facts = JSON.parse(
              context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
            ) as { merge_sync_conflict?: { base_sha?: string; conflict_files?: string[] } }
            const baseSha = facts.merge_sync_conflict?.base_sha
            if (!baseSha) throw new Error('missing merge_sync_conflict.base_sha')
            await run('git', ['-C', seeded.root, 'merge', '--no-edit', baseSha], {
              encoding: 'utf8',
            }).catch(() => undefined)
            await writeFile(join(seeded.root, 'app.ts'), 'export const value = 42\n')
            await git(seeded.root, 'add', 'app.ts')
            await git(seeded.root, 'commit', '--no-edit')
          }
          const commit = await git(seeded.root, 'rev-parse', 'HEAD')
          return {
            ok: true,
            value: {
              usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.01, cost_basis: 'estimated' },
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: 'committed',
                commit,
              },
            },
          }
        }
        return makeWorker({ root: seeded.root, baseline: seeded.baseline }).run({
          stage,
          context,
        } as never)
      },
    }

    // 绑定 scope_paths=['app.ts'] 的 workflow 节点，验证上游改动 UPSTREAM_ONLY.md 不会误判 SCOPE_VIOLATION
    const taskRes = await getManagedTicket(seeded.taskId)
    if (!taskRes.ok) throw new Error('missing task')
    const workflowId = randomUUID()
    const nodeId = randomUUID()
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO managed_workflow(
           id,repo_id,package_digest,repo_config_digest,baseline_commit,worktree_root,
           request,scope_paths,completion_target,status,current_graph_version
         ) VALUES($1,$2,$3,$4,$5,'/tmp/wf-conflict','conflict test','["app.ts"]'::jsonb,'pr_ready','RUNNING',1)`,
        [workflowId, seeded.repoId, taskRes.value.package_digest, 'a'.repeat(64), seeded.baseline],
      )
      await c.query(
        `INSERT INTO managed_workflow_graph(workflow_id,version,plan_digest,plan)
         VALUES($1,1,$2,'{}'::jsonb)`,
        [workflowId, 'b'.repeat(64)],
      )
      await c.query(
        `INSERT INTO managed_workflow_node(
           id,workflow_id,graph_version,node_key,ticket_id,ticket_title,
           ticket_size,depends_on,scope_paths,acceptance,status,ticket_task_id
         ) VALUES($1,$2,1,'n1','T-CONFLICT','conflict node','S','[]'::jsonb,
                  '["app.ts"]'::jsonb,'["pass"]'::jsonb,'RUNNING',$3)`,
        [nodeId, workflowId, seeded.taskId],
      )
    })

    const sha1 = await driveTicketToGateway(seeded.taskId, worker)
    expect((await runActionGatewayOnce({ push, pullRequests, now: () => NOW })).ok).toBe(true)

    // 推进远端 main：同时修改 app.ts（冲突）与 UPSTREAM_ONLY.md（scope 外文件）
    await git(seeded.root, 'push', seeded.remote, 'main:main')
    const upstream = await mkdtemp(join(tmpdir(), 'keel-pr-conflict-dirty-'))
    await run('git', ['clone', '--branch', 'main', seeded.remote, upstream])
    await git(upstream, 'config', 'user.name', 'Upstream')
    await git(upstream, 'config', 'user.email', 'upstream@example.test')
    await writeFile(join(upstream, 'app.ts'), 'export const value = 999\n')
    await writeFile(join(upstream, 'UPSTREAM_ONLY.md'), '# upstream only\n')
    await git(upstream, 'add', '-A')
    await git(upstream, 'commit', '-m', 'upstream conflict change')
    const upstreamSha = await git(upstream, 'rev-parse', 'HEAD')
    await git(upstream, 'push', 'origin', 'HEAD:main')

    checks.bySha.set(sha1, [])
    checks.patchBySha.set(sha1, { prMergeable: false, prMergeableState: 'dirty' })
    expect((await runCheckGatewayOnce({ checks, now: () => LATER })).ok).toBe(true)

    // 自动冲突检测回退到 READY/execute
    mode = 'resolve_conflict'
    expect(await tickManagedTicket(worker, seeded.taskId)).toEqual({
      ok: true,
      value: { taskId: seeded.taskId, status: 'READY', stage: 'land' },
    })
    const conflictTask = await getManagedTicket(seeded.taskId)
    expect(conflictTask.ok && conflictTask.value.status).toBe('READY')
    expect(conflictTask.ok && conflictTask.value.current_stage).toBe('execute')

    // 运行 execute -> verify -> review -> land 直到 WAITING_GATEWAY，不触发 SCOPE_VIOLATION
    const sha2 = await driveTicketToGateway(seeded.taskId, worker)
    expect(sha2).not.toBe(sha1)
    const conflictSection = executeContexts
      .at(-1)
      ?.sections.find((s) => s.id === 'merge_sync_conflict')
    expect(conflictSection?.content).toContain(upstreamSha)
    expect(conflictSection?.content).toContain('app.ts')
    expect(conflictSection?.content).toContain('refs/keel/sync-base')

    expect((await runActionGatewayOnce({ push, pullRequests, now: () => LATER })).ok).toBe(true)
    checks.bySha.set(sha2, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'success',
        externalId: 'run-resolved',
        detailsUrl: null,
      },
    ])
    checks.patchBySha.set(sha2, { prMergeable: true, prMergeableState: 'clean' })
    const ready = await runCheckGatewayOnce({ checks, now: () => LATER })
    expect(ready.ok && ready.value?.status).toBe('READY')
  })

  it('CHECK_NOT_TRIGGERED 不触发自动 CI 代码返工 (#351)', async () => {
    const seeded = await setupRepoAndTask()
    const pullRequests = new TrackingPullRequestGateway()
    const checks = new DynamicChecksGateway()
    const push = new GitCliPushGateway(null)
    const worker = makeWorker({ root: seeded.root, baseline: seeded.baseline })

    const sha1 = await driveTicketToGateway(seeded.taskId, worker)
    expect((await runActionGatewayOnce({ push, pullRequests, now: () => NOW })).ok).toBe(true)

    checks.bySha.set(sha1, [])
    checks.patchBySha.set(sha1, { prMergeable: true, prMergeableState: 'clean' })
    await runCheckGatewayOnce({
      checks,
      untriggeredTimeoutMs: 5 * 60_000,
      now: () => '2026-11-11T00:00:10.000Z',
    })
    const notTriggered = await runCheckGatewayOnce({
      checks,
      untriggeredTimeoutMs: 5 * 60_000,
      now: () => '2026-11-11T00:05:10.000Z',
    })
    expect(notTriggered.ok && notTriggered.value?.status).toBe('FAILED')
    expect(notTriggered.ok && notTriggered.value?.error).toContain('CHECK_NOT_TRIGGERED:')
    expect(await recoverFailedPrChecks({ taskId: seeded.taskId })).toEqual({
      ok: true,
      value: { taskId: seeded.taskId, status: 'CHECKING', stage: 'land' },
    })
  })

  async function prepareBehindSync() {
    const seeded = await setupRepoAndTask()
    const push = new GitCliPushGateway(null)
    const pullRequests = new TrackingPullRequestGateway()
    const checks = new DynamicChecksGateway()
    const worker = makeWorker({ root: seeded.root, baseline: seeded.baseline })
    const original = await driveTicketToGateway(seeded.taskId, worker)
    expect((await runActionGatewayOnce({ push, pullRequests, now: () => NOW })).ok).toBe(true)

    await git(seeded.root, 'push', seeded.remote, 'main:main')
    const upstream = join(seeded.base, 'upstream')
    await run('git', ['clone', '--branch', 'main', seeded.remote, upstream])
    await git(upstream, 'config', 'user.name', 'Fixture Maintainer')
    await git(upstream, 'config', 'user.email', 'fixture@example.test')
    await writeFile(join(upstream, 'upstream-only.ts'), 'export const upstream = true\n')
    await git(upstream, 'add', 'upstream-only.ts')
    await git(upstream, 'commit', '-m', 'fix: advance synthetic main')
    const baseSha = await git(upstream, 'rev-parse', 'HEAD')
    await git(upstream, 'push', 'origin', 'HEAD:main')

    checks.patchBySha.set(original, { baseSha, prMergeable: true, prMergeableState: 'behind' })
    const first = await runCheckGatewayOnce({
      checks,
      behindUntriggeredTimeoutMs: 1_000,
      now: () => '2026-11-11T00:00:10.000Z',
    })
    expect(first.ok && first.value?.status).toBe('CHECKING')
    const second = await runCheckGatewayOnce({
      checks,
      behindUntriggeredTimeoutMs: 1_000,
      now: () => '2026-11-11T00:00:40.000Z',
    })
    expect(second.ok && second.value?.error).toContain('CHECK_NOT_TRIGGERED')
    const task = await getManagedTicket(seeded.taskId)
    if (!task.ok) throw new Error(task.error.detail)
    return { ...seeded, baseSha, original, checks, worktreePath: task.value.worktree_path }
  }

  async function syncBeforeCompetingTicketLock(taskId: string) {
    let signalBusy: () => void = () => undefined
    let rejectBusy: (error: unknown) => void = () => undefined
    const busyTicket = new Promise<void>((resolve, reject) => {
      signalBusy = resolve
      rejectBusy = reject
    })
    let release: () => void = () => undefined
    const releaseTicket = new Promise<void>((resolve) => {
      release = resolve
    })
    let held: Promise<void> | undefined
    try {
      const interrupted = await recoverFailedPrChecks({
        taskId,
        now: () => LATER,
        syncBranch: async (input) => {
          const synced = await syncTicketBranchWithBase(input)
          expect(synced.ok && synced.value.status).toBe('synced')
          held = asOwnerTx(async (c) => {
            await c.query('SELECT id FROM managed_ticket_task WHERE id=$1 FOR UPDATE', [taskId])
            signalBusy()
            await releaseTicket
          })
          void held.catch(rejectBusy)
          await busyTicket
          return synced
        },
      })
      expect(interrupted.ok ? interrupted : interrupted.error.detail).toMatch(
        'could not obtain lock',
      )
    } finally {
      release()
      await held
    }
  }

  it('behind 同步已完成但结算行锁暂忙时，只接回同一纯合并到 verify，不重做提交或推送', async () => {
    const seeded = await prepareBehindSync()
    await syncBeforeCompetingTicketLock(seeded.taskId)
    const newHeadSha = await git(seeded.worktreePath, 'rev-parse', 'HEAD')
    expect(newHeadSha).not.toBe(seeded.original)
    const before = await getManagedTicket(seeded.taskId)
    expect(before.ok && before.value.status).toBe('PR_CHECKS_FAILED')

    let syncCalls = 0
    expect(
      await recoverFailedPrChecks({
        taskId: seeded.taskId,
        now: () => LATER,
        syncBranch: async (input) => {
          syncCalls += 1
          return syncTicketBranchWithBase(input)
        },
      }),
    ).toEqual(ok({ taskId: seeded.taskId, status: 'READY', stage: 'land' }))
    expect(syncCalls).toBe(0)
    expect(await recoverFailedPrChecks({ taskId: seeded.taskId, now: () => LATER })).toEqual(
      ok(null),
    )
    const after = await getManagedTicket(seeded.taskId)
    expect(after.ok && after.value).toMatchObject({
      status: 'READY',
      current_stage: 'verify',
      rework_count: 0,
      handoff: {
        head_sha: newHeadSha,
        merge_sync: {
          base_sha: seeded.baseSha,
          previous_head_sha: seeded.original,
          synced_head_sha: newHeadSha,
        },
      },
    })
    const event = await asRole('keel_control', (c) =>
      c.query(
        `SELECT type,payload->>'reason' AS reason FROM managed_ticket_event
         WHERE task_id=$1 AND type IN ('ManagedCheckBranchSyncPlanned',
                                      'ManagedBranchSyncReverifyRequested','ManagedCiReworkRequested')
         ORDER BY seq`,
        [seeded.taskId],
      ),
    )
    expect(event.rows).toEqual([
      { type: 'ManagedCheckBranchSyncPlanned', reason: null },
      { type: 'ManagedBranchSyncReverifyRequested', reason: 'behind_checks_synced' },
    ])
    expect(await git(seeded.worktreePath, 'rev-parse', 'HEAD')).toBe(newHeadSha)
    expect(await git(seeded.remote, 'rev-parse', 'refs/heads/ai/ci-rework')).toBe(seeded.original)
  })

  it('behind 原工单提交未移动且新代次仍获授权时，先重绑检查再同步重验', async () => {
    const seeded = await prepareBehindSync()
    const readPermit = async () =>
      (
        await asRole('keel_control', (c) =>
          c.query<{ permit_id: string; task_control_generation: number }>(
            `SELECT ct.permit_id, p.task_control_generation FROM managed_check_target ct
             JOIN managed_execution_permit p ON p.id=ct.permit_id WHERE ct.task_id=$1`,
            [seeded.taskId],
          ),
        )
      ).rows[0]
    const previous = await readPermit()
    if (previous === undefined) throw new Error('fixture check permit missing')
    await asOwner((c) =>
      c.query(
        'UPDATE managed_ticket_task SET control_generation=control_generation+1 WHERE id=$1',
        [seeded.taskId],
      ),
    )
    const rebound = await recoverFailedPrChecks({ taskId: seeded.taskId, now: () => LATER })
    expect(rebound).toEqual(ok({ taskId: seeded.taskId, status: 'CHECKING', stage: 'land' }))
    const permit = await readPermit()
    expect(permit?.permit_id).not.toBe(previous.permit_id)
    expect(Number(permit?.task_control_generation)).toBe(
      Number(previous.task_control_generation) + 1,
    )
    expect(await git(seeded.worktreePath, 'rev-parse', 'HEAD')).toBe(seeded.original)

    const now = () => '2026-11-11T00:01:40.000Z'
    const behind = await runCheckGatewayOnce({
      checks: seeded.checks,
      behindUntriggeredTimeoutMs: 1_000,
      now,
    })
    expect(behind.ok && behind.value?.error).toContain('CHECK_NOT_TRIGGERED')
    expect(await recoverFailedPrChecks({ taskId: seeded.taskId, now })).toEqual(
      ok({ taskId: seeded.taskId, status: 'READY', stage: 'land' }),
    )
    const task = await getManagedTicket(seeded.taskId)
    expect(task.ok && task.value).toMatchObject({ current_stage: 'verify', rework_count: 0 })
    expect(await git(seeded.remote, 'rev-parse', 'refs/heads/ai/ci-rework')).toBe(seeded.original)
  })

  it.each(['并发改动了合并树', '撤回原授权', '控制代次已变化', '缺少计划'] as const)(
    'behind 同步拒绝接回%s',
    async (condition) => {
      const seeded = await prepareBehindSync()
      if (condition === '缺少计划') {
        const independentSync = await syncTicketBranchWithBase({
          worktreePath: seeded.worktreePath,
          remoteUrl: seeded.remoteUrl,
          headBranch: 'ai/ci-rework',
          baseBranch: 'main',
        })
        expect(independentSync.ok && independentSync.value.status).toBe('synced')
      } else {
        await syncBeforeCompetingTicketLock(seeded.taskId)
        if (condition === '并发改动了合并树') {
          await writeFile(join(seeded.worktreePath, 'other.ts'), 'export const unrelated = true\n')
          await git(seeded.worktreePath, 'add', 'other.ts')
          await git(seeded.worktreePath, 'commit', '--amend', '--no-edit')
        } else if (condition === '控制代次已变化') {
          await asOwner((c) =>
            c.query(
              'UPDATE managed_ticket_task SET control_generation=control_generation+1 WHERE id=$1',
              [seeded.taskId],
            ),
          )
        } else {
          const [policy] = await listDelegationPolicies(seeded.repoId)
          if (policy === undefined) throw new Error('fixture policy missing')
          await revokeDelegationPolicy(policy.id, 'owner-test', 'fixture revoke', LATER)
        }
      }
      const before = await git(seeded.worktreePath, 'rev-parse', 'HEAD')
      const retry = await recoverFailedPrChecks({ taskId: seeded.taskId, now: () => LATER })
      expect(retry.ok).toBe(false)
      const task = await getManagedTicket(seeded.taskId)
      expect(task.ok && task.value.status).toBe('PR_CHECKS_FAILED')
      expect(await git(seeded.worktreePath, 'rev-parse', 'HEAD')).toBe(before)
      expect(await git(seeded.remote, 'rev-parse', 'refs/heads/ai/ci-rework')).toBe(seeded.original)
    },
  )

  it('high_autonomy 下远端 CI 有新进展可跨过 2 次上限交付 PR_READY；同指纹重复故障与撤权立即停机 (#507)', async () => {
    // 1. 正例：3 个失败 check 逐轮修复递减（3 -> 2 -> 1 -> 0），第 4 次推送后绿灯 PR_READY
    {
      const seeded = await setupRepoAndTask()
      await asOwner((c) =>
        c.query(
          `UPDATE repo SET autonomy_preset='high_autonomy', default_scope_paths='["app.ts"]'::jsonb WHERE id=$1`,
          [seeded.repoId],
        ),
      )
      const pullRequests = new TrackingPullRequestGateway()
      const checks = new DynamicChecksGateway()
      const push = new GitCliPushGateway(null)
      const worker = makeWorker({ root: seeded.root, baseline: seeded.baseline })

      const setFailedChecks = (sha: string, round: number) => {
        const names = ['ci/test', 'ci/lint', 'ci/unit'] as const
        if (round > 3) {
          checks.bySha.set(
            sha,
            names.map((name) => ({
              name,
              source: 'check_run' as const,
              conclusion: 'success',
              externalId: `run-${sha.slice(0, 6)}-${name}`,
              detailsUrl: null,
            })),
          )
          return
        }
        // round 1..3 每轮暴露不同的根因故障（非仅 SHA/耗时抖动）
        const failureMessages: Record<number, string> = {
          1: 'ESLint error: unused export in app.ts',
          2: 'TypeScript TS2322: missing return type on handler',
          3: 'Integration test timeout asserting /health response schema',
        }
        const failCount = 4 - round
        checks.bySha.set(
          sha,
          names.map((name, idx) => ({
            name,
            source: 'check_run' as const,
            conclusion: idx < failCount ? 'failure' : 'success',
            externalId: `run-${sha.slice(0, 6)}-${name}`,
            detailsUrl: null,
            ...(idx < failCount
              ? { failureSummary: `${name}: ${failureMessages[round] ?? `step-${round}`}` }
              : {}),
          })),
        )
      }

      let currentSha = await driveTicketToGateway(seeded.taskId, worker)
      for (let round = 1; round <= 3; round += 1) {
        const stepNow = `2026-11-11T00:1${round}:00.000Z`
        const stepLater = `2026-11-11T00:1${round}:30.000Z`
        setFailedChecks(currentSha, round)
        expect((await runActionGatewayOnce({ push, pullRequests, now: () => stepNow })).ok).toBe(
          true,
        )
        const checked = await runCheckGatewayOnce({ checks, now: () => stepLater })
        expect(checked.ok && checked.value?.status).toBe('FAILED')
        const reworked = await recoverFailedPrChecks({
          taskId: seeded.taskId,
          now: () => stepLater,
        })
        expect(reworked).toEqual({
          ok: true,
          value: { taskId: seeded.taskId, status: 'READY', stage: 'land' },
        })
        currentSha = await driveTicketToGateway(seeded.taskId, worker)
      }

      // 第 4 次推送全绿 -> PR_READY（累计 3 轮 CI 返工 > 默认 2）
      setFailedChecks(currentSha, 4)
      expect(
        (await runActionGatewayOnce({ push, pullRequests, now: () => '2026-11-11T00:20:00.000Z' }))
          .ok,
      ).toBe(true)
      const finalCheck = await runCheckGatewayOnce({
        checks,
        now: () => '2026-11-11T00:20:30.000Z',
      })
      expect(finalCheck.ok && finalCheck.value?.status).toBe('READY')
      const doneTask = await getManagedTicket(seeded.taskId)
      expect(doneTask.ok && doneTask.value.status).toBe('PR_READY')
    }

    // 2. 负例 A：相同归一化 CI 故障（仅运行时间戳、run id 与耗时变动）-> 第 2 轮立即 PAUSED(CI_REWORK_LIMIT) 不空转
    {
      const seeded = await setupRepoAndTask()
      await asOwner((c) =>
        c.query(
          `UPDATE repo SET autonomy_preset='high_autonomy', default_scope_paths='["app.ts"]'::jsonb WHERE id=$1`,
          [seeded.repoId],
        ),
      )
      const pullRequests = new TrackingPullRequestGateway()
      const checks = new DynamicChecksGateway()
      const push = new GitCliPushGateway(null)
      const worker = makeWorker({ root: seeded.root, baseline: seeded.baseline })

      const sha1 = await driveTicketToGateway(seeded.taskId, worker)
      checks.bySha.set(sha1, [
        {
          name: 'ci/test',
          source: 'check_run',
          conclusion: 'failure',
          externalId: 'run-100',
          detailsUrl: 'https://github.com/acme/widget/runs/100',
          failureSummary: 'AssertionError in test_calc at 2026-12-12T01:00:00.000Z (42ms) run 100',
        },
      ])
      expect((await runActionGatewayOnce({ push, pullRequests, now: () => NOW })).ok).toBe(true)
      expect((await runCheckGatewayOnce({ checks, now: () => LATER })).ok).toBe(true)
      const firstRework = await recoverFailedPrChecks({ taskId: seeded.taskId, now: () => LATER })
      expect(firstRework.ok && firstRework.value?.status).toBe('READY')

      const sha2 = await driveTicketToGateway(seeded.taskId, worker)
      checks.bySha.set(sha2, [
        {
          name: 'ci/test',
          source: 'check_run',
          conclusion: 'failure',
          externalId: 'run-209',
          detailsUrl: 'https://github.com/acme/widget/runs/209',
          failureSummary: 'AssertionError in test_calc at 2026-12-12T01:09:12.000Z (185ms) run 209',
        },
      ])
      expect(
        (await runActionGatewayOnce({ push, pullRequests, now: () => '2026-11-11T00:02:00.000Z' }))
          .ok,
      ).toBe(true)
      expect(
        (await runCheckGatewayOnce({ checks, now: () => '2026-11-11T00:03:00.000Z' })).ok,
      ).toBe(true)
      const repeatedStop = await recoverFailedPrChecks({
        taskId: seeded.taskId,
        now: () => '2026-11-11T00:03:00.000Z',
      })
      expect(repeatedStop.ok && repeatedStop.value?.status).toBe('PAUSED')
      const stopped = await getManagedTicket(seeded.taskId)
      expect(stopped.ok && stopped.value.last_error).toContain('CI_REWORK_LIMIT')
    }

    // 3. 负例 B：策略被撤销后立即阻断 CI 自动返工
    {
      const seeded = await setupRepoAndTask()
      await asOwner((c) =>
        c.query(
          `UPDATE repo SET autonomy_preset='high_autonomy', default_scope_paths='["app.ts"]'::jsonb WHERE id=$1`,
          [seeded.repoId],
        ),
      )
      const pullRequests = new TrackingPullRequestGateway()
      const checks = new DynamicChecksGateway()
      const push = new GitCliPushGateway(null)
      const worker = makeWorker({ root: seeded.root, baseline: seeded.baseline })

      const sha1 = await driveTicketToGateway(seeded.taskId, worker)
      checks.bySha.set(sha1, [
        {
          name: 'ci/test',
          source: 'check_run',
          conclusion: 'failure',
          externalId: 'run-revoked',
          detailsUrl: null,
          failureSummary: 'failing test before revocation',
        },
      ])
      expect((await runActionGatewayOnce({ push, pullRequests, now: () => NOW })).ok).toBe(true)
      expect((await runCheckGatewayOnce({ checks, now: () => LATER })).ok).toBe(true)

      const policies = await listDelegationPolicies(seeded.repoId)
      const policy = policies[0]
      if (!policy) throw new Error('missing policy')
      await revokeDelegationPolicy(policy.id, 'owner-test', 'revoke before ci rework', LATER)

      const revokedRes = await recoverFailedPrChecks({ taskId: seeded.taskId, now: () => LATER })
      expect(revokedRes.ok && revokedRes.value?.status).toBe('PAUSED')
      const stopped = await getManagedTicket(seeded.taskId)
      expect(stopped.ok && stopped.value.last_error).toContain('撤销')
      expect(stopped.ok ? stopped.value.handoff : null).toMatchObject({
        ci_rework_blocked: { reason: 'PERMISSION_DENIED' },
      })
    }
  }, 60_000)

  // 4. #594 配对新事实与预算唤醒消费者：
  //    4a) ci_rework_blocked(OWNER_BUDGET_EXHAUSTED) 在调高所有者预算后自动唤醒重返 PR_CHECKS_FAILED -> execute(READY)；
  it('#594 ci_rework_blocked(OWNER_BUDGET_EXHAUSTED) 在调高所有者预算后自动唤醒恢复', async () => {
    {
      const seeded = await setupRepoAndTask()
      await asOwner((c) =>
        c.query(
          `UPDATE repo SET autonomy_preset='high_autonomy', default_scope_paths='["app.ts"]'::jsonb WHERE id=$1`,
          [seeded.repoId],
        ),
      )
      const pullRequests = new TrackingPullRequestGateway()
      const checks = new DynamicChecksGateway()
      const push = new GitCliPushGateway(null)
      const worker = makeWorker({ root: seeded.root, baseline: seeded.baseline })

      const sha1 = await driveTicketToGateway(seeded.taskId, worker)
      checks.bySha.set(sha1, [
        {
          name: 'ci/test',
          source: 'check_run',
          conclusion: 'failure',
          externalId: 'run-budget-1',
          detailsUrl: null,
          failureSummary: 'budget limit failure 1',
        },
      ])
      expect((await runActionGatewayOnce({ push, pullRequests, now: () => NOW })).ok).toBe(true)
      expect((await runCheckGatewayOnce({ checks, now: () => LATER })).ok).toBe(true)
      const cap1 = await publishHighAutonomyPolicy({
        projectId: seeded.repoId,
        owner: 'owner-test',
        now: LATER,
        maxAttempts: 1,
      })
      if (!cap1.ok) throw cap1.error
      const pausedBudget = await recoverFailedPrChecks({ taskId: seeded.taskId, now: () => LATER })
      expect(pausedBudget).toMatchObject({ ok: true, value: { status: 'PAUSED' } })
      const pausedTask = await getManagedTicket(seeded.taskId)
      expect(pausedTask).toMatchObject({
        ok: true,
        value: {
          status: 'PAUSED',
          handoff: {
            ci_rework_blocked: { reason: 'OWNER_BUDGET_EXHAUSTED' },
          },
        },
      })
      expect(
        pausedTask.ok
          ? (
              pausedTask.value.handoff as {
                supervision?: { non_business_exit?: unknown }
              }
            )?.supervision?.non_business_exit
          : undefined,
      ).toBeUndefined()

      const cap5 = await publishHighAutonomyPolicy({
        projectId: seeded.repoId,
        owner: 'owner-test',
        now: '2026-11-11T00:02:00.000Z',
        maxAttempts: 5,
      })
      if (!cap5.ok) throw cap5.error
      const wokeCi = await tickTianwenSupervisor(
        { now: () => '2026-11-11T00:02:00.000Z' },
        { taskId: seeded.taskId },
      )
      expect(wokeCi).toMatchObject({
        ok: true,
        value: { taskId: seeded.taskId, action: 'owner_budget_ci_rework_resumed', status: 'READY' },
      })
      expect(await getManagedTicket(seeded.taskId)).toMatchObject({
        ok: true,
        value: { status: 'READY', current_stage: 'execute' },
      })
    }
  }, 60_000)

  //    4b) CI_REWORK_LIMIT(no_feasible_path) 若后续出现有效新 head 则恢复 READY，否则按有界终态 FAILED 退出。
  it('#594 CI_REWORK_LIMIT(no_feasible_path) 遇新 head 恢复 READY，无新进展按有界终态 FAILED 退出', async () => {
    {
      const seeded = await setupRepoAndTask()
      await asOwner((c) =>
        c.query(
          `UPDATE repo SET autonomy_preset='high_autonomy', default_scope_paths='["app.ts"]'::jsonb WHERE id=$1`,
          [seeded.repoId],
        ),
      )
      const pullRequests = new TrackingPullRequestGateway()
      const checks = new DynamicChecksGateway()
      const push = new GitCliPushGateway(null)
      const worker = makeWorker({ root: seeded.root, baseline: seeded.baseline, ciReworkLimit: 0 })
      const sha = await driveTicketToGateway(seeded.taskId, worker)
      checks.bySha.set(sha, [
        {
          name: 'ci/test',
          source: 'check_run',
          conclusion: 'failure',
          externalId: 'run-no-path',
          detailsUrl: null,
          failureSummary: 'direct ci limit hit',
        },
      ])
      expect((await runActionGatewayOnce({ push, pullRequests, now: () => NOW })).ok).toBe(true)
      expect((await runCheckGatewayOnce({ checks, now: () => LATER })).ok).toBe(true)
      const pausedNoPath = await recoverFailedPrChecks({
        taskId: seeded.taskId,
        ciReworkLimit: 0,
        now: () => LATER,
      })
      expect(pausedNoPath).toMatchObject({ ok: true, value: { status: 'PAUSED' } })

      // 4b-1: 远端 PR 推进到受信任新提交 sha2 -> 消费新事实恢复 READY(verify)，不误杀 FAILED
      const taskSnap = await getManagedTicket(seeded.taskId)
      if (!taskSnap.ok) throw taskSnap.error
      await writeFile(join(seeded.root, 'app.ts'), 'export const value = 999\n')
      await git(seeded.root, 'add', '-A')
      await git(seeded.root, 'commit', '-m', 'fix: trusted follow-up head')
      const sha2 = await git(seeded.root, 'rev-parse', 'HEAD')
      await git(seeded.root, 'push', seeded.remote, `${seeded.baseline}:refs/heads/main`)
      await git(seeded.root, 'push', seeded.remote, 'HEAD:refs/heads/ai/ci-rework')
      await git(seeded.root, 'reset', '--hard', sha)
      const prStates: PullRequestStateGateway = {
        async getPullRequest(input) {
          return ok({
            number: input.number,
            url: `https://github.com/acme/widget/pull/${input.number}`,
            state: 'open',
            merged: false,
            mergedAt: null,
            mergeSha: null,
            closedAt: null,
            headSha: sha2,
            baseSha: seeded.baseline,
            headBranch: 'ai/ci-rework',
            baseBranch: 'main',
            mergeable: true,
            mergeableState: 'clean',
          })
        },
        async listPullRequestFiles() {
          return ok([{ filename: 'app.ts', previousFilename: null }])
        },
        async inspectCommit(input) {
          return ok({
            sha: input.sha,
            authorLogin: 'owner-test',
            committerLogin: 'owner-test',
            authorName: 'Keel Test',
            authorEmail: 'keel@example.test',
            authorAssociation: 'OWNER',
            permission: 'admin',
            verified: true,
            parentShas: [sha],
          })
        },
      }
      const recoveredNewHead = await tickTianwenSupervisor(
        { pullRequestStates: prStates, now: () => '2026-11-11T00:05:00.000Z' },
        { taskId: seeded.taskId },
      )
      expect(
        recoveredNewHead.ok
          ? {
              taskId: recoveredNewHead.value?.taskId,
              action: recoveredNewHead.value?.action,
              status: recoveredNewHead.value?.status,
              detail: recoveredNewHead.value?.detail,
            }
          : recoveredNewHead,
      ).toEqual({
        taskId: seeded.taskId,
        action: 'recover_ci_no_path_new_head',
        status: 'READY',
        detail: expect.any(String),
      })
      expect(await getManagedTicket(seeded.taskId)).toMatchObject({
        ok: true,
        value: { status: 'READY', current_stage: 'verify' },
      })

      // 4b-2: 对照负例——无任何新事实（远端仍停留在旧 sha）时按有界终态 FAILED 退出
      const seededStale = await setupRepoAndTask()
      await asOwner((c) =>
        c.query(`UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1`, [
          seededStale.repoId,
        ]),
      )
      const pullRequestsStale = new TrackingPullRequestGateway()
      const checksStale = new DynamicChecksGateway()
      const pushStale = new GitCliPushGateway(null)
      const workerStale = makeWorker({
        root: seededStale.root,
        baseline: seededStale.baseline,
        ciReworkLimit: 0,
      })
      const shaStale = await driveTicketToGateway(seededStale.taskId, workerStale)
      await git(
        seededStale.root,
        'push',
        seededStale.remote,
        `${seededStale.baseline}:refs/heads/main`,
      )
      checksStale.bySha.set(shaStale, [
        {
          name: 'ci/test',
          source: 'check_run',
          conclusion: 'failure',
          externalId: 'run-stale-no-path',
          detailsUrl: null,
          failureSummary: 'direct ci limit stale',
        },
      ])
      expect(
        (
          await runActionGatewayOnce({
            push: pushStale,
            pullRequests: pullRequestsStale,
            now: () => NOW,
          })
        ).ok,
      ).toBe(true)
      expect((await runCheckGatewayOnce({ checks: checksStale, now: () => LATER })).ok).toBe(true)
      expect(
        await recoverFailedPrChecks({
          taskId: seededStale.taskId,
          ciReworkLimit: 0,
          now: () => LATER,
        }),
      ).toMatchObject({ ok: true, value: { status: 'PAUSED' } })
      const terminalNoPath = await tickTianwenSupervisor(
        {
          pullRequestStates: {
            ...prStates,
            async getPullRequest(input) {
              const base = await prStates.getPullRequest(input)
              return base.ok ? ok({ ...base.value, headSha: shaStale }) : base
            },
          },
          now: () => '2026-11-11T00:05:00.000Z',
        },
        { taskId: seededStale.taskId },
      )
      expect(terminalNoPath).toMatchObject({
        ok: true,
        value: { taskId: seededStale.taskId, action: 'non_business_exit_failed', status: 'FAILED' },
      })
    }
  }, 60_000)

  it('#594 CI_REWORK_LIMIT 远端探测窗口内人工暂停不被覆盖', async () => {
    const seededRace = await setupRepoAndTask()
    await asOwner((c) =>
      c.query(
        `UPDATE repo SET autonomy_preset='high_autonomy', default_scope_paths='["app.ts"]'::jsonb WHERE id=$1`,
        [seededRace.repoId],
      ),
    )
    const pullRequests = new TrackingPullRequestGateway()
    const checks = new DynamicChecksGateway()
    const push = new GitCliPushGateway(null)
    const worker = makeWorker({
      root: seededRace.root,
      baseline: seededRace.baseline,
      ciReworkLimit: 0,
    })
    const sha1 = await driveTicketToGateway(seededRace.taskId, worker)
    checks.bySha.set(sha1, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'failure',
        externalId: 'run-race-no-path',
        detailsUrl: null,
        failureSummary: 'direct ci limit race',
      },
    ])
    expect((await runActionGatewayOnce({ push, pullRequests, now: () => NOW })).ok).toBe(true)
    expect((await runCheckGatewayOnce({ checks, now: () => LATER })).ok).toBe(true)
    expect(
      await recoverFailedPrChecks({
        taskId: seededRace.taskId,
        ciReworkLimit: 0,
        now: () => LATER,
      }),
    ).toMatchObject({ ok: true, value: { status: 'PAUSED' } })

    await writeFile(join(seededRace.root, 'app.ts'), 'export const value = 777\n')
    await git(seededRace.root, 'add', '-A')
    await git(seededRace.root, 'commit', '-m', 'fix: remote commit during manual pause race')
    const sha2 = await git(seededRace.root, 'rev-parse', 'HEAD')
    await git(seededRace.root, 'push', seededRace.remote, `${seededRace.baseline}:refs/heads/main`)
    await git(seededRace.root, 'push', seededRace.remote, 'HEAD:refs/heads/ai/ci-rework')
    await git(seededRace.root, 'reset', '--hard', sha1)

    let pausedDuringPoll = false
    const racePrStates: PullRequestStateGateway = {
      async getPullRequest(input) {
        if (!pausedDuringPoll) {
          pausedDuringPoll = true
          const paused = await pauseManagedTicket(
            seededRace.taskId,
            'operator paused during poll',
            '2026-11-11T00:05:00.000Z',
          )
          if (!paused.ok) throw paused.error
        }
        return ok({
          number: input.number,
          url: `https://github.com/acme/widget/pull/${input.number}`,
          state: 'open',
          merged: false,
          mergedAt: null,
          mergeSha: null,
          closedAt: null,
          headSha: sha2,
          baseSha: seededRace.baseline,
          headBranch: 'ai/ci-rework',
          baseBranch: 'main',
          mergeable: true,
          mergeableState: 'clean',
        })
      },
      async listPullRequestFiles() {
        return ok([{ filename: 'app.ts', previousFilename: null }])
      },
      async inspectCommit(input) {
        return ok({
          sha: input.sha,
          authorLogin: 'owner-test',
          committerLogin: 'owner-test',
          authorName: 'Keel Test',
          authorEmail: 'keel@example.test',
          authorAssociation: 'OWNER',
          permission: 'admin',
          verified: true,
          parentShas: [sha1],
        })
      },
    }

    const tickRes = await tickTianwenSupervisor(
      { pullRequestStates: racePrStates, now: () => '2026-11-11T00:05:00.000Z' },
      { taskId: seededRace.taskId },
    )
    expect(tickRes).toEqual({ ok: true, value: null })
    expect(await getManagedTicket(seededRace.taskId)).toMatchObject({
      ok: true,
      value: {
        status: 'PAUSED',
        last_error: expect.stringContaining('operator paused during poll'),
      },
    })
  }, 60_000)
})
