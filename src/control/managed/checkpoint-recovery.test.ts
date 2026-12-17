import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerRepoMain } from '../../cli/register-repo.js'
import { makeError } from '../../contracts/errors.js'
import type { ManagedTicketDecisionRunner } from '../../contracts/managed.js'
import { ZERO_USAGE } from '../../contracts/types.js'
import { CLAUDE_TOOL_INVENTORY_2_1_314 } from '../../execution/adapters/claude-code.js'
import { asOwner, closePool } from '../../fact/db.js'
import type { JstackRoutePackage } from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { fixtureTicketPackage } from '../../test-support/ticket-test-utils.js'
import { getRepoBinding } from './action-store.js'
import {
  defaultTechnicalDecisionExpiresAt,
  openDecisionRequestForTicket,
} from './decision-store.js'
import {
  computeFactEpochTag,
  evaluateHumanReevalTrigger,
  type HumanEscalationReevalState,
} from './escalation-policy.js'
import { applyManagedRecovery, diagnoseManagedRecovery } from './recovery-diagnosis.js'
import { routePackageDigest } from './route-protocol.js'
import { loadEscalationContextInTx } from './supervisor-human-reeval.js'
import { resetSupervisorScanCursor, tickTianwenSupervisor } from './tianwen-supervisor.js'
import { adoptManagedTicketCommitInTx } from './ticket-resume.js'
import {
  buildExecuteWorktreeCheckpoint,
  extractExecuteCheckpoint,
  verifyWorktreeCommitProvenance,
} from './ticket-rework.js'
import {
  createManagedTicketTask,
  getManagedTicket,
  type ManagedTicketWorker,
  tickManagedTicket,
} from './ticket-runtime.js'
import { workflowNodeForTicketInTx } from './ticket-scope.js'
import {
  expectedInputCommit,
  listManagedTicketStages,
  listManagedTicketStagesInTx,
} from './ticket-store.js'
import { diffDigest, inspectTicketWorktree } from './ticket-workspace.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 30_000 })

const run = promisify(execFile)
const NOW = '2026-12-08T12:00:00.000Z'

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
  return { remote, remoteUrl, root, worktreeRoot }
}

async function setupHighAutonomyRepo(fixture: Awaited<ReturnType<typeof initGitFixture>>) {
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  process.exitCode = undefined
  try {
    await registerRepoMain([
      fixture.remoteUrl,
      '--local-path',
      fixture.root,
      '--autonomy-preset',
      'high-autonomy',
      '--owner',
      'owner-alice',
      '--confirm',
    ])
  } finally {
    process.exitCode = undefined
    vi.restoreAllMocks()
  }
  const repo = (
    await asOwner((c) =>
      c.query<{ id: string }>('SELECT id FROM repo WHERE remote_url=$1', [fixture.remoteUrl]),
    )
  ).rows[0]
  if (repo === undefined) throw new Error('repo registration failed')
  return repo.id
}

async function createWorkflowTask(input: {
  readonly baseDir: string
  readonly repoId: string
  readonly worktreeRoot: string
  readonly title: string
  readonly scopePaths?: readonly string[]
}): Promise<{ readonly workflowId: string; readonly taskId: string }> {
  const pkg = fixtureRoutePackage({
    completionTarget: 'branch_ready',
  }) as unknown as JstackRoutePackage
  pkg.obligations.author_turn.receipt_policy = 'strict'
  pkg.content_digest = routePackageDigest(pkg)
  const pkgPath = join(input.baseDir, `route-package-${randomUUID()}.json`)
  await writeFile(pkgPath, JSON.stringify(pkg))

  const basePlan = fixtureRoutePlan('XS', 1)
  const firstTicket = basePlan.tickets[0]
  if (firstTicket === undefined) throw new Error('missing fixture ticket')
  const scopes = [...(input.scopePaths ?? ['src'])]
  const plan = {
    ...basePlan,
    tickets: [{ ...firstTicket, title: input.title, scope_paths: scopes }],
  }

  const created = await createManagedWorkflow(input.repoId, pkgPath, input.title, {
    scopePaths: scopes,
    worktreeRoot: input.worktreeRoot,
  })
  if (!created.ok) throw new Error(created.error.detail)
  const workflowId = created.value

  const routeOnlyWorker: ManagedWorkflowWorker = {
    harness: 'claude-code',
    toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
    verifyTimeoutMs: 5_000,
    maxRunMs: 15_000,
    plan: async () => ({ ok: true, value: { usage: ZERO_USAGE, output: plan } }),
    run: async () => {
      throw new Error('unexpected stage run during route')
    },
  }
  const tick1 = await tickManagedWorkflow(routeOnlyWorker, workflowId, { inlineTicket: false })
  if (!tick1.ok) throw new Error(tick1.error.detail)
  const tick2 = await tickManagedWorkflow(routeOnlyWorker, workflowId, { inlineTicket: false })
  if (!tick2.ok) throw new Error(tick2.error.detail)
  const taskRow = (
    await asOwner((c) =>
      c.query<{ id: string }>(
        'SELECT ticket_task_id AS id FROM managed_workflow_node WHERE workflow_id=$1 LIMIT 1',
        [workflowId],
      ),
    )
  ).rows[0]
  if (taskRow === undefined) throw new Error('missing taskId')
  return { workflowId, taskId: taskRow.id }
}

beforeEach(async () => {
  resetSupervisorScanCursor()
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

describe('execute checkpoint decoupling, stale decision recheck, and controlled recovery (#397)', () => {
  it.each([0, 2, 3, 12])('已恢复 %i 次仍可核验干净提交并交付', async (count) => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-cp-recover-'))
    const fixture = await initGitFixture(dir)
    const repoId = await setupHighAutonomyRepo(fixture)
    const { taskId } = await createWorkflowTask({
      baseDir: dir,
      repoId,
      worktreeRoot: fixture.worktreeRoot,
      title: 'execute 回执损坏 checkpoint 自动恢复',
    })

    if (count > 0) {
      await asOwner((c) =>
        c.query(
          "UPDATE managed_ticket_task SET handoff = COALESCE(handoff, '{}'::jsonb) || $2::jsonb WHERE id=$1",
          [taskId, JSON.stringify({ protocol_recovery: { count, limit: 3 } })],
        ),
      )
    }
    let executeCalls = 0
    const badExecuteWorker: ManagedTicketWorker = {
      harness: 'claude-code',
      toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
      run: async (input) => {
        if (input.stage !== 'execute') {
          throw new Error(`unexpected stage ${input.stage}`)
        }
        executeCalls += 1
        await writeFile(join(input.workspace_path, 'src', 'index.ts'), 'export const value = 42\n')
        await git(input.workspace_path, 'add', '-A')
        await git(
          input.workspace_path,
          '-c',
          'user.name=Keel Managed Executor',
          '-c',
          'user.email=keel-managed@local',
          'commit',
          '-m',
          'feat: valid scoped execute change',
        )
        // 返回含无效 JSON 的协议故障（无法通过表层修饰修复）
        return {
          ok: false,
          error: makeError('PROTOCOL_ERROR', 'worker disconnected before valid receipt'),
          usage: ZERO_USAGE,
        }
      },
    }

    const firstTick = await tickManagedTicket(badExecuteWorker, taskId)
    expect(firstTick.ok).toBe(true)
    if (!firstTick.ok || firstTick.value === null) throw new Error('expected tick result')
    expect(firstTick.value.status).toBe('READY')
    expect(firstTick.value.stage).toBe('execute')

    const stagesAfterFail = await listManagedTicketStages(taskId)
    const failedExecute = stagesAfterFail.find(
      (s) => s.stage === 'execute' && s.status === 'FAILED',
    )
    expect(failedExecute).toBeDefined()
    expect(failedExecute?.output_commit).toBeNull()

    const taskAfterFail = await getManagedTicket(taskId)
    expect(taskAfterFail.ok).toBe(true)
    if (!taskAfterFail.ok) throw new Error('missing task')
    const checkpoint = extractExecuteCheckpoint(taskAfterFail.value, stagesAfterFail)
    if (checkpoint === null || checkpoint.pin_ref === null) {
      throw new Error('expected checkpoint with pin_ref')
    }
    expect(checkpoint.commit_count).toBe(1)
    expect(checkpoint.pin_ref).toMatch(/^refs\/keel\/checkpoints\//)
    const pinnedSha = await git(taskAfterFail.value.worktree_path, 'rev-parse', checkpoint.pin_ref)
    expect(pinnedSha).toBe(checkpoint.head_commit)

    // 下一次 execute tick 应直接识别已验证 checkpoint，无需再次执行模型即可推进，且 rework_count=0
    const followWorker: ManagedTicketWorker = {
      harness: 'claude-code',
      toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
      run: async (input) => {
        if (input.stage === 'execute') {
          executeCalls += 1
          return {
            ok: true,
            value: {
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                // 同时验证超长单行 claim 修饰容错
                claim: `${'fixed '.repeat(40)}\nextra line`,
                summary: 'execute checkpoint confirmed',
                commit: checkpoint.head_commit,
                worktree_head: checkpoint.head_commit,
              },
            },
          }
        }
        const head = await git(input.workspace_path, 'rev-parse', 'HEAD')
        if (input.stage === 'verify') {
          return {
            ok: true,
            value: {
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'verify ok',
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
        if (input.stage === 'review') {
          const digest = await diffDigest(input.workspace_path, input.baseline_commit, head)
          if (!digest.ok) throw new Error(digest.error.detail)
          return {
            ok: true,
            value: {
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'review',
                status: 'completed',
                summary: 'review ok',
                review: {
                  reviewed_commit: head,
                  diff_digest: digest.value,
                  findings: [],
                },
              },
            },
          }
        }
        const branch = await git(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
        return {
          ok: true,
          value: {
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'land',
              status: 'completed',
              summary: 'land ok',
              land: {
                branch,
                commit: head,
                action_intent: {
                  kind: 'push_and_pr',
                  remote: 'origin',
                  pr_title: 'checkpoint test PR',
                  pr_body: 'checkpoint test body',
                },
              },
            },
          },
        }
      },
    }

    for (let i = 0; i < 4; i += 1) {
      const t = await tickManagedTicket(followWorker, taskId)
      expect(t.ok).toBe(true)
    }
    expect(executeCalls).toBe(2)

    const doneTask = await getManagedTicket(taskId)
    expect(doneTask.ok).toBe(true)
    if (!doneTask.ok) throw new Error('missing doneTask')
    expect(doneTask.value.status).toBe('DONE')
    expect(doneTask.value.rework_count).toBe(0)
  })

  it('负例护栏：拒绝未知作者 commit、checkpoint 后再篡改提交、越界目录改动与仍在运行的写入进程', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-cp-negative-'))
    const fixture = await initGitFixture(dir)
    const repoId = await setupHighAutonomyRepo(fixture)

    // 1. 未知外部作者 commit（即使 clean + isAncestor 也绝不通过 autonomous 校验）
    const tUnknown = await createWorkflowTask({
      baseDir: dir,
      repoId,
      worktreeRoot: fixture.worktreeRoot,
      title: '未知作者提交负例',
    })
    const unknownTask = await getManagedTicket(tUnknown.taskId)
    if (!unknownTask.ok) throw new Error('missing unknownTask')
    await writeFile(
      join(unknownTask.value.worktree_path, 'src', 'index.ts'),
      'export const v = 2\n',
    )
    await git(unknownTask.value.worktree_path, 'add', '-A')
    await git(
      unknownTask.value.worktree_path,
      '-c',
      'user.name=Random Stranger',
      '-c',
      'user.email=stranger@outside.invalid',
      'commit',
      '-m',
      'feat: outside commit',
    )
    const unknownAdopt = await asOwner((c) =>
      adoptManagedTicketCommitInTx(c, unknownTask.value, NOW, { mode: 'autonomous' }),
    )
    expect(unknownAdopt.ok).toBe(false)

    // 2. 越界目录改动 + 活跃进程未退出 + checkpoint 篡改检测
    const tBadCp = await createWorkflowTask({
      baseDir: dir,
      repoId,
      worktreeRoot: fixture.worktreeRoot,
      title: '越界与活进程负例',
      scopePaths: ['src'],
    })
    const badCpTask = await getManagedTicket(tBadCp.taskId)
    if (!badCpTask.ok) throw new Error('missing badCpTask')
    await writeFile(join(badCpTask.value.worktree_path, 'src', 'ok.ts'), 'export const a = 1\n')
    await git(badCpTask.value.worktree_path, 'add', '-A')
    await git(
      badCpTask.value.worktree_path,
      '-c',
      'user.name=Keel Managed Executor',
      '-c',
      'user.email=keel-managed@local',
      'commit',
      '-m',
      'feat: valid first commit',
    )
    const wt1 = await inspectTicketWorktree(badCpTask.value.worktree_path)
    if (!wt1.ok) throw new Error('wt1 failed')
    const validCp = await buildExecuteWorktreeCheckpoint({
      task: badCpTask.value,
      stageId: randomUUID(),
      attempt: 1,
      leaseToken: null,
      expectedInput: badCpTask.value.baseline_commit,
      worktree: wt1.value,
      workflowNode: await asOwner((c) => workflowNodeForTicketInTx(c, badCpTask.value.id)),
      errorKind: 'PROTOCOL_ERROR',
      receiptIssue: 'disconnected',
      provenance: 'runtime_observed_checkpoint',
      writer: null,
      writerExitedConfirmed: true,
      observedAt: NOW,
    })

    // 2a. 写回包含仍在运行的当前测试进程 PID 的 active_writer -> 必须拒绝
    await asOwner((c) =>
      c.query(`UPDATE managed_ticket_task SET handoff=$2::jsonb WHERE id=$1`, [
        badCpTask.value.id,
        JSON.stringify({
          execute_checkpoint: validCp,
          active_writer: {
            harness: 'pi',
            pid: process.pid,
            pgid: process.pid,
            started_at: new Date().toISOString(),
          },
        }),
      ]),
    )
    const runningCheck = await asOwner(async (c) => {
      const fresh = await getManagedTicket(badCpTask.value.id)
      if (!fresh.ok) throw new Error('missing fresh')
      const prev = await listManagedTicketStagesInTx(c, fresh.value.id)
      return verifyWorktreeCommitProvenance({
        task: fresh.value,
        previous: prev,
        workflowNode: await workflowNodeForTicketInTx(c, fresh.value.id),
        repoBinding: await getRepoBinding(repoId, c),
        expectedInput: expectedInputCommit(fresh.value, prev),
        worktree: wt1.value,
        mode: 'autonomous',
        dbClient: c,
        now: NOW,
      })
    })
    expect(runningCheck.ok).toBe(false)
    if (!runningCheck.ok) expect(runningCheck.reasonCode).toBe('ACTIVE_WRITER_UNCERTAIN')

    // 2b. 清理 active_writer，但篡改 checkpoint_digest 后校验失败
    await asOwner((c) =>
      c.query(`UPDATE managed_ticket_task SET handoff=$2::jsonb WHERE id=$1`, [
        badCpTask.value.id,
        JSON.stringify({
          execute_checkpoint: { ...validCp, checkpoint_digest: 'f'.repeat(64) },
        }),
      ]),
    )
    const tamperedCheck = await asOwner(async (c) => {
      const fresh = await getManagedTicket(badCpTask.value.id)
      if (!fresh.ok) throw new Error('missing fresh')
      const prev = await listManagedTicketStagesInTx(c, fresh.value.id)
      return verifyWorktreeCommitProvenance({
        task: fresh.value,
        previous: prev,
        workflowNode: await workflowNodeForTicketInTx(c, fresh.value.id),
        repoBinding: await getRepoBinding(repoId, c),
        expectedInput: expectedInputCommit(fresh.value, prev),
        worktree: wt1.value,
        mode: 'autonomous',
        dbClient: c,
        now: NOW,
      })
    })
    expect(tamperedCheck.ok).toBe(false)

    // 2c. 恢复合法 checkpoint 后在工作区新增越界文件提交 -> 拒绝（HEAD 漂移且越界）
    await mkdir(join(badCpTask.value.worktree_path, 'docs'), { recursive: true })
    await writeFile(join(badCpTask.value.worktree_path, 'docs', 'outside.md'), '# outside scope\n')
    await git(badCpTask.value.worktree_path, 'add', '-A')
    await git(
      badCpTask.value.worktree_path,
      '-c',
      'user.name=Keel Managed Executor',
      '-c',
      'user.email=keel-managed@local',
      'commit',
      '-m',
      'docs: out of scope edit after checkpoint',
    )
    await asOwner((c) =>
      c.query(`UPDATE managed_ticket_task SET handoff=$2::jsonb WHERE id=$1`, [
        badCpTask.value.id,
        JSON.stringify({ execute_checkpoint: validCp }),
      ]),
    )
    const wt2 = await inspectTicketWorktree(badCpTask.value.worktree_path)
    if (!wt2.ok) throw new Error('wt2 failed')
    const afterCpDrift = await asOwner(async (c) => {
      const fresh = await getManagedTicket(badCpTask.value.id)
      if (!fresh.ok) throw new Error('missing fresh')
      const prev = await listManagedTicketStagesInTx(c, fresh.value.id)
      return verifyWorktreeCommitProvenance({
        task: fresh.value,
        previous: prev,
        workflowNode: await workflowNodeForTicketInTx(c, fresh.value.id),
        repoBinding: await getRepoBinding(repoId, c),
        expectedInput: expectedInputCommit(fresh.value, prev),
        worktree: wt2.value,
        mode: 'autonomous',
        dbClient: c,
        now: NOW,
      })
    })
    expect(afterCpDrift.ok).toBe(false)
  })

  it.each([0, 9, 10, 21])('已确定性复查 %i 次仍可零模型恢复，保护人工裁决', async (count) => {
    // 1. 纯策略属性单元测试：checkUpdatedAt 不参与 factEpochTag，exceeding 3 reevals 只放行未见过的 factEpochTag 且受冷却约束
    const baseFacts = {
      controlGeneration: 2,
      prHeadSha: 'a'.repeat(40),
      checkTargetStatus: 'PENDING',
      checkUpdatedAt: '2026-12-08T00:00:00.000Z',
      qualifyingReviewHead: null,
      elevatedReviewProfile: null,
      elevatedReviewUnavailable: false,
      runtimeVersion: '0.9.0',
      gitCapabilityFingerprint: 'git-2.34.1',
    }
    const tag1 = computeFactEpochTag(baseFacts)
    const tag2 = computeFactEpochTag({
      ...baseFacts,
      checkUpdatedAt: '2026-12-08T09:59:59.000Z',
    })
    expect(tag1).toBe(tag2)

    const priorState: HumanEscalationReevalState = {
      request_id: randomUUID(),
      last_evaluated_revision: 1,
      repo_config_tag: 'repo-1',
      policy_epoch_tag: 'pol-1',
      fact_epoch_tag: tag1,
      reeval_count: 3,
      last_evaluated_at: '2026-12-08T01:00:00.000Z',
      recheck_after: null,
      last_attribution: 'missing_or_denied_authority',
      last_owner_only: true,
      last_reason: 'stale',
      deterministic_recheck_count: 0,
      last_deterministic_recheck_at: null,
      seen_fact_fingerprints: [],
    }
    expect(
      evaluateHumanReevalTrigger({
        prior: priorState,
        requestId: priorState.request_id,
        repoConfigTag: 'repo-1',
        policyEpochTag: 'pol-1',
        factEpochTag: tag2,
        nowIso: NOW,
      }),
    ).toBe('none')

    const upgradedTag = computeFactEpochTag({ ...baseFacts, runtimeVersion: '0.9.1' })
    expect(
      evaluateHumanReevalTrigger({
        prior: priorState,
        requestId: priorState.request_id,
        repoConfigTag: 'repo-1',
        policyEpochTag: 'pol-1',
        factEpochTag: upgradedTag,
        nowIso: NOW,
      }),
    ).toBe('deterministic_fact_recheck')

    const trigger = {
      prior: { ...priorState, deterministic_recheck_count: count },
      requestId: priorState.request_id,
      repoConfigTag: 'repo-1',
      policyEpochTag: 'pol-1',
      factEpochTag: upgradedTag,
      nowIso: NOW,
      highAutonomy: true,
    }
    expect(evaluateHumanReevalTrigger(trigger)).toBe('deterministic_fact_recheck')
    expect(evaluateHumanReevalTrigger({ ...trigger, highAutonomy: false })).toBe(
      count < 10 ? 'deterministic_fact_recheck' : 'none',
    )
    expect(evaluateHumanReevalTrigger({ ...trigger, factEpochTag: tag1 })).toBe('none')
    expect(
      evaluateHumanReevalTrigger({ ...trigger, factEpochTag: tag1, policyEpochTag: 'pol-2' }),
    ).toBe('full_reeval')
    expect(evaluateHumanReevalTrigger({ ...trigger, hasHumanConfirmed: true })).toBe('none')
    expect(
      evaluateHumanReevalTrigger({
        ...trigger,
        prior: { ...trigger.prior, seen_fact_fingerprints: [upgradedTag] },
      }),
    ).toBe('none')
    expect(
      evaluateHumanReevalTrigger({
        ...trigger,
        prior: { ...trigger.prior, last_deterministic_recheck_at: NOW },
      }),
    ).toBe('none')

    // TTL 防误伤测试：纯技术 recovery 给 24h TTL，而 redline / approval / owner_only 不自动设过期时间
    expect(
      defaultTechnicalDecisionExpiresAt({
        kind: 'recovery',
        actionCategory: 'ticket.check.reobserve-exhausted',
        nowIso: NOW,
      }),
    ).toBe('2026-12-09T12:00:00.000Z')
    expect(
      defaultTechnicalDecisionExpiresAt({
        kind: 'approval',
        actionCategory: 'merge_pr.redline',
        nowIso: NOW,
      }),
    ).toBeUndefined()
    expect(
      defaultTechnicalDecisionExpiresAt({
        kind: 'recovery',
        actionCategory: 'ticket.redline',
        mustStop: true,
        nowIso: NOW,
      }),
    ).toBeUndefined()

    // 2. DB + Supervisor 集成：超过 reeval_count=3 的 checkpoint WAIT_HUMAN 技术单自动确定性恢复（零 decide 调用）
    //    而同仓另一条已存在 human_confirmed 的 WAITING_HUMAN 单保持 WAITING_HUMAN。
    const dir = await mkdtemp(join(tmpdir(), 'keel-stale-reeval-'))
    const fixture = await initGitFixture(dir)
    const repoId = await setupHighAutonomyRepo(fixture)

    const tech = await createWorkflowTask({
      baseDir: dir,
      repoId,
      worktreeRoot: fixture.worktreeRoot,
      title: '存量 3 次重估后卡住的技术恢复单',
    })
    const techTask = await getManagedTicket(tech.taskId)
    if (!techTask.ok) throw new Error('missing techTask')
    await writeFile(
      join(techTask.value.worktree_path, 'src', 'index.ts'),
      'export const value = 7\n',
    )
    await git(techTask.value.worktree_path, 'add', '-A')
    await git(
      techTask.value.worktree_path,
      '-c',
      'user.name=Keel Managed Executor',
      '-c',
      'user.email=keel-managed@local',
      'commit',
      '-m',
      'feat: committed before receipt error',
    )
    const wtTech = await inspectTicketWorktree(techTask.value.worktree_path)
    if (!wtTech.ok) throw new Error('missing wtTech')
    const cp = await buildExecuteWorktreeCheckpoint({
      task: techTask.value,
      stageId: randomUUID(),
      attempt: 1,
      leaseToken: null,
      expectedInput: techTask.value.baseline_commit,
      worktree: wtTech.value,
      workflowNode: await asOwner((c) => workflowNodeForTicketInTx(c, tech.taskId)),
      errorKind: 'PROTOCOL_ERROR',
      receiptIssue: 'disconnected',
      provenance: 'runtime_observed_checkpoint',
      writer: null,
      writerExitedConfirmed: true,
      observedAt: NOW,
    })

    const ownerTaskInfo = await createWorkflowTask({
      baseDir: dir,
      repoId,
      worktreeRoot: fixture.worktreeRoot,
      title: '操作员已确认裁决不可覆盖单',
    })
    const ownerTask = await getManagedTicket(ownerTaskInfo.taskId)
    if (!ownerTask.ok) throw new Error('missing ownerTask')

    await asOwner(async (c) => {
      const reqTech = await openDecisionRequestForTicket(
        {
          task_id: tech.taskId,
          repo_id: repoId,
          stage: 'execute',
          attempt: 1,
          decision_key: 'ticket.execute.protocol_error',
          kind: 'recovery',
          question: '旧版错判需人工确认',
          options: ['继续推进', '暂停'],
          action_category: 'ticket_stage',
          impact: {
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: [techTask.value.worktree_path],
          },
          workflow_digest: techTask.value.package_digest,
          initial_status: 'WAITING_HUMAN',
        },
        NOW,
        c,
      )
      if (!reqTech.ok) throw reqTech.error
      const ctx = await loadEscalationContextInTx(c, techTask.value, reqTech.value, NOW)
      await c.query(
        `UPDATE managed_ticket_task
         SET status='WAITING_HUMAN', pending_decision_id=$2, pending_decision_revision=$3,
             last_error='PROTOCOL_ERROR: broken receipt',
             handoff=$4::jsonb
         WHERE id=$1`,
        [
          tech.taskId,
          reqTech.value.id,
          reqTech.value.revision,
          JSON.stringify({
            execute_checkpoint: cp,
            supervision: {
              human_reeval: {
                request_id: reqTech.value.id,
                last_evaluated_revision: 1,
                repo_config_tag: ctx.repoConfigTag,
                policy_epoch_tag: ctx.policyEpochTag,
                fact_epoch_tag: 'old-fact-tag',
                sql_epoch_tag: 'stale-sql-epoch',
                reeval_count: 3,
                deterministic_recheck_count: count,
                last_evaluated_at: '2026-12-07T00:00:00.000Z',
                recheck_after: null,
                last_attribution: 'missing_or_denied_authority',
                last_owner_only: true,
                last_reason: 'legacy pre-fix stamp',
              },
            },
          }),
        ],
      )

      const reqOwner = await openDecisionRequestForTicket(
        {
          task_id: ownerTask.value.id,
          repo_id: repoId,
          stage: 'execute',
          attempt: 1,
          decision_key: 'ticket.execute.owner_choice',
          kind: 'approval',
          question: '确认业务方案选择',
          options: ['方案 A', '方案 B'],
          action_category: 'business_tradeoff',
          impact: {
            environment: 'production',
            reversibility: 'irreversible',
            affected_resources: ['billing/plan.ts'],
          },
          workflow_digest: ownerTask.value.package_digest,
          initial_status: 'WAITING_HUMAN',
        },
        NOW,
        c,
      )
      if (!reqOwner.ok) throw reqOwner.error
      await c.query(
        `INSERT INTO managed_decision_resolution(
           id, request_id, request_revision, input_digest, disposition, answer_option_id, answer,
           rationale, evidence_grade, basis_refs, actor, authority_refs, validity_conditions,
           context_digest, resolved_at
         ) VALUES($1,$2,$3,$4,'human_confirmed','option-1','方案 A',
           'owner explicitly confirmed','E2','[]'::jsonb,
           '{"kind":"human","id":"owner-alice"}'::jsonb,'[]'::jsonb,'[]'::jsonb,$4,$5)`,
        [
          randomUUID(),
          reqOwner.value.id,
          reqOwner.value.revision,
          reqOwner.value.input_digest,
          NOW,
        ],
      )
      await c.query(
        `UPDATE managed_ticket_task
         SET status='WAITING_HUMAN', pending_decision_id=$2, pending_decision_revision=$3,
             handoff=$4::jsonb
         WHERE id=$1`,
        [
          ownerTask.value.id,
          reqOwner.value.id,
          reqOwner.value.revision,
          JSON.stringify({
            supervision: {
              human_reeval: {
                request_id: reqOwner.value.id,
                last_evaluated_revision: 1,
                repo_config_tag: 'old',
                policy_epoch_tag: 'old',
                fact_epoch_tag: 'old',
                sql_epoch_tag: 'stale-sql-epoch',
                reeval_count: 3,
                deterministic_recheck_count: count,
                last_evaluated_at: '2026-12-07T00:00:00.000Z',
                recheck_after: null,
                last_attribution: 'real_business_tradeoff',
                last_owner_only: true,
                last_reason: 'human confirmed',
              },
            },
          }),
        ],
      )
    })

    let llmCalls = 0
    const countingDecide: ManagedTicketDecisionRunner = async () => {
      llmCalls += 1
      return { ok: true, value: { usage: ZERO_USAGE, output: {} as never } }
    }

    const sup1 = await tickTianwenSupervisor(
      { decide: countingDecide, now: () => NOW },
      { taskId: tech.taskId },
    )
    expect(sup1.ok).toBe(true)
    expect(llmCalls).toBe(0)
    const techAfter = await getManagedTicket(tech.taskId)
    expect(techAfter.ok).toBe(true)
    if (!techAfter.ok) throw new Error('missing techAfter')
    expect(techAfter.value.status).toBe('READY')
    expect(techAfter.value.current_stage).toBe('verify')
    expect(techAfter.value.pending_decision_id).toBeNull()

    const events = await asOwner((c) =>
      c.query(
        "SELECT payload FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedHumanEscalationReevaluated'",
        [tech.taskId],
      ),
    )
    expect(events.rows.map((row) => row.payload.deterministicRecheck)).toEqual([true])

    const supOwner = await tickTianwenSupervisor(
      { decide: countingDecide, now: () => NOW },
      { taskId: ownerTask.value.id },
    )
    expect(supOwner.ok).toBe(true)
    expect(llmCalls).toBe(0)
    const ownerAfter = await getManagedTicket(ownerTask.value.id)
    expect(ownerAfter.ok && ownerAfter.value.status).toBe('WAITING_HUMAN')
  })

  it('15 单现场级批量诊断与受控恢复回归：7 假漂移 + 5 工具故障全救回，3 真实工程冲突零误动', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-batch-15-'))
    const fixture = await initGitFixture(dir)
    const repoId = await setupHighAutonomyRepo(fixture)

    const driftIds: string[] = []
    const toolIds: string[] = []
    const realIds: string[] = []

    // 使用轻量隔离 worktree + managed_ticket_task 构建 15 条标准现场分布任务
    for (let i = 0; i < 15; i += 1) {
      const wtDir = join(fixture.worktreeRoot, `ticket-${i}`)
      const branch = `ai/batch-${i}`
      await run('git', ['clone', '--no-hardlinks', fixture.root, wtDir])
      await git(wtDir, 'checkout', '-b', branch)
      const baseSha = await git(wtDir, 'rev-parse', 'HEAD')
      const pkgPath = join(dir, `ticket-pkg-${i}.json`)
      await writeFile(pkgPath, JSON.stringify(fixtureTicketPackage()))
      const created = await createManagedTicketTask(repoId, pkgPath, wtDir)
      if (!created.ok) throw new Error(created.error.detail)
      const tid = created.value
      const taskRes = await getManagedTicket(tid)
      if (!taskRes.ok) throw new Error('missing batch task')
      const t = taskRes.value

      if (i < 7) {
        // 7 条回执/协议假漂移（存在已通过身份与作用域验证的 execute commit）
        driftIds.push(tid)
        await mkdir(join(wtDir, 'src'), { recursive: true })
        await writeFile(join(wtDir, 'src', `fix-${i}.ts`), `export const n = ${i}\n`)
        await git(wtDir, 'add', '-A')
        await git(
          wtDir,
          '-c',
          'user.name=Keel Managed Executor',
          '-c',
          'user.email=keel-managed@local',
          'commit',
          '-m',
          `feat: fix ${i}`,
        )
        const wtState = await inspectTicketWorktree(wtDir)
        if (!wtState.ok) throw new Error('wtState failed')
        const cp = await buildExecuteWorktreeCheckpoint({
          task: t,
          stageId: randomUUID(),
          attempt: 1,
          leaseToken: null,
          expectedInput: baseSha,
          worktree: wtState.value,
          workflowNode: null,
          errorKind: i % 2 === 0 ? 'PROTOCOL_ERROR' : 'SCHEMA_VIOLATION',
          receiptIssue: 'disconnected before receipt',
          provenance: 'runtime_observed_checkpoint',
          writer: null,
          writerExitedConfirmed: true,
          observedAt: NOW,
        })
        await asOwner(async (c) => {
          await c.query(
            `UPDATE managed_ticket_task
             SET status='PAUSED', last_error=$2, handoff=$3::jsonb
             WHERE id=$1`,
            [
              tid,
              i % 2 === 0
                ? 'PROTOCOL_ERROR: malformed receipt'
                : 'SCHEMA_VIOLATION: oversized claim',
              JSON.stringify({ execute_checkpoint: cp }),
            ],
          )
        })
      } else if (i < 12) {
        // 5 条工具/集成/环境瞬态故障（干净工作树 + 可重排错误 / 超时 checks / 已过期技术决策）
        toolIds.push(tid)
        if (i === 11) {
          await asOwner(async (c) => {
            const pol = (
              await c.query<{ id: string; version: number }>(
                `SELECT id, version FROM managed_delegation_policy WHERE project_id=$1 LIMIT 1`,
                [repoId],
              )
            ).rows[0]
            if (pol === undefined) throw new Error('missing repo policy')
            const intentId = randomUUID()
            const permitId = randomUUID()
            await c.query(
              `UPDATE managed_ticket_task SET status='PR_CHECKS_FAILED', current_stage='land', last_error='CHECK_TIMEOUT: stale' WHERE id=$1`,
              [tid],
            )
            await c.query(
              `INSERT INTO managed_action_intent(
                 id, task_id, repo_id, project_id, action, remote_url, base_branch, head_branch,
                 head_sha, diff_digest, environment, reversibility, affected_resources, pr_title, pr_body, idempotency_key
               ) VALUES($1,$2,$3,$3,'push_and_pr',$4,'main',$5,$6,$7,'production','reversible','["branch:main"]'::jsonb,'test pr','test body',$8)`,
              [
                intentId,
                tid,
                repoId,
                fixture.remoteUrl,
                branch,
                baseSha,
                sha256Text(`d-${i}`),
                `i-${intentId}`,
              ],
            )
            await c.query(
              `INSERT INTO managed_execution_permit(
                 id, action_intent_id, project_id, repo_id, action, authorization_kind, authorization_id,
                 authorization_version, authorization_rule_id, authorization_digest, expected_sha, diff_digest,
                 target_digest, required_checks, environment, idempotency_key, issued_at, expires_at, status
               ) VALUES($1,$2,$3,$3,'push_and_pr','delegation_policy',$4,$5,'r1',$6,$7,$8,$9,'["test"]'::jsonb,'production',$10,now(),now()+interval '1 hour','CONSUMED')`,
              [
                permitId,
                intentId,
                repoId,
                pol.id,
                pol.version,
                sha256Text('p'),
                baseSha,
                sha256Text(`d-${i}`),
                sha256Text(`t-${i}`),
                `pm-${permitId}`,
              ],
            )
            await c.query(
              `INSERT INTO managed_check_target(
                 id, action_intent_id, permit_id, task_id, project_id, repo_id, remote_url,
                 base_branch, head_branch, head_sha, diff_digest, authorization_id, authorization_version,
                 pr_number, pr_url, required_checks, status, failure_kind, attempts, deadline_at
               ) VALUES($1,$2,$3,$4,$5,$5,$6,'main',$7,$8,$9,$10,$11,$12,$13,'["test"]'::jsonb,'FAILED','CHECK_TIMEOUT',1,now() + interval '30 minutes')`,
              [
                randomUUID(),
                intentId,
                permitId,
                tid,
                repoId,
                fixture.remoteUrl,
                branch,
                baseSha,
                sha256Text(`d-${i}`),
                pol.id,
                pol.version,
                100 + i,
                `https://example.test/pr/${i}`,
              ],
            )
          })
        } else {
          await asOwner((c) =>
            c.query(`UPDATE managed_ticket_task SET status='PAUSED', last_error=$2 WHERE id=$1`, [
              tid,
              i % 2 === 0
                ? 'HARNESS_UNAVAILABLE: claude rate limit'
                : 'RUN_TIMEOUT: stage timed out',
            ]),
          )
        }
      } else {
        // 3 条真实工程冲突 / owner-only（脏工作区、非托管未知作者提交、PR_CONFLICT/CHECK_RED）
        realIds.push(tid)
        if (i === 12) {
          await writeFile(join(wtDir, 'untracked.txt'), 'dirty working copy\n')
          await asOwner((c) =>
            c.query(
              `UPDATE managed_ticket_task SET status='PAUSED', last_error='WORKTREE_DIRTY: local changes' WHERE id=$1`,
              [tid],
            ),
          )
        } else if (i === 13) {
          await writeFile(join(wtDir, 'src', 'rogue.ts'), 'export const rogue = true\n')
          await git(wtDir, 'add', '-A')
          await git(
            wtDir,
            '-c',
            'user.name=Unknown External',
            '-c',
            'user.email=unknown@outside.invalid',
            'commit',
            '-m',
            'feat: unverified author',
          )
          await asOwner((c) =>
            c.query(
              `UPDATE managed_ticket_task SET status='PAUSED', last_error='PROTOCOL_ERROR: broken' WHERE id=$1`,
              [tid],
            ),
          )
        } else {
          await asOwner(async (c) => {
            const pol = (
              await c.query<{ id: string; version: number }>(
                `SELECT id, version FROM managed_delegation_policy WHERE project_id=$1 LIMIT 1`,
                [repoId],
              )
            ).rows[0]
            if (pol === undefined) throw new Error('missing repo policy')
            const intentId = randomUUID()
            const permitId = randomUUID()
            await c.query(
              `UPDATE managed_ticket_task SET status='PR_CHECKS_FAILED', current_stage='land', last_error='CHECK_RED: unit tests failed' WHERE id=$1`,
              [tid],
            )
            await c.query(
              `INSERT INTO managed_action_intent(
                 id, task_id, repo_id, project_id, action, remote_url, base_branch, head_branch,
                 head_sha, diff_digest, environment, reversibility, affected_resources, pr_title, pr_body, idempotency_key
               ) VALUES($1,$2,$3,$3,'push_and_pr',$4,'main',$5,$6,$7,'production','reversible','["branch:main"]'::jsonb,'test pr','test body',$8)`,
              [
                intentId,
                tid,
                repoId,
                fixture.remoteUrl,
                branch,
                baseSha,
                sha256Text(`d-${i}`),
                `i-${intentId}`,
              ],
            )
            await c.query(
              `INSERT INTO managed_execution_permit(
                 id, action_intent_id, project_id, repo_id, action, authorization_kind, authorization_id,
                 authorization_version, authorization_rule_id, authorization_digest, expected_sha, diff_digest,
                 target_digest, required_checks, environment, idempotency_key, issued_at, expires_at, status
               ) VALUES($1,$2,$3,$3,'push_and_pr','delegation_policy',$4,$5,'r1',$6,$7,$8,$9,'["test"]'::jsonb,'production',$10,now(),now()+interval '1 hour','CONSUMED')`,
              [
                permitId,
                intentId,
                repoId,
                pol.id,
                pol.version,
                sha256Text('p'),
                baseSha,
                sha256Text(`d-${i}`),
                sha256Text(`t-${i}`),
                `pm-${permitId}`,
              ],
            )
            await c.query(
              `INSERT INTO managed_check_target(
                 id, action_intent_id, permit_id, task_id, project_id, repo_id, remote_url,
                 base_branch, head_branch, head_sha, diff_digest, authorization_id, authorization_version,
                 pr_number, pr_url, required_checks, status, failure_kind, attempts, deadline_at
               ) VALUES($1,$2,$3,$4,$5,$5,$6,'main',$7,$8,$9,$10,$11,$12,$13,'["test"]'::jsonb,'FAILED','CHECK_RED',1,now() + interval '30 minutes')`,
              [
                randomUUID(),
                intentId,
                permitId,
                tid,
                repoId,
                fixture.remoteUrl,
                branch,
                baseSha,
                sha256Text(`d-${i}`),
                pol.id,
                pol.version,
                100 + i,
                `https://example.test/pr/${i}`,
              ],
            )
          })
        }
      }
    }

    // Step 1: 只读 dry-run 诊断，零写入
    const dryRes = await diagnoseManagedRecovery({ repoId, now: NOW })
    expect(dryRes.ok).toBe(true)
    if (!dryRes.ok) throw new Error(dryRes.error.detail)
    expect(dryRes.value.dryRun).toBe(true)
    expect(dryRes.value.scannedCount).toBe(15)
    expect(dryRes.value.summary.receipt_protocol_drift).toBe(7)
    expect(dryRes.value.summary.tool_integration_fault).toBe(5)
    expect(dryRes.value.summary.real_engineering_conflict).toBe(3)
    expect(dryRes.value.summary.safeToAutoApply).toBe(12)

    // 确认 applyManagedRecovery 默认 dryRun=true 不改任何状态
    const defaultApply = await applyManagedRecovery({ repoId, now: NOW })
    expect(defaultApply.ok).toBe(true)
    if (defaultApply.ok) {
      expect(defaultApply.value.dryRun).toBe(true)
      expect(defaultApply.value.appliedCount).toBe(0)
    }

    // Step 2: 受控执行批量恢复 -> 救回全部 12 个假漂移+工具故障，3 个真实冲突纹丝不动
    const applied = await applyManagedRecovery({ repoId, dryRun: false, maxApply: 20, now: NOW })
    expect(applied.ok).toBe(true)
    if (!applied.ok) throw new Error(applied.error.detail)
    expect(applied.value.dryRun).toBe(false)
    expect(applied.value.eligibleCount).toBe(12)
    expect(applied.value.appliedCount).toBe(12)
    expect(applied.value.skippedCount).toBe(3)

    for (const id of driftIds) {
      const t = await getManagedTicket(id)
      expect(t.ok).toBe(true)
      if (t.ok) {
        expect(t.value.status).toBe('READY')
        expect(t.value.current_stage).toBe('verify')
        const st = await listManagedTicketStages(id)
        expect(st.some((s) => s.stage === 'execute' && s.status === 'SUCCEEDED')).toBe(true)
      }
    }
    for (const id of toolIds) {
      const t = await getManagedTicket(id)
      expect(t.ok).toBe(true)
      if (t.ok) {
        expect(['READY', 'CHECKING']).toContain(t.value.status)
      }
    }
    for (const id of realIds) {
      const t = await getManagedTicket(id)
      expect(t.ok).toBe(true)
      if (t.ok) {
        expect(['PAUSED', 'PR_CHECKS_FAILED']).toContain(t.value.status)
      }
    }
  })

  it('同一提交与同一检查点连续两次回执损坏未推进时停止自动恢复（防坏回执无限空转 #507）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-cp-repeat-stop-'))
    const fixture = await initGitFixture(dir)
    const repoId = await setupHighAutonomyRepo(fixture)
    const { taskId } = await createWorkflowTask({
      baseDir: dir,
      repoId,
      worktreeRoot: fixture.worktreeRoot,
      title: '同提交连续坏回执停止保护',
    })

    let executeCalls = 0
    const repeatBadWorker: ManagedTicketWorker = {
      harness: 'claude-code',
      toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
      run: async (input) => {
        executeCalls += 1
        if (executeCalls === 1) {
          await writeFile(join(input.workspace_path, 'src', 'index.ts'), 'export const c = 1\n')
          await git(input.workspace_path, 'add', '-A')
          await git(
            input.workspace_path,
            '-c',
            'user.name=Keel Managed Executor',
            '-c',
            'user.email=keel-managed@local',
            'commit',
            '-m',
            'feat: single commit then broken receipt',
          )
        }
        return {
          ok: true,
          value: {
            usage: ZERO_USAGE,
            output: { broken: true } as never,
          },
        }
      },
    }

    const tick1 = await tickManagedTicket(repeatBadWorker, taskId)
    expect(tick1.ok && tick1.value?.status).toBe('READY')
    const afterTick1 = await getManagedTicket(taskId)
    const cp1 = afterTick1.ok ? extractExecuteCheckpoint(afterTick1.value, []) : null
    expect(cp1?.head_commit).toMatch(/^[a-f0-9]{40}$/)

    // 第 2 轮在同一个提交上再次损坏回执(SCHEMA_VIOLATION)且无新提交，必须停在 PAUSED 而非无限恢复
    const tick2 = await tickManagedTicket(repeatBadWorker, taskId)
    expect(tick2.ok && tick2.value?.status).toBe('PAUSED')
    expect(executeCalls).toBe(2)
  })
})
