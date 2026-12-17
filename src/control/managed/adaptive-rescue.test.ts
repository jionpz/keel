/**
 * 自适应救援预算、真实进展核验、历史经验复用与受控重规划 E2E 回归测试（#377）。
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerRepoMain } from '../../cli/register-repo.js'
import type { ManagedTicketDecisionRunner } from '../../contracts/managed.js'
import { CLAUDE_TOOL_INVENTORY_2_1_314 } from '../../execution/adapters/claude-code.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import type { JstackRoutePackage, TianwenDecision } from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { interruptAfterAuthorTurn } from '../../test-support/ticket-recovery.js'
import { computeStableFaultFingerprint, normalizeErrorSignature } from './adaptive-rescue-policy.js'
import {
  readIndependentBudgetLedgerInTx,
  reconcileReplanAndAdaptiveWaits,
  spawnControlledReplanWorkflowInTx,
} from './adaptive-rescue-store.js'
import {
  evaluateAutonomyProductionReadiness,
  formatAutonomyReportText,
} from './autonomy-evaluation.js'
import { publishHighAutonomyPolicy } from './autonomy-policy.js'
import { listDelegationPolicies, revokeDelegationPolicy } from './decision-store.js'
import { readTicketLivenessInTx } from './liveness-store.js'
import { extractStageObligationSnapshot } from './requirement-obligations.js'
import { resetSupervisorScanCursor, tickTianwenSupervisor } from './tianwen-supervisor.js'
import { getManagedTicket, tickManagedTicket } from './ticket-runtime.js'
import { ticketEvent } from './ticket-store.js'
import { diffDigest } from './ticket-workspace.js'
import {
  createManagedWorkflow,
  getManagedWorkflowProjection,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 60_000 })

const run = promisify(execFile)
const TEST_USAGE = {
  tokens_in: 100,
  tokens_out: 50,
  cost_usd: 0.01,
  cost_basis: 'billed' as const,
}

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

interface RepoFixture {
  readonly baseDir: string
  readonly repoId: string
  readonly root: string
  readonly remoteUrl: string
  readonly worktreeRoot: string
  readonly policyId: string
  readonly policyVersion: number
}

async function setupHighAutonomyRepo(
  opts: { readonly scope?: readonly string[] } = {},
): Promise<RepoFixture> {
  const dir = await mkdtemp(join(tmpdir(), 'keel-adapt-e2e-'))
  const baseDir = await realpath(dir)
  const remote = join(baseDir, 'remote.git')
  const remoteUrl = `file://${remote}`
  const root = join(baseDir, 'repo')
  const worktreeRoot = join(baseDir, 'worktrees')
  await mkdir(worktreeRoot, { recursive: true })
  await run('git', ['init', '--bare', remote])
  await run('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
  await run('git', ['init', '-b', 'main', root])
  await git(root, 'config', 'user.name', 'Keel Test')
  await git(root, 'config', 'user.email', 'keel@example.test')
  await mkdir(join(root, 'src', 'a', 'part1'), { recursive: true })
  await mkdir(join(root, 'src', 'a', 'part2'), { recursive: true })
  await mkdir(join(root, 'src', 'b'), { recursive: true })
  await mkdir(join(root, 'src', 'busy'), { recursive: true })
  await writeFile(join(root, 'src', 'index.ts'), 'export const root = 1\n')
  await git(root, 'add', '-A')
  await git(root, 'commit', '-m', 'initial')
  await git(root, 'remote', 'add', 'origin', remoteUrl)
  await git(root, 'push', '-u', 'origin', 'main')

  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  process.exitCode = undefined
  try {
    await registerRepoMain([
      remoteUrl,
      '--local-path',
      root,
      '--default-branch',
      'main',
      '--issue-label',
      'ai-work',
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

  const repoRow = (
    await asOwner((c) =>
      c.query<{ id: string }>('SELECT id FROM repo WHERE remote_url=$1', [remoteUrl]),
    )
  ).rows[0]
  if (repoRow === undefined) throw new Error('repo registration failed')
  if (opts.scope !== undefined) {
    await asOwner((c) =>
      c.query('UPDATE repo SET default_scope_paths=$2::jsonb WHERE id=$1', [
        repoRow.id,
        JSON.stringify(opts.scope),
      ]),
    )
  }
  const policies = await listDelegationPolicies(repoRow.id)
  const policy = policies.find((p) => p.revoked_at === undefined && p.superseded_by === undefined)
  if (policy === undefined) throw new Error('missing active policy')
  return {
    baseDir,
    repoId: repoRow.id,
    root,
    remoteUrl,
    worktreeRoot,
    policyId: policy.id,
    policyVersion: policy.version,
  }
}

function createScriptedWorker(
  opts: {
    readonly customPlan?: () => ReturnType<typeof fixtureRoutePlan>
    readonly usage?: typeof TEST_USAGE
    readonly onExecute?: (stageInput: {
      readonly workspace_path: string
      readonly task_id: string
      readonly model_profile_override?: string
    }) => Promise<void>
  } = {},
): ManagedWorkflowWorker {
  const stageUsage = opts.usage ?? TEST_USAGE
  return {
    harness: 'claude-code',
    toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
    verifyTimeoutMs: 5_000,
    maxRunMs: 15_000,
    plan: async () => {
      const plan = opts.customPlan ? opts.customPlan() : fixtureRoutePlan('XS', 1)
      return {
        ok: true,
        value: {
          usage: stageUsage,
          output: plan,
        },
      }
    },
    run: async (stageInput) => {
      if (stageInput.stage === 'execute') {
        if (opts.onExecute !== undefined) {
          await opts.onExecute({
            workspace_path: stageInput.workspace_path,
            task_id: stageInput.task_id,
            ...(stageInput.model_profile_override === undefined
              ? {}
              : { model_profile_override: stageInput.model_profile_override }),
          })
        } else {
          const ctxText = stageInput.context.sections.map((s) => s.content).join('\n')
          const dir = ctxText.includes('src/a/part1')
            ? 'src/a/part1'
            : ctxText.includes('src/a/part2')
              ? 'src/a/part2'
              : ctxText.includes('src/b')
                ? 'src/b'
                : 'src'
          await mkdir(join(stageInput.workspace_path, dir), { recursive: true })
          await writeFile(
            join(stageInput.workspace_path, dir, `mod-${stageInput.task_id.slice(0, 6)}.ts`),
            `export const ts = '${Date.now()}-${Math.random()}'\n`,
          )
          await git(stageInput.workspace_path, 'add', '-A')
          await git(
            stageInput.workspace_path,
            '-c',
            'user.name=Keel Test',
            '-c',
            'user.email=keel@example.test',
            'commit',
            '-m',
            'feat: scripted execute',
          )
        }
        const head = await git(stageInput.workspace_path, 'rev-parse', 'HEAD')
        return {
          ok: true,
          value: {
            usage: stageUsage,
            output: {
              schema_version: '1.0',
              stage: 'execute',
              status: 'completed',
              summary: '已提交变更',
              commit: head,
              worktree_head: head,
            },
          },
        }
      }
      if (stageInput.stage === 'verify') {
        const snap = extractStageObligationSnapshot(stageInput.context)
        return {
          ok: true,
          value: {
            usage: stageUsage,
            output: {
              schema_version: '1.0',
              stage: 'verify',
              status: 'completed',
              summary: 'verify ok',
              worktree_head: stageInput.input_commit,
              checks: [
                {
                  command: 'pnpm test',
                  exit_code: 0,
                  passed: true,
                  output_digest: sha256Text('ok'),
                  output_excerpt: 'ok',
                },
              ],
              ...(snap.obligations.length > 0
                ? {
                    obligation_verifications: snap.obligations.map((o) => ({
                      obligation_id: o.obligation_id,
                      status: 'satisfied' as const,
                      basis: `verified obligation ${o.obligation_id}`,
                      check_commands: ['pnpm test'],
                    })),
                  }
                : {}),
            },
          },
        }
      }
      if (stageInput.stage === 'review') {
        const diff = await diffDigest(
          stageInput.workspace_path,
          stageInput.baseline_commit,
          stageInput.input_commit,
        )
        if (!diff.ok) throw new Error(diff.error.detail)
        const snap = extractStageObligationSnapshot(stageInput.context)
        return {
          ok: true,
          value: {
            usage: stageUsage,
            output: {
              schema_version: '1.0',
              stage: 'review',
              status: 'completed',
              summary: 'review ok',
              review: {
                reviewed_commit: stageInput.input_commit,
                diff_digest: diff.value,
                findings: [],
              },
              ...(snap.obligations.length > 0
                ? {
                    obligation_verifications: snap.obligations.map((o) => ({
                      obligation_id: o.obligation_id,
                      status: 'satisfied' as const,
                      basis: `reviewed obligation ${o.obligation_id}`,
                    })),
                  }
                : {}),
            },
          },
        }
      }
      const branch = await git(stageInput.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
      return {
        ok: true,
        value: {
          usage: stageUsage,
          output: {
            schema_version: '1.0',
            stage: 'land',
            status: 'completed',
            summary: 'land ok',
            land: {
              branch,
              commit: stageInput.input_commit,
              action_intent: {
                kind: 'push_and_pr',
                remote: 'origin',
                pr_title: `feat: task ${stageInput.task_id.slice(0, 6)}`,
                pr_body: 'automated',
              },
            },
          },
        },
      }
    },
  }
}

async function createWorkflowWithTasks(
  repo: RepoFixture,
  opts: {
    readonly title?: string
    readonly scopePaths?: readonly string[]
    readonly customPlan?: () => ReturnType<typeof fixtureRoutePlan>
    readonly nodeCount?: number
  } = {},
): Promise<{ readonly workflowId: string; readonly taskIds: readonly string[] }> {
  const pkgPath = join(repo.worktreeRoot, `pkg-${randomUUID()}.json`)
  const pkg = fixtureRoutePackage({
    completionTarget: 'branch_ready',
  }) as unknown as JstackRoutePackage
  await writeFile(pkgPath, JSON.stringify(pkg))
  const wfRes = await createManagedWorkflow(
    repo.repoId,
    pkgPath,
    `[Epic] ${opts.title ?? '自适应救援测试'}`,
    {
      scopePaths: opts.scopePaths ?? ['*'],
      worktreeRoot: repo.worktreeRoot,
    },
  )
  if (!wfRes.ok) throw new Error(wfRes.error.detail)
  const worker = createScriptedWorker(opts.customPlan ? { customPlan: opts.customPlan } : {})
  const count = opts.nodeCount ?? 1
  for (let i = 0; i < count + 1; i += 1) {
    await tickManagedWorkflow(worker, wfRes.value, { inlineTicket: false })
  }
  const rows = (
    await asOwner((c) =>
      c.query<{ ticket_task_id: string }>(
        'SELECT ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1 ORDER BY node_key ASC',
        [wfRes.value],
      ),
    )
  ).rows
  return { workflowId: wfRes.value, taskIds: rows.map((r) => r.ticket_task_id) }
}

function makeDecisionRunner(
  policyId: string,
  policyVersion: number,
  buildPlan: (facts: Record<string, unknown>) => NonNullable<TianwenDecision['supervision_plan']>,
): ManagedTicketDecisionRunner {
  return async (input) => {
    const facts = JSON.parse(
      input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
    ) as Record<string, unknown> & {
      request: { options: readonly { readonly id: string; readonly text: string }[] }
    }
    const plan = buildPlan(facts)
    const opt =
      facts.request.options.find((o) => o.text.startsWith(`${plan.recommended_action}:`)) ??
      facts.request.options[0]
    if (opt === undefined) throw new Error('missing supervision option')
    return {
      ok: true as const,
      value: {
        usage: TEST_USAGE,
        output: {
          recommendation: 'answer' as const,
          answer_option_id: opt.id,
          operator_summary: plan.diagnosis,
          rationale: plan.strategy_rationale ?? plan.diagnosis,
          basis_refs: [
            { kind: 'delegation_policy' as const, id: policyId, version: policyVersion },
          ],
          assumptions: ['恢复动作符合项目授权与工作区隔离边界'],
          alternatives: ['升级人工确认并手工处理'],
          unresolved_conflicts: [],
          missing_authority: [],
          validation_plan: '恢复后运行既定阶段与门禁验证结果',
          rollback_plan: plan.rollback_method,
          supervision_plan: plan,
        },
      },
    }
  }
}

function mustAt<T>(items: readonly T[], index: number, label = 'item'): T {
  const item = items[index]
  if (item === undefined) throw new Error(`missing ${label}[${index}]`)
  return item
}

describe('自适应救援预算、有效进展与受控重规划 E2E（#377）', () => {
  const dirsToClean: string[] = []

  beforeEach(async () => {
    resetSupervisorScanCursor()
    await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
  })

  afterAll(async () => {
    resetSupervisorScanCursor()
    await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
    for (const d of dirsToClean) {
      await rm(d, { recursive: true, force: true }).catch(() => undefined)
    }
    await closePool()
  })

  it('1. 同一错误产生新 SHA 与更多 CI 轮询但无门禁改善时绝不误判有效进展或无限延预算，独立计数严格分离', async () => {
    const repo = await setupHighAutonomyRepo()
    dirsToClean.push(repo.baseDir)
    const { taskIds } = await createWorkflowWithTasks(repo)
    const taskId = taskIds[0]
    if (taskId === undefined) throw new Error('missing taskId')

    // 先跑 1 次 execute 生成 commit1，然后注入 failed verify 阶段与相同错误签名
    const worker = createScriptedWorker()
    interruptAfterAuthorTurn()
    await tickManagedTicket(worker, taskId)
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', current_stage='verify', last_error=$2 WHERE id=$1`,
        [taskId, 'VERIFY_FAIL: vitest broken at /tmp/wt-1/src/a.ts:12 commit 1111aaaa'],
      ),
    )

    let seenEffectiveCap: number | null = null
    // 模型故意请求抬高 max_rescue_attempts=10，Control 必须锁定不超过故障类别硬上限 4
    const decideRework = makeDecisionRunner(repo.policyId, repo.policyVersion, (facts) => {
      const guidance = facts.adaptive_rescue_guidance as { effective_cap?: number } | undefined
      seenEffectiveCap = guidance?.effective_cap ?? null
      return {
        fault_class: 'repeated_ci_failure',
        root_cause_code: 'verify.same_error_new_sha',
        diagnosis: '尝试常规返工修复',
        recommended_action: 'rework',
        guidance: 'retry fix',
        expected_effect: '修复 verify 失败',
        rescue_budget: { max_rescue_attempts: 10, max_extra_stage_attempts: 4 },
        rollback_method: '保留旧提交',
      }
    })

    // 救援 1：触发返工并确实产生新 SHA（execute 提交新 commit）+ 更多 CI check_attempts 轮询，但报错签名完全一致且无 verify 通过改善
    const r1 = await tickTianwenSupervisor({ decide: decideRework }, { taskId })
    expect(r1.ok && r1.value?.kind).toBe('rescued')
    expect(seenEffectiveCap).toBe(4)

    interruptAfterAuthorTurn()
    await tickManagedTicket(worker, taskId) // execute 生成新 commit SHA
    const ctId = randomUUID()
    const intentId = randomUUID()
    const permitId = randomUUID()
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO managed_action_intent(id, task_id, repo_id, project_id, action, remote_url, base_branch, head_branch, head_sha, diff_digest, environment, reversibility, affected_resources, pr_title, pr_body, idempotency_key)
         VALUES($1,$2,$3,$3,'push_and_pr',$4,'main','ai/fake',$5,$6,'production','reversible','["branch:main"]'::jsonb,'test pr','test body',$7)`,
        [
          intentId,
          taskId,
          repo.repoId,
          repo.remoteUrl,
          'c'.repeat(40),
          'd'.repeat(64),
          `i-${intentId}`,
        ],
      )
      await c.query(
        `INSERT INTO managed_execution_permit(id, action_intent_id, project_id, repo_id, action, authorization_kind, authorization_id, authorization_version, authorization_rule_id, authorization_digest, expected_sha, diff_digest, target_digest, required_checks, environment, idempotency_key, issued_at, expires_at, status)
         VALUES($1,$2,$3,$3,'push_and_pr','delegation_policy',$4,1,'r1',$5,$6,$7,$8,'["ci/test"]'::jsonb,'production',$9,now(),now()+interval '1 hour','CONSUMED')`,
        [
          permitId,
          intentId,
          repo.repoId,
          repo.policyId,
          sha256Text('p'),
          'c'.repeat(40),
          'd'.repeat(64),
          sha256Text('t'),
          `pm-${permitId}`,
        ],
      )
      await c.query(
        `INSERT INTO managed_check_target(id, action_intent_id, permit_id, task_id, project_id, repo_id, remote_url, base_branch, head_branch, head_sha, diff_digest, authorization_id, authorization_version, pr_number, pr_url, required_checks, status, attempts, deadline_at)
         VALUES($1,$2,$3,$4,$5,$5,$6,'main','ai/fake',$7,$8,$9,1,88,'https://example.test/pr/88','["ci/test"]'::jsonb,'CHECKING',9,now()+interval '1 hour')`,
        [
          ctId,
          intentId,
          permitId,
          taskId,
          repo.repoId,
          repo.remoteUrl,
          'c'.repeat(40),
          'd'.repeat(64),
          repo.policyId,
        ],
      )
      await c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', current_stage='verify', last_error=$2 WHERE id=$1`,
        [taskId, 'VERIFY_FAIL: vitest broken at /tmp/wt-2/src/a.ts:87 commit 2222bbbb'],
      )
    })

    // 救援 2：上一次必须被严格判为 effective=false (new_sha_same_error_no_acceptance_gain)
    const r2 = await tickTianwenSupervisor({ decide: decideRework }, { taskId })
    expect(r2.ok && r2.value?.kind).toBe('rescued')
    const outcomeEvents = (
      await asRole('keel_control', (c) =>
        c.query<{ payload: { effective: boolean; progressReason: string } }>(
          `SELECT payload FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedSupervisorOutcomeTracked'`,
          [taskId],
        ),
      )
    ).rows
    expect(outcomeEvents.length).toBe(1)
    expect(outcomeEvents[0]?.payload.effective).toBe(false)
    expect(outcomeEvents[0]?.payload.progressReason).toBe('new_sha_same_error_no_acceptance_gain')

    // 再次产出新 SHA 与更高轮询后依然无进展 -> 若模型执意第 3 次重复同一策略 rework，必须被确定性拒绝（same_strategy_no_progress_limit），绝不延长预算
    interruptAfterAuthorTurn()
    await tickManagedTicket(worker, taskId)
    await asOwner((c) => c.query(`UPDATE managed_check_target SET attempts=15 WHERE id=$1`, [ctId]))
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', current_stage='verify', last_error=$2 WHERE id=$1`,
        [taskId, 'VERIFY_FAIL: vitest broken at /tmp/wt-3/src/a.ts:120 commit 3333cccc'],
      ),
    )
    const rejectedRepeat = await tickTianwenSupervisor({ decide: decideRework }, { taskId })
    expect(rejectedRepeat.ok && rejectedRepeat.value?.kind).toBe('rejected')
    expect(rejectedRepeat.ok && rejectedRepeat.value?.detail).toContain('rework')

    // 即使改用其它未尝试策略直到超过默认类别参考值 effective_cap=4，#485 高自治下经验阈值降为软信号，仍有未尝试策略时不硬终结，直到所有适用策略耗尽并诚实提议 terminate_failed
    for (const [idx, altAction] of (
      ['targeted_investigate', 'reset_worktree'] as const
    ).entries()) {
      await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED', current_stage='verify', pending_decision_id=NULL, pending_decision_revision=NULL, last_error=$2
           WHERE id=$1`,
          [
            taskId,
            `VERIFY_FAIL: vitest broken at /tmp/wt-${4 + idx}/src/a.ts:130 commit ${4 + idx}444dddd`,
          ],
        ),
      )
      const decideAlt = makeDecisionRunner(repo.policyId, repo.policyVersion, () => ({
        fault_class: 'repeated_ci_failure',
        root_cause_code: 'verify.same_error_new_sha',
        diagnosis: `改用不同授权策略 ${altAction}`,
        recommended_action: altAction,
        ...(altAction === 'targeted_investigate'
          ? { investigation_focus: '排查 verify 确定性失败原因' }
          : {}),
        guidance: 'try distinct authorized strategy',
        expected_effect: '验证不同策略收敛行为',
        rescue_budget: { max_rescue_attempts: 10, max_extra_stage_attempts: 4 },
        rollback_method: '保留旧提交',
      }))
      const rAlt = await tickTianwenSupervisor({ decide: decideAlt }, { taskId })
      expect(rAlt.ok && rAlt.value?.kind).toBe('rescued')
      interruptAfterAuthorTurn()
      await tickManagedTicket(worker, taskId)
    }

    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', current_stage='verify', last_error=$2 WHERE id=$1`,
        [taskId, 'VERIFY_FAIL: vitest broken at /tmp/wt-6/src/a.ts:140 commit 6666ffff'],
      ),
    )
    let fifthRoundSoftSignals: readonly string[] = []
    const decideFifth = makeDecisionRunner(repo.policyId, repo.policyVersion, (facts) => {
      const guidance = facts.adaptive_rescue_guidance as
        | { soft_signals?: readonly string[] }
        | undefined
      fifthRoundSoftSignals = guidance?.soft_signals ?? []
      return {
        fault_class: 'repeated_ci_failure',
        root_cause_code: 'verify.same_error_new_sha',
        diagnosis: '超过经验阈值但仍有未试策略，先尝试 cooldown_reschedule',
        recommended_action: 'cooldown_reschedule',
        cooldown_ms: 1000,
        expected_effect: '观察冷却重排',
        rescue_budget: { max_rescue_attempts: 10 },
        rollback_method: 'none',
      }
    })
    const fifthRes = await tickTianwenSupervisor({ decide: decideFifth }, { taskId })
    expect(fifthRes.ok && fifthRes.value?.kind).toBe('rescued')
    expect(fifthRes.ok && fifthRes.value?.action).toBe('cooldown_reschedule')
    expect(fifthRoundSoftSignals.length).toBeGreaterThanOrEqual(1)

    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', current_stage='verify', last_error=$2 WHERE id=$1`,
        [taskId, 'VERIFY_FAIL: vitest broken at /tmp/wt-7/src/a.ts:141 commit 7777aaaa'],
      ),
    )
    const afterCooldownIso = new Date(Date.now() + 60_000).toISOString()
    const decideHonestExit = makeDecisionRunner(repo.policyId, repo.policyVersion, () => ({
      fault_class: 'repeated_ci_failure',
      root_cause_code: 'verify.irrecoverable_after_exhaustion',
      diagnosis: '所有已知路径均无有效进展，诚实终结为 FAILED 避免无限循环',
      recommended_action: 'terminate_failed',
      expected_effect: '干净终结并释放兄弟票',
      rescue_budget: { max_rescue_attempts: 10 },
      rollback_method: 'none',
    }))
    const exhausted = await tickTianwenSupervisor(
      { decide: decideHonestExit, now: () => afterCooldownIso },
      { taskId },
    )
    expect(exhausted.ok && exhausted.value?.kind).toBe('rescued')
    expect(exhausted.ok && exhausted.value?.status).toBe('FAILED')

    // 独立计数验证：CI 重观测、head drift、代码返工与监督救援分别独立计数并在总动作达硬上限时拒绝叠加
    const { taskIds: t2Ids } = await createWorkflowWithTasks(repo, { title: '独立计数验证' })
    const t2Id = mustAt(t2Ids, 0, 't2Ids')
    await asRole('keel_control', async (c) => {
      await ticketEvent(c, t2Id, 'ManagedCheckAutoReobserved', { n: 1 })
      await ticketEvent(c, t2Id, 'ManagedCheckAutoReobserved', { n: 2 })
      await ticketEvent(c, t2Id, 'ManagedHeadDriftAdopted', { n: 1 })
      await ticketEvent(c, t2Id, 'ManagedCiReworkRequested', { n: 1 })
      await ticketEvent(c, t2Id, 'ManagedSupervisorActionExecuted', { action: 'rework' })
      const taskRow = (await c.query('SELECT * FROM managed_ticket_task WHERE id=$1', [t2Id]))
        .rows[0]
      const policies = await listDelegationPolicies(repo.repoId)
      const { ledger } = await readIndependentBudgetLedgerInTx(
        c,
        taskRow,
        policies,
        1,
        new Date().toISOString(),
      )
      expect(ledger.ci_reobserve_count).toBe(2)
      expect(ledger.head_drift_count).toBe(1)
      expect(ledger.code_rework_count).toBe(1)
      expect(ledger.supervisory_rescue_count).toBe(1)
    })
  })

  it('2. 固定三次救援失败、第四种授权内不同方案（switch_diagnostic_profile）恢复交付 DONE + 预算/策略明确退出', async () => {
    const repo = await setupHighAutonomyRepo()
    dirsToClean.push(repo.baseDir)
    const { taskIds } = await createWorkflowWithTasks(repo, { title: '四步自适应救援交付' })
    const taskId = mustAt(taskIds, 0, 'taskIds')

    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', current_stage='execute', last_error='HARNESS_PARSE_ERROR: primary profile failed' WHERE id=$1`,
        [taskId],
      ),
    )

    let rescueRound = 0
    const decideSequence = makeDecisionRunner(repo.policyId, repo.policyVersion, () => {
      rescueRound += 1
      if (rescueRound === 1) {
        return {
          fault_class: 'model_or_harness_fault',
          root_cause_code: 'harness.parse_1',
          diagnosis: '第 1 方案：常规 rework 重试',
          recommended_action: 'rework',
          guidance: 'retry execute',
          expected_effect: '修复输出格式',
          rescue_budget: { max_rescue_attempts: 5, max_extra_stage_attempts: 2 },
          rollback_method: '保留',
        }
      }
      if (rescueRound === 2) {
        return {
          fault_class: 'model_or_harness_fault',
          root_cause_code: 'harness.parse_2',
          diagnosis: '第 2 方案：targeted_investigate 定位上下文问题',
          recommended_action: 'targeted_investigate',
          investigation_focus: '检查 adapter 输出 schema 与 tool_plan 约束',
          expected_effect: '定位模型输出错误原因',
          rescue_budget: { max_rescue_attempts: 5, max_extra_stage_attempts: 2 },
          rollback_method: '只写指导',
        }
      }
      if (rescueRound === 3) {
        return {
          fault_class: 'model_or_harness_fault',
          root_cause_code: 'harness.parse_3',
          diagnosis: '第 3 方案：reset_worktree 清理干净现场再试',
          recommended_action: 'reset_worktree',
          expected_effect: '消除残留工作区干扰',
          rescue_budget: { max_rescue_attempts: 5, max_extra_stage_attempts: 1 },
          rollback_method: '备份到 refs/keel/backups/',
        }
      }
      return {
        fault_class: 'model_or_harness_fault',
        root_cause_code: 'harness.parse_expert_fix',
        diagnosis: '第 4 方案：前三种失败后切换已授权专家模型 expert-diag 执行修复',
        recommended_action: 'switch_diagnostic_profile',
        diagnostic_profile: 'expert-diag',
        strategy_rationale: '连续尝试三种不同路径无效，改用白名单专家模型解决',
        expected_effect: 'expert-diag 输出合宪代码并交付 DONE',
        rescue_budget: { max_rescue_attempts: 5 },
        rollback_method: '完成后清除 override',
      }
    })

    const supervisorDeps = {
      decide: decideSequence,
      allowedProfiles: ['expert-diag'],
    }
    const failingWorker = createScriptedWorker({
      onExecute: async ({ workspace_path, task_id, model_profile_override }) => {
        const suffix = model_profile_override === 'expert-diag' ? 'ok' : 'partial'
        await mkdir(join(workspace_path, 'src'), { recursive: true })
        await writeFile(
          join(workspace_path, 'src', `fix-${task_id.slice(0, 6)}.ts`),
          `export const mode = '${suffix}-${Date.now()}'\n`,
        )
        await git(workspace_path, 'add', '-A')
        await git(
          workspace_path,
          '-c',
          'user.name=Keel Test',
          '-c',
          'user.email=keel@example.test',
          'commit',
          '-m',
          'fix: stage commit',
        )
      },
    })

    // 前 3 轮各自采用不同策略（rework -> targeted_investigate -> reset_worktree），均未能突破错误
    for (let round = 1; round <= 3; round += 1) {
      const r = await tickTianwenSupervisor(supervisorDeps, { taskId })
      expect(r.ok && r.value?.kind).toBe('rescued')
      interruptAfterAuthorTurn()
      await tickManagedTicket(failingWorker, taskId)
      await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task SET status='PAUSED', current_stage='execute', last_error='HARNESS_PARSE_ERROR: primary profile failed' WHERE id=$1`,
          [taskId],
        ),
      )
    }

    // 第 4 轮切换到未试过的第 4 种授权方案 switch_diagnostic_profile('expert-diag') -> 成功恢复并自动交付 DONE
    const r4 = await tickTianwenSupervisor(supervisorDeps, { taskId })
    expect(r4.ok && r4.value?.kind).toBe('rescued')
    expect(r4.ok && r4.value?.action).toBe('switch_diagnostic_profile')
    expect(rescueRound).toBe(4)

    for (let s = 0; s < 4; s += 1) {
      await tickManagedTicket(failingWorker, taskId)
    }
    const finalT = await getManagedTicket(taskId)
    expect(finalT.ok && finalT.value.status).toBe('DONE')

    // 明确退出测试：未授权 profile 拒绝；成本上限超限 FAILED；策略撤销 WAITING_HUMAN；不可恢复 terminate_failed -> FAILED
    const { taskIds: exitIds } = await createWorkflowWithTasks(repo, { title: '明确退出测试' })
    const exitId = mustAt(exitIds, 0, 'exitIds')
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='UNLISTED_PROFILE_TEST' WHERE id=$1`,
        [exitId],
      ),
    )
    const badProfile = await tickTianwenSupervisor(
      {
        decide: makeDecisionRunner(repo.policyId, repo.policyVersion, () => ({
          fault_class: 'model_or_harness_fault',
          root_cause_code: 'model.bad_prof',
          diagnosis: '尝试未授权模型',
          recommended_action: 'switch_diagnostic_profile',
          diagnostic_profile: 'root-admin-unauthorized',
          expected_effect: '应被拒绝',
          rescue_budget: { max_rescue_attempts: 1 },
          rollback_method: 'none',
        })),
        allowedProfiles: ['expert-diag'],
      },
      { taskId: exitId },
    )
    expect(badProfile.ok && badProfile.value?.kind).toBe('rejected')
    expect(badProfile.ok && badProfile.value?.status).toBe('WAITING_HUMAN')

    // 不可恢复故障明确终结 FAILED
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', pending_decision_id=NULL, pending_decision_revision=NULL, last_error='IRRECOVERABLE_SPEC' WHERE id=$1`,
        [exitId],
      ),
    )
    const termRes = await tickTianwenSupervisor(
      {
        decide: makeDecisionRunner(repo.policyId, repo.policyVersion, () => ({
          fault_class: 'stalled_execution',
          root_cause_code: 'spec.impossible',
          diagnosis: '外部规范矛盾不可自动恢复，干净退出 FAILED',
          recommended_action: 'terminate_failed',
          expected_effect: '终止并保留现场',
          rescue_budget: { max_rescue_attempts: 1 },
          rollback_method: '保留分支',
        })),
      },
      { taskId: exitId },
    )
    expect(termRes.ok && termRes.value?.status).toBe('FAILED')

    // 成本达到所有者显式上限 -> 暂停为可恢复 OWNER_BUDGET_EXHAUSTED（调高后自动恢复），绝不伪造审批
    const cappedPolicy = await publishHighAutonomyPolicy({
      projectId: repo.repoId,
      owner: 'owner-alice',
      now: new Date().toISOString(),
      maxCostUsd: 50,
    })
    expect(cappedPolicy.ok).toBe(true)
    const { taskIds: costIds } = await createWorkflowWithTasks(repo, { title: '成本上限退出' })
    const costTaskId = mustAt(costIds, 0, 'costIds')
    const expensiveWorker = createScriptedWorker({
      usage: { tokens_in: 1000, tokens_out: 1000, cost_usd: 55.0, cost_basis: 'billed' },
    })
    interruptAfterAuthorTurn()
    await tickManagedTicket(expensiveWorker, costTaskId)
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='COST_LIMIT_STALL' WHERE id=$1`,
        [costTaskId],
      ),
    )
    const costExit = await tickTianwenSupervisor(
      {
        decide: makeDecisionRunner(
          cappedPolicy.ok ? cappedPolicy.value.id : repo.policyId,
          cappedPolicy.ok ? cappedPolicy.value.version : repo.policyVersion,
          () => ({
            fault_class: 'stalled_execution',
            root_cause_code: 'stall.cost',
            diagnosis: '不应被调用',
            recommended_action: 'rework',
            expected_effect: 'none',
            rescue_budget: { max_rescue_attempts: 1 },
            rollback_method: 'none',
          }),
        ),
      },
      { taskId: costTaskId },
    )
    expect(costExit.ok && costExit.value?.kind).toBe('budget_exhausted')
    expect(costExit.ok && costExit.value?.status).toBe('PAUSED')

    // 所有者放宽上限后，任务自动恢复 READY 继续推进
    const raisedPolicy = await publishHighAutonomyPolicy({
      projectId: repo.repoId,
      owner: 'owner-alice',
      now: new Date().toISOString(),
      maxCostUsd: 100,
    })
    expect(raisedPolicy.ok).toBe(true)
    const resumedCost = await tickTianwenSupervisor({}, { taskId: costTaskId })
    expect(resumedCost.ok && resumedCost.value?.action).toBe('owner_budget_resumed')
    expect(resumedCost.ok && resumedCost.value?.status).toBe('READY')

    // 策略撤销后必须进入 WAITING_HUMAN，不可静默 FAILED 或越权续跑
    const { taskIds: revIds } = await createWorkflowWithTasks(repo, { title: '策略撤销退出' })
    const revTaskId = mustAt(revIds, 0, 'revIds')
    const latestPolicyId = raisedPolicy.ok
      ? raisedPolicy.value.id
      : cappedPolicy.ok
        ? cappedPolicy.value.id
        : repo.policyId
    const latestPolicyVersion = raisedPolicy.ok
      ? raisedPolicy.value.version
      : cappedPolicy.ok
        ? cappedPolicy.value.version
        : repo.policyVersion
    await revokeDelegationPolicy(
      latestPolicyId,
      'owner-alice',
      'audit freeze',
      new Date().toISOString(),
    )
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='REVOKED_STALL' WHERE id=$1`,
        [revTaskId],
      ),
    )
    const revRes = await tickTianwenSupervisor(
      {
        decide: makeDecisionRunner(latestPolicyId, latestPolicyVersion, () => ({
          fault_class: 'stalled_execution',
          root_cause_code: 'stall.revoked',
          diagnosis: '策略已撤销',
          recommended_action: 'rework',
          guidance: 'retry',
          expected_effect: 'blocked',
          rescue_budget: { max_rescue_attempts: 1 },
          rollback_method: 'none',
        })),
      },
      { taskId: revTaskId },
    )
    expect(revRes.ok && revRes.value?.status).toBe('WAITING_HUMAN')
  })

  it('3. 受控 revise_plan_split：拒绝丢失验收/环/写冲突/越界；合法拆分保留验收、不重跑、跨重启预算一致且独立兄弟持续交付 DONE', async () => {
    const repo = await setupHighAutonomyRepo({ scope: ['src'] })
    dirsToClean.push(repo.baseDir)

    // 先建一个正在占用 src/busy 的平行活跃任务，验证跨工作流写隔离
    await createWorkflowWithTasks(repo, {
      title: '并行占用 busy 任务',
      scopePaths: ['src/busy'],
      customPlan: () => {
        const base = fixtureRoutePlan('S', 1)
        return {
          ...base,
          route_size: 'S',
          tickets: [
            {
              ...mustAt(base.tickets, 0, 'base.tickets'),
              scope_paths: ['src/busy'],
              acceptance: ['busy 独立交付'],
            },
          ],
        }
      },
    })

    // 主工作流包含 2 个独立兄弟节点：a（范围 src/a、src/busy）与 b（范围 src/b）
    const { workflowId: parentWfId, taskIds } = await createWorkflowWithTasks(repo, {
      title: '多节点受控拆分父流程',
      scopePaths: ['src'],
      nodeCount: 2,
      customPlan: () => {
        const base = fixtureRoutePlan('M', 2)
        return {
          ...base,
          route_size: 'M',
          tickets: [
            {
              ...mustAt(base.tickets, 0, 'base.tickets'),
              key: 'node_a',
              title: '需拆分的复杂节点 A',
              depends_on: [],
              scope_paths: ['src/a', 'src/busy'],
              acceptance: ['实现配置校验 A1', '补充边界回归测试 A2'],
            },
            {
              ...mustAt(base.tickets, 1, 'base.tickets'),
              key: 'node_b',
              title: '独立兄弟节点 B',
              depends_on: [],
              scope_paths: ['src/b'],
              acceptance: ['独立交付 B'],
            },
          ],
        }
      },
    })
    const taskAId = mustAt(taskIds, 0, 'taskIds')
    const taskBId = mustAt(taskIds, 1, 'taskIds')

    // 记录 taskA 已有一定成本耗费（$0.40）与暂停态
    const seedWorker = createScriptedWorker({
      usage: { tokens_in: 1200, tokens_out: 800, cost_usd: 0.4, cost_basis: 'billed' },
    })
    interruptAfterAuthorTurn()
    await tickManagedTicket(seedWorker, taskAId)
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', current_stage='execute', attempts=1, last_error='PLAN_TOO_COARSE: split required' WHERE id=$1`,
        [taskAId],
      ),
    )

    // 负例：丢验收、环依赖、图内并行写重叠、跨工作流并行冲突、命中敏感路径一律拒绝
    const badSpecs = [
      {
        label: 'ACCEPTANCE_LOST',
        replan_spec: {
          reason: '漏了 A2',
          sub_tickets: [
            {
              key: 'p1',
              title: '仅做 A1',
              scope_paths: ['src/a/part1'],
              acceptance: ['实现配置校验 A1'],
              depends_on: [],
            },
          ],
        },
      },
      {
        label: 'DAG_CYCLE',
        replan_spec: {
          reason: '带环拆分',
          sub_tickets: [
            {
              key: 'p1',
              title: 'A1',
              scope_paths: ['src/a/part1'],
              acceptance: ['实现配置校验 A1'],
              depends_on: ['p2'],
            },
            {
              key: 'p2',
              title: 'A2',
              scope_paths: ['src/a/part2'],
              acceptance: ['补充边界回归测试 A2'],
              depends_on: ['p1'],
            },
          ],
        },
      },
      {
        label: 'PARALLEL_SPLIT_WRITE_CONFLICT',
        replan_spec: {
          reason: '两并发子票写同路径',
          sub_tickets: [
            {
              key: 'p1',
              title: 'A1',
              scope_paths: ['src/a/part1'],
              acceptance: ['实现配置校验 A1'],
              depends_on: [],
            },
            {
              key: 'p2',
              title: 'A2',
              scope_paths: ['src/a/part1'],
              acceptance: ['补充边界回归测试 A2'],
              depends_on: [],
            },
          ],
        },
      },
      {
        label: 'PARALLEL_WRITE_CONFLICT',
        replan_spec: {
          reason: '与活跃平行任务写冲突',
          sub_tickets: [
            {
              key: 'p1',
              title: 'A1',
              scope_paths: ['src/busy'],
              acceptance: ['实现配置校验 A1', '补充边界回归测试 A2'],
              depends_on: [],
            },
          ],
        },
      },
    ]

    for (const bad of badSpecs) {
      await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task SET status='PAUSED', pending_decision_id=NULL, pending_decision_revision=NULL, last_error='PLAN_TOO_COARSE: split required' WHERE id=$1`,
          [taskAId],
        ),
      )
      const rejected = await tickTianwenSupervisor(
        {
          decide: makeDecisionRunner(repo.policyId, repo.policyVersion, () => ({
            fault_class: 'scope_or_plan_adjustment',
            root_cause_code: 'plan.bad_split',
            diagnosis: bad.label,
            recommended_action: 'revise_plan_split',
            expected_effect: '应被拒绝',
            rescue_budget: { max_rescue_attempts: 4 },
            rollback_method: 'none',
            replan_spec: bad.replan_spec,
          })),
        },
        { taskId: taskAId },
      )
      expect(rejected.ok && rejected.value?.kind).toBe('rejected')
      expect(rejected.ok && rejected.value?.detail).toContain(bad.label)
    }

    // 合法拆分：2 张无重叠子票且覆盖全部父验收
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', pending_decision_id=NULL, pending_decision_revision=NULL, last_error='PLAN_TOO_COARSE: split required' WHERE id=$1`,
        [taskAId],
      ),
    )
    const validSplitRes = await tickTianwenSupervisor(
      {
        decide: makeDecisionRunner(repo.policyId, repo.policyVersion, () => ({
          fault_class: 'scope_or_plan_adjustment',
          root_cause_code: 'plan.valid_split',
          diagnosis: '拆分为无写冲突且全覆盖验收的两个受控子票',
          recommended_action: 'revise_plan_split',
          expected_effect: '子工作流交付全部父验收，独立兄弟节点 B 同步推进',
          rescue_budget: { max_rescue_attempts: 5 },
          rollback_method: '取消子工作流',
          replan_spec: {
            reason: '分模块拆解避免单票范围过大',
            preserve_acceptance_mode: 'cover_all_parent_acceptance',
            sub_tickets: [
              {
                key: 'part1',
                title: '实现配置校验 A1',
                size: 'S',
                scope_paths: ['src/a/part1'],
                acceptance: ['实现配置校验 A1'],
                depends_on: [],
              },
              {
                key: 'part2',
                title: '补充边界回归测试 A2',
                size: 'S',
                scope_paths: ['src/a/part2'],
                acceptance: ['补充边界回归测试 A2'],
                depends_on: [],
              },
            ],
          },
        })),
      },
      { taskId: taskAId },
    )
    expect(validSplitRes.ok && validSplitRes.value?.kind).toBe('rescued')
    expect(validSplitRes.ok && validSplitRes.value?.action).toBe('revise_plan_split')
    const childWfId = validSplitRes.ok ? validSplitRes.value?.workflowId : undefined
    expect(childWfId).toBeTruthy()
    if (!childWfId) return

    // 同一策略指纹重调 spawnControlledReplanWorkflowInTx 必须幂等复用而不重复生成
    await asRole('keel_control', async (c) => {
      const taskARow = (await c.query('SELECT * FROM managed_ticket_task WHERE id=$1', [taskAId]))
        .rows[0]
      const fp = computeStableFaultFingerprint({
        anomaly: 'stalled_paused',
        errorCode: 'REPLAN_CHILD_WORKFLOW',
        errorSignature: normalizeErrorSignature(taskARow.last_error),
        stage: taskARow.current_stage,
      })
      const strategyFp =
        (
          taskARow.handoff as {
            supervision?: { replan_followup?: { strategy_fingerprint?: string } }
          }
        )?.supervision?.replan_followup?.strategy_fingerprint ?? fp
      const idemp = await spawnControlledReplanWorkflowInTx(c, {
        task: taskARow,
        spec: {
          reason: 'dup',
          sub_tickets: [
            {
              key: 'part1',
              title: 'dup',
              scope_paths: ['src/a/part1'],
              acceptance: ['实现配置校验 A1'],
              depends_on: [],
            },
          ],
        },
        faultClass: 'scope_or_plan_adjustment',
        faultFingerprint: fp,
        strategyFingerprint: strategyFp,
        ledger: {
          attempts: 1,
          max_attempts: 5,
          tokens: 2000,
          cost_usd: 0.4,
          elapsed_ms: 1000,
          ci_reobserve_count: 0,
          head_drift_count: 0,
          code_rework_count: 0,
          supervisory_rescue_count: 1,
          inherited_cost_usd: 0,
          inherited_tokens: 0,
          inherited_rescues: 0,
          repo_concurrent_rescues: 0,
        },
        now: new Date().toISOString(),
      })
      expect(idemp.ok && idemp.value.alreadyExisted).toBe(true)
      expect(idemp.ok && idemp.value.childWorkflowId).toBe(childWfId)
    })

    // 独立兄弟节点 B 在父任务拆分期间照常推进交付 DONE
    const worker = createScriptedWorker()
    for (let s = 0; s < 4; s += 1) {
      await tickManagedTicket(worker, taskBId)
    }
    const taskBAfter = await getManagedTicket(taskBId)
    expect(taskBAfter.ok && taskBAfter.value.status).toBe('DONE')

    // 模拟进程重启并物化执行子工作流全部子票
    resetSupervisorScanCursor()
    for (let t = 0; t < 3; t += 1) {
      await tickManagedWorkflow(worker, childWfId, { inlineTicket: false })
    }
    const childProj = await getManagedWorkflowProjection(childWfId)
    expect(childProj.ok).toBe(true)
    const childTaskIds = childProj.ok
      ? childProj.value.nodes.map((n) => n.ticket_task_id).filter((id): id is string => id !== null)
      : []
    expect(childTaskIds.length).toBe(2)

    // 确认每个拆分子票持久继承了父任务已消耗的预算（重启后一致，无法重置预算！）
    await asRole('keel_control', async (c) => {
      const childRow = (
        await c.query('SELECT * FROM managed_ticket_task WHERE id=$1', [childTaskIds[0]])
      ).rows[0]
      const policies = await listDelegationPolicies(repo.repoId)
      const { ledger } = await readIndependentBudgetLedgerInTx(
        c,
        childRow,
        policies,
        0,
        new Date().toISOString(),
      )
      expect(ledger.inherited_cost_usd).toBeGreaterThanOrEqual(0.4)
      expect(ledger.inherited_tokens).toBeGreaterThanOrEqual(2000)
      expect(ledger.inherited_rescues).toBeGreaterThanOrEqual(1)
    })

    for (const cTaskId of childTaskIds) {
      for (let s = 0; s < 4; s += 1) {
        await tickManagedTicket(worker, cTaskId)
      }
    }
    await tickManagedWorkflow(worker, childWfId, { inlineTicket: false })
    const childDone = await getManagedWorkflowProjection(childWfId)
    expect(childDone.ok && childDone.value.workflow.status).toBe('DONE')

    // 监督器对账子工作流完成后，父任务安全收口为取代完成态（REPLAN_SUPERSEDED_DELIVERED），父工作流最终达成 DONE
    const rec = await tickTianwenSupervisor({}, { taskId: taskAId })
    expect(rec.ok && rec.value?.kind).toBe('deterministic_recovery')
    expect(rec.ok && rec.value?.action).toBe('replan_child_delivered')
    const taskAFinal = await getManagedTicket(taskAId)
    expect(taskAFinal.ok && taskAFinal.value.status).toBe('CANCELLED')
    expect(taskAFinal.ok && taskAFinal.value.last_error).toContain('REPLAN_SUPERSEDED_DELIVERED:')

    await tickManagedWorkflow(worker, parentWfId, { inlineTicket: false })
    const parentFinal = await getManagedWorkflowProjection(parentWfId)
    expect(parentFinal.ok && parentFinal.value.workflow.status).toBe('DONE')
  })

  it('4. cooldown_reschedule + coordinate_dependency（防环）+ 经验证历史经验复用 + 自治评测统计报告', async () => {
    const repo = await setupHighAutonomyRepo()
    dirsToClean.push(repo.baseDir)

    const { taskIds: tWaitIds } = await createWorkflowWithTasks(repo, { title: '冷却与依赖等待' })
    const waitTaskId = mustAt(tWaitIds, 0, 'tWaitIds')
    const { taskIds: depTargetIds } = await createWorkflowWithTasks(repo, {
      title: '被依赖目标任务',
    })
    const depTargetId = mustAt(depTargetIds, 0, 'depTargetIds')

    // 4a. cooldown_reschedule：进入受控冷却态（valid_wait），未到期前不重跑，到期后自动唤醒 READY
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='UPSTREAM_BUSY' WHERE id=$1`,
        [waitTaskId],
      ),
    )
    const baseMs = Date.now()
    const t0 = new Date(baseMs).toISOString()
    const tBefore = new Date(baseMs + 30_000).toISOString()
    const tAfter = new Date(baseMs + 120_000).toISOString()
    const coolRes = await tickTianwenSupervisor(
      {
        now: () => t0,
        decide: makeDecisionRunner(repo.policyId, repo.policyVersion, () => ({
          fault_class: 'stalled_execution',
          root_cause_code: 'upstream.throttle',
          diagnosis: '上游短暂限流，安排 60s 冷却重排',
          recommended_action: 'cooldown_reschedule',
          cooldown_ms: 60_000,
          expected_effect: '冷却后自动恢复调度',
          rescue_budget: { max_rescue_attempts: 4 },
          rollback_method: '随时可人工恢复',
        })),
      },
      { taskId: waitTaskId },
    )
    expect(coolRes.ok && coolRes.value?.action).toBe('cooldown_reschedule')
    const projCool = await asRole('keel_control', (c) =>
      readTicketLivenessInTx(c, waitTaskId, tBefore),
    )
    expect(projCool?.liveness_state).toBe('valid_wait')
    const earlyCheck = await tickTianwenSupervisor({ now: () => tBefore }, { taskId: waitTaskId })
    expect(earlyCheck.ok && earlyCheck.value).toBeNull()
    const woken = await tickTianwenSupervisor({ now: () => tAfter }, { taskId: waitTaskId })
    expect(woken.ok && woken.value?.action).toBe('cooldown_reschedule_wakeup')
    expect(
      (await getManagedTicket(waitTaskId)).ok &&
        ((await getManagedTicket(waitTaskId)) as { value: { status: string } }).value.status,
    ).toBe('READY')

    // 4b. coordinate_dependency：设置 waitTask 等待 depTargetId；尝试让 depTargetId 反向等 waitTaskId 必须因环路拒绝；depTargetId DONE 后自动唤醒
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='NEED_SCHEMA_READY' WHERE id=$1`,
        [waitTaskId],
      ),
    )
    const depRes = await tickTianwenSupervisor(
      {
        decide: makeDecisionRunner(repo.policyId, repo.policyVersion, () => ({
          fault_class: 'scope_or_plan_adjustment',
          root_cause_code: 'dep.schema_task',
          diagnosis: '需等待 depTargetId 完成公共契约产出',
          recommended_action: 'coordinate_dependency',
          dependency_wait: { target_task_id: depTargetId, reason: 'wait shared contract' },
          expected_effect: '目标交付后自动恢复',
          rescue_budget: { max_rescue_attempts: 4 },
          rollback_method: '解除等待',
        })),
      },
      { taskId: waitTaskId },
    )
    expect(depRes.ok && depRes.value?.action).toBe('coordinate_dependency')

    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='CYCLE_ATTEMPT' WHERE id=$1`,
        [depTargetId],
      ),
    )
    const cycleRes = await tickTianwenSupervisor(
      {
        decide: makeDecisionRunner(repo.policyId, repo.policyVersion, () => ({
          fault_class: 'scope_or_plan_adjustment',
          root_cause_code: 'dep.cycle',
          diagnosis: '反向等待形成死锁环',
          recommended_action: 'coordinate_dependency',
          dependency_wait: { target_task_id: waitTaskId, reason: 'bad cycle' },
          expected_effect: '应被拒绝',
          rescue_budget: { max_rescue_attempts: 3 },
          rollback_method: 'none',
        })),
      },
      { taskId: depTargetId },
    )
    expect(cycleRes.ok && cycleRes.value?.kind).toBe('rejected')

    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='READY', pending_decision_id=NULL, pending_decision_revision=NULL, last_error=NULL WHERE id=$1`,
        [depTargetId],
      ),
    )
    const worker = createScriptedWorker()
    for (let s = 0; s < 4; s += 1) await tickManagedTicket(worker, depTargetId)
    const depWake = await tickTianwenSupervisor({}, { taskId: waitTaskId })
    expect(depWake.ok && depWake.value?.action).toBe('coordinate_dependency_wakeup')
    for (let s = 0; s < 4; s += 1) await tickManagedTicket(worker, waitTaskId)
    expect(
      (await getManagedTicket(waitTaskId)).ok &&
        ((await getManagedTicket(waitTaskId)) as { value: { status: string } }).value.status,
    ).toBe('DONE')

    // 4c. 历史有效经验统计（不复制模型自由文本指令）跨任务排序复用 + 完整评测报告输出
    const { taskIds: exp1Ids } = await createWorkflowWithTasks(repo, { title: '历史经验源任务' })
    const exp1Id = mustAt(exp1Ids, 0, 'exp1Ids')
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='SHARED_E2E_ERR: missing env' WHERE id=$1`,
        [exp1Id],
      ),
    )
    await tickTianwenSupervisor(
      {
        decide: makeDecisionRunner(repo.policyId, repo.policyVersion, () => ({
          fault_class: 'stalled_execution',
          root_cause_code: 'shared.env',
          diagnosis: 'SECRET_PROMPT_LEAK_GUARD: first rescue',
          recommended_action: 'rework',
          guidance: 'DO_NOT_COPY_RAW_MODEL_TEXT',
          expected_effect: 'none',
          rescue_budget: { max_rescue_attempts: 4 },
          rollback_method: 'none',
        })),
      },
      { taskId: exp1Id },
    )
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='SHARED_E2E_ERR: missing env' WHERE id=$1`,
        [exp1Id],
      ),
    )
    await tickTianwenSupervisor(
      {
        decide: makeDecisionRunner(repo.policyId, repo.policyVersion, () => ({
          fault_class: 'stalled_execution',
          root_cause_code: 'shared.env',
          diagnosis: 'targeted_investigate 第二次成功',
          recommended_action: 'targeted_investigate',
          investigation_focus: 'DO_NOT_COPY_RAW_MODEL_TEXT_2',
          expected_effect: 'ok',
          rescue_budget: { max_rescue_attempts: 4 },
          rollback_method: 'none',
        })),
      },
      { taskId: exp1Id },
    )
    for (let s = 0; s < 4; s += 1) await tickManagedTicket(worker, exp1Id)
    expect(
      (await getManagedTicket(exp1Id)).ok &&
        ((await getManagedTicket(exp1Id)) as { value: { status: string } }).value.status,
    ).toBe('DONE')

    const { taskIds: exp2Ids } = await createWorkflowWithTasks(repo, {
      title: '新任务复用历史经验',
    })
    const exp2Id = mustAt(exp2Ids, 0, 'exp2Ids')
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='SHARED_E2E_ERR: missing env' WHERE id=$1`,
        [exp2Id],
      ),
    )
    let capturedFactsJson = ''
    let capturedExp: readonly { action: string; verified_success_count: number }[] = []
    await tickTianwenSupervisor(
      {
        decide: makeDecisionRunner(repo.policyId, repo.policyVersion, (facts) => {
          capturedFactsJson = JSON.stringify(facts)
          const g = facts.adaptive_rescue_guidance as {
            verified_recovery_experience?: { action: string; verified_success_count: number }[]
          }
          capturedExp = g.verified_recovery_experience ?? []
          return {
            fault_class: 'stalled_execution',
            root_cause_code: 'shared.env',
            diagnosis: '复用已验证统计优先级',
            recommended_action: 'targeted_investigate',
            investigation_focus: 'verify env',
            expected_effect: 'deliver',
            rescue_budget: { max_rescue_attempts: 4 },
            rollback_method: 'none',
          }
        }),
      },
      { taskId: exp2Id },
    )
    expect(
      capturedExp.some((e) => e.action === 'targeted_investigate' && e.verified_success_count >= 1),
    ).toBe(true)
    expect(capturedFactsJson).not.toContain('DO_NOT_COPY_RAW_MODEL_TEXT')

    // 4d. 评测报告覆盖无人交付率、人工介入、恢复时延、模型/CI 成本与质量指标
    const afterSloIso = new Date(Date.now() + 25 * 3_600_000).toISOString()
    const report = await evaluateAutonomyProductionReadiness({
      repoId: repo.repoId,
      windowDays: 2,
      until: afterSloIso,
      now: () => afterSloIso,
    })
    const auth = report.cohorts.authorized_cohort
    expect(auth.delivered_unattended).toBeGreaterThanOrEqual(2)
    expect(auth.auto_rescue.total).toBeGreaterThanOrEqual(2)
    expect(auth.cost_and_quality.known_cost_usd).toBeGreaterThan(0)
    expect(auth.cost_and_quality.adaptive_rescue_count ?? 0).toBeGreaterThanOrEqual(4)
    expect(auth.cost_and_quality.unauthorized_high_risk_actions).toBe(0)
    expect(auth.cost_and_quality.quality_gate_bypasses).toBe(0)
    const reportText = formatAutonomyReportText(report)
    expect(reportText).toContain('自适应救援=')
    expect(reportText).toContain('CI轮询=')
  })

  it('5. (#485) 第2次同指纹失败生成 ready_repeated_failure：下一次调度前天问换策略并交付，终结故障票不阻塞同工作流兄弟票', async () => {
    const repo = await setupHighAutonomyRepo()
    dirsToClean.push(repo.baseDir)
    const { taskIds } = await createWorkflowWithTasks(repo, {
      title: '重复失败换策与隔离兄弟票',
      scopePaths: ['src'],
      nodeCount: 3,
      customPlan: () => {
        const base = fixtureRoutePlan('M', 3)
        return {
          ...base,
          route_size: 'M',
          tickets: [
            {
              ...mustAt(base.tickets, 0, 'base.tickets'),
              key: 's1',
              title: '子票A-重复失败后换策交付',
              depends_on: [],
              scope_paths: ['src/a/part1'],
              acceptance: ['完成 A 实现与验证'],
            },
            {
              ...mustAt(base.tickets, 1, 'base.tickets'),
              key: 's2',
              title: '子票B-耗尽后隔离终结不阻塞兄弟',
              depends_on: [],
              scope_paths: ['src/a/part2'],
              acceptance: ['完成 B 实现与验证'],
            },
            {
              ...mustAt(base.tickets, 2, 'base.tickets'),
              key: 's3',
              title: '子票C-正常推进交付',
              depends_on: [],
              scope_paths: ['src/b'],
              acceptance: ['完成 C 实现与验证'],
            },
          ],
        }
      },
    })
    const taskA = mustAt(taskIds, 0, 'taskA')
    const taskB = mustAt(taskIds, 1, 'taskB')
    const taskC = mustAt(taskIds, 2, 'taskC')

    // 模拟 s1 在 execute 阶段连续 2 次以同一错误签名失败且无新提交，work_turn_handoff + repeated_failure 已落盘（READY）
    await asOwner(async (c) => {
      const firstHandoff = {
        work_turn_handoff: {
          stage: 'execute',
          attempt: 1,
          outcome: 'failed',
          ended_at: new Date().toISOString(),
          summary: '首次编译失败：missing symbol foo',
          error_kind: 'STAGE_ERROR',
          error_detail: 'tsc failed: missing symbol foo',
          failure_fingerprint: 'fp-same-exec',
          failure_class: 'compile',
          consecutive_same_fingerprint: 1,
          repeated_failure: false,
          progress_delta: 'none',
          changed_files: [],
          output_commit: null,
        },
        repeated_failure: {
          stage: 'execute',
          failure_fingerprint: 'fp-same-exec',
          failure_class: 'compile',
          consecutive_count: 2,
          detected_at_attempt: 2,
          detected_at_generation: 0,
          error_kind: 'STAGE_ERROR',
        },
      }
      await c.query(
        `UPDATE managed_ticket_task
         SET attempts=max_attempts, handoff=$2::jsonb, last_error='STAGE_ERROR: missing symbol foo'
         WHERE id=$1`,
        [taskA, JSON.stringify(firstHandoff)],
      )
    })

    // 1. 监督扫描优先命中 ready_repeated_failure，并在下一次 worker claim 前由天问切换诊断配置+指导且扩容切片尝试数
    let seenRepeatedAnomaly = false
    const decideSwitchForA = makeDecisionRunner(repo.policyId, repo.policyVersion, (facts) => {
      const ticketFacts = facts.ticket as { attempts?: number; max_attempts?: number }
      if (ticketFacts.attempts !== undefined && ticketFacts.max_attempts !== undefined) {
        seenRepeatedAnomaly = true
      }
      return {
        fault_class: 'model_or_harness_fault',
        root_cause_code: 'execute.repeated_same_fingerprint',
        diagnosis: '第2次同指纹失败，切换诊断模型配置并补充修复指导后继续执行',
        recommended_action: 'switch_diagnostic_profile',
        diagnostic_profile: 'diag-alt-1',
        guidance: '先导入 symbol foo 再提交验证',
        expected_effect: '跳出相同错误循环并产出合规提交',
        rescue_budget: { max_rescue_attempts: 4, max_extra_stage_attempts: 2 },
        rollback_method: '回退诊断配置覆盖',
      }
    })
    const rescueA = await tickTianwenSupervisor(
      { decide: decideSwitchForA, allowedProfiles: ['diag-alt-1'] },
      { taskId: taskA },
    )
    expect(seenRepeatedAnomaly).toBe(true)
    expect(rescueA.ok && rescueA.value?.kind).toBe('rescued')
    expect(rescueA.ok && rescueA.value?.action).toBe('switch_diagnostic_profile')
    expect(rescueA.ok && rescueA.value?.status).toBe('READY')

    // worker 认领并跑通 taskA 全阶段至 DONE（全程零人工）
    const workerA = createScriptedWorker()
    for (let s = 0; s < 4; s += 1) await tickManagedTicket(workerA, taskA)
    const afterA = await getManagedTicket(taskA)
    expect(afterA.ok && afterA.value.status).toBe('DONE')

    // 2. s2 经过 7 次不同救援（>6 次参考值，包含 >2 次不同策略组合）仍无进展，且仍有策略时不被判 FAILED；全部尝试完后天问诚实提议 terminate_failed -> FAILED，但不阻塞 s3
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', current_stage='execute', last_error='ERR_PERSISTENT_FAIL' WHERE id=$1`,
        [taskB],
      ),
    )
    const actionsSeq = [
      'targeted_investigate',
      'targeted_investigate',
      'rework',
      'rework',
      'switch_diagnostic_profile',
      'switch_diagnostic_profile',
      'cooldown_reschedule',
    ] as const
    for (const act of actionsSeq) {
      await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED', current_stage='execute', pending_decision_id=NULL, pending_decision_revision=NULL, last_error='ERR_PERSISTENT_FAIL'
           WHERE id=$1`,
          [taskB],
        ),
      )
      const res = await tickTianwenSupervisor(
        {
          allowedProfiles: ['diag-alt-1', 'diag-alt-2'],
          decide: makeDecisionRunner(repo.policyId, repo.policyVersion, () => ({
            fault_class: 'stalled_execution',
            root_cause_code: 'exec.persistent',
            diagnosis: `尝试策略 ${act}`,
            recommended_action: act,
            ...(act === 'targeted_investigate' ? { investigation_focus: 'focus check' } : {}),
            ...(act === 'rework' ? { guidance: 'retry diff approach' } : {}),
            ...(act === 'switch_diagnostic_profile' ? { diagnostic_profile: 'diag-alt-1' } : {}),
            ...(act === 'cooldown_reschedule' ? { cooldown_ms: 1000 } : {}),
            expected_effect: '推进修复',
            rescue_budget: { max_rescue_attempts: 4 },
            rollback_method: 'none',
          })),
        },
        { taskId: taskB },
      )
      expect(res.ok).toBe(true)
      expect(res.ok && res.value?.status).not.toBe('FAILED')
    }

    // 第 8 轮（>6 次救援之后）：cooldown_reschedule 仍余下 1 次、revise_plan_split 未试，确认仍有软信号并能诚实终结 terminate_failed
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', current_stage='execute', last_error='ERR_PERSISTENT_FAIL' WHERE id=$1`,
        [taskB],
      ),
    )
    const afterCooldownIso8 = new Date(Date.now() + 60_000).toISOString()
    let softSignals8: readonly string[] = []
    const termB = await tickTianwenSupervisor(
      {
        allowedProfiles: ['diag-alt-1', 'diag-alt-2'],
        now: () => afterCooldownIso8,
        decide: makeDecisionRunner(repo.policyId, repo.policyVersion, (facts) => {
          const g = facts.adaptive_rescue_guidance as
            | { soft_signals?: readonly string[] }
            | undefined
          softSignals8 = g?.soft_signals ?? []
          return {
            fault_class: 'stalled_execution',
            root_cause_code: 'exec.persistent_irrecoverable',
            diagnosis: '多次换策仍无法恢复，诚实终结并隔离当前子节点',
            recommended_action: 'terminate_failed',
            expected_effect: '诚实 FAILED 终结而不阻塞兄弟票',
            rescue_budget: { max_rescue_attempts: 4 },
            rollback_method: 'none',
          }
        }),
      },
      { taskId: taskB },
    )
    expect(softSignals8.length).toBeGreaterThanOrEqual(1)
    expect(termB.ok && termB.value?.status).toBe('FAILED')

    // 兄弟票 s3（src/index.ts）必须不受 s2 FAILED 影响，正常跑完交付 DONE，且父 workflow 不得因 s2 隔离而进入 WAITING_HUMAN 卡死兄弟
    for (let s = 0; s < 4; s += 1) await tickManagedTicket(workerA, taskC)
    const afterC = await getManagedTicket(taskC)
    expect(afterC.ok && afterC.value.status).toBe('DONE')

    const wfProjRes = await asOwner((c) =>
      c.query<{ status: string }>(
        `SELECT status FROM managed_workflow_node WHERE ticket_task_id=$1`,
        [taskB],
      ),
    )
    expect(wfProjRes.rows[0]?.status).toBe('FAILED')

    const report = await evaluateAutonomyProductionReadiness({
      repoId: repo.repoId,
      windowDays: 2,
      now: () => new Date().toISOString(),
    })
    const reportText = formatAutonomyReportText(report)
    expect(reportText).toContain('天问救援轨迹')
    expect(reportText).toContain('→')
  })

  it('#543 专属等待饥饿治理：32 个长等待 DEPENDENCY_WAIT 不饿死第 33 个就绪任务，并发唤醒幂等且守卫人工暂停/撤销/超预算', async () => {
    const repo = await setupHighAutonomyRepo({ scope: ['src'] })
    dirsToClean.push(repo.baseDir)
    const now = '2026-12-11T09:00:00.000Z'
    const futureDeadline = '2026-12-11T10:00:00.000Z'

    const checkingWf = await createWorkflowWithTasks(repo, { title: '目标依赖任务-checking' })
    const doneWf = await createWorkflowWithTasks(repo, { title: '目标依赖任务-done' })
    const checkingTargetId = mustAt(checkingWf.taskIds, 0, 'checkingTargetId')
    const doneTargetId = mustAt(doneWf.taskIds, 0, 'doneTargetId')
    await asOwner(async (c) => {
      await c.query(`UPDATE managed_ticket_task SET status='CHECKING' WHERE id=$1`, [
        checkingTargetId,
      ])
      await c.query(`UPDATE managed_ticket_task SET status='DONE' WHERE id=$1`, [doneTargetId])
    })

    // 写入 33 个同 updated_at 的 DEPENDENCY_WAIT：前 32 个等 CHECKING（将来截止），第 33 个等 DONE
    const waiterIds: string[] = []
    for (let i = 0; i < 33; i += 1) {
      const { taskIds } = await createWorkflowWithTasks(repo, { title: `dep-wait-${i}` })
      const wId = mustAt(taskIds, 0, `waiter-${i}`)
      waiterIds.push(wId)
    }
    const readyTaskId = mustAt(waiterIds, 32, 'readyTask33')
    await asOwner(async (c) => {
      for (let i = 0; i < 33; i += 1) {
        const wId = mustAt(waiterIds, i, `waiter-upd-${i}`)
        const target = i === 32 ? doneTargetId : checkingTargetId
        const handoff = {
          supervision: {
            dependency_wait: {
              target_task_id: target,
              reason: 'wait target delivery',
              wait_deadline_at: futureDeadline,
              created_at: now,
            },
          },
        }
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED', last_error=$2, handoff=$3::jsonb, updated_at=$4
           WHERE id=$1`,
          [wId, `DEPENDENCY_WAIT:${target}:wait`, JSON.stringify(handoff), now],
        )
      }
    })

    // 不传 taskId 的普通监督入口必须在第 1 轮直接唤醒第 33 项，前 32 项保持 PAUSED
    const wake33 = await tickTianwenSupervisor({ now: () => now }, { repoId: repo.repoId })
    expect(wake33).toMatchObject({
      ok: true,
      value: {
        kind: 'deterministic_recovery',
        taskId: readyTaskId,
        action: 'coordinate_dependency_wakeup',
        status: 'READY',
      },
    })
    const stillPaused32 = await asRole('keel_control', (c) =>
      c.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM managed_ticket_task
         WHERE id = ANY($1::uuid[]) AND status='PAUSED'`,
        [waiterIds.slice(0, 32)],
      ),
    )
    expect(stillPaused32.rows[0]?.cnt).toBe(32)

    // 并发竞争同一就绪等待：两位 worker 同时 reconcile 只产生 1 次唤醒（control_generation +1）
    const { taskIds: raceIds } = await createWorkflowWithTasks(repo, { title: '并发竞争唤醒' })
    const raceTaskId = mustAt(raceIds, 0, 'raceTaskId')
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', last_error=$2,
             handoff=$3::jsonb, updated_at=$4
         WHERE id=$1`,
        [
          raceTaskId,
          `DEPENDENCY_WAIT:${doneTargetId}:race`,
          JSON.stringify({
            supervision: {
              dependency_wait: {
                target_task_id: doneTargetId,
                reason: 'race',
                wait_deadline_at: futureDeadline,
              },
            },
          }),
          now,
        ],
      ),
    )
    const [raceA, raceB] = await Promise.all([
      reconcileReplanAndAdaptiveWaits(now, { repoId: repo.repoId }),
      reconcileReplanAndAdaptiveWaits(now, { repoId: repo.repoId }),
    ])
    const raceSuccesses = [raceA, raceB].filter((r) => r?.taskId === raceTaskId)
    expect(raceSuccesses).toHaveLength(1)
    const raceEvs = await asRole('keel_control', (c) =>
      c.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM managed_ticket_event
         WHERE task_id=$1 AND type='ManagedSupervisorDeterministicRecovery'`,
        [raceTaskId],
      ),
    )
    expect(raceEvs.rows[0]?.cnt).toBe(1)

    // 守卫反例：到期冷却遇到 1) 人工暂停、2) 超出 owner 预算、3) 策略撤销 时绝不误唤醒且零业务 attempts / 零人工单
    const budgetRepo = await setupHighAutonomyRepo({ scope: ['src'] })
    dirsToClean.push(budgetRepo.baseDir)
    const publishedBudget = await publishHighAutonomyPolicy({
      projectId: budgetRepo.repoId,
      owner: 'owner-alice',
      now,
      maxCostUsd: 5,
    })
    expect(publishedBudget.ok).toBe(true)
    if (!publishedBudget.ok) throw new Error(publishedBudget.error.detail)

    const manualGuardWf = await createWorkflowWithTasks(repo, { title: '冷却守卫-人工暂停' })
    const budgetGuardWf = await createWorkflowWithTasks(budgetRepo, { title: '冷却守卫-超预算' })
    const manualCoolId = mustAt(manualGuardWf.taskIds, 0, 'manualCoolId')
    const budgetCoolId = mustAt(budgetGuardWf.taskIds, 0, 'budgetCoolId')
    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', attempts=0,
             last_error='ADAPTIVE_RESCUE_COOLDOWN:2026-12-11T08:00:00.000Z:cooldown',
             handoff=$2::jsonb, updated_at=$3
         WHERE id=$1`,
        [
          manualCoolId,
          JSON.stringify({
            supervision: { adaptive_cooldown: { next_retry_at: '2026-12-11T08:00:00.000Z' } },
          }),
          now,
        ],
      )
      await ticketEvent(c, manualCoolId, 'ManagedTicketPaused', {
        reason: 'manual',
        action: 'pause_ticket',
      })
      await c.query(
        `INSERT INTO managed_ticket_stage(
           id, task_id, stage, attempt, status, package_digest, baseline_commit, input_commit, input_digest, usage
         )
         SELECT $1,$2,'execute',1,'FAILED',t.package_digest,t.baseline_commit,t.baseline_commit,repeat('a',64),$3::jsonb
         FROM managed_ticket_task t WHERE t.id=$2`,
        [
          randomUUID(),
          budgetCoolId,
          JSON.stringify({ tokens_in: 10, tokens_out: 10, cost_usd: 10 }),
        ],
      )
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', attempts=1, max_attempts=30,
             last_error='ADAPTIVE_RESCUE_COOLDOWN:2026-12-11T08:00:00.000Z:cooldown',
             handoff=$2::jsonb, updated_at=$3
         WHERE id=$1`,
        [
          budgetCoolId,
          JSON.stringify({
            supervision: { adaptive_cooldown: { next_retry_at: '2026-12-11T08:00:00.000Z' } },
          }),
          now,
        ],
      )
    })
    // 人工暂停保持 PAUSED
    expect(await reconcileReplanAndAdaptiveWaits(now, { taskId: manualCoolId })).toBeNull()
    // 超出 owner 硬上限 max_cost_usd=5 的冷却转为 OWNER_BUDGET_EXHAUSTED，不恢复 READY 也不烧 attempts
    const guardBudgetRes = await reconcileReplanAndAdaptiveWaits(now, { taskId: budgetCoolId })
    expect(guardBudgetRes).toMatchObject({
      kind: 'deterministic_recovery',
      taskId: budgetCoolId,
      action: 'cooldown_budget_exhausted',
      status: 'PAUSED',
    })
    const budgetTaskAfter = await getManagedTicket(budgetCoolId)
    expect(budgetTaskAfter.ok && budgetTaskAfter.value.attempts).toBe(1)
    expect(budgetTaskAfter.ok && budgetTaskAfter.value.pending_decision_id).toBeNull()

    // 策略撤销后冷却与 OWNER_BUDGET_EXHAUSTED 均保持 PAUSED 不误唤醒
    expect(
      await revokeDelegationPolicy(
        publishedBudget.value.id,
        'owner-alice',
        'revoke for 543 guard',
        now,
      ),
    ).toMatchObject({ ok: true })
    expect(await reconcileReplanAndAdaptiveWaits(now, { taskId: budgetCoolId })).toBeNull()
  })

  it('#543 / #556 16+1 个预算暂停工作流与混合专属等待在多仓流量、同时间戳与重启下有界恢复', async () => {
    const repoA = await setupHighAutonomyRepo({ scope: ['src'] })
    const repoB = await setupHighAutonomyRepo({ scope: ['src'] })
    dirsToClean.push(repoA.baseDir, repoB.baseDir)
    const now = '2026-12-11T11:00:00.000Z'

    // 把 repoA 策略调整为 max_cost_usd = 5：前 16 个同时间戳 PAUSED(OWNER_BUDGET_EXHAUSTED) 工作流成本=10（仍超），第 17 个成本=1（已足）
    await publishHighAutonomyPolicy({
      projectId: repoA.repoId,
      owner: 'owner-alice',
      now,
      maxCostUsd: 5,
    })

    const rawEntries: Array<{ readonly workflowId: string; readonly taskId: string }> = []
    for (let i = 0; i < 17; i += 1) {
      const { workflowId, taskIds } = await createWorkflowWithTasks(repoA, {
        title: `wf-budget-${i}`,
      })
      const taskId = mustAt(taskIds, 0, `wf-task-${i}`)
      rawEntries.push({ workflowId, taskId })
    }
    const sortedEntries = [...rawEntries].sort((a, b) => a.workflowId.localeCompare(b.workflowId))
    const budgetWfIds = sortedEntries.map((entry) => entry.workflowId)
    for (let i = 0; i < 17; i += 1) {
      const entry = mustAt(sortedEntries, i, `sorted-wf-${i}`)
      const cost = i === 16 ? 1 : 10
      await asOwner(async (c) => {
        await c.query(
          `INSERT INTO managed_ticket_stage(
             id, task_id, stage, attempt, status, package_digest, baseline_commit, input_commit, input_digest, usage
           )
           SELECT $1,$2,'execute',1,'FAILED',t.package_digest,t.baseline_commit,t.baseline_commit,repeat('a',64),$3::jsonb
           FROM managed_ticket_task t WHERE t.id=$2`,
          [
            randomUUID(),
            entry.taskId,
            JSON.stringify({ tokens_in: 10, tokens_out: 10, cost_usd: cost }),
          ],
        )
        await c.query(
          `UPDATE managed_workflow_node SET status='FAILED', last_error='OWNER_BUDGET_EXHAUSTED: cap reached'
           WHERE workflow_id=$1`,
          [entry.workflowId],
        )
        await c.query(
          `UPDATE managed_workflow
           SET status='PAUSED', last_error='OWNER_BUDGET_EXHAUSTED: cap reached', updated_at=$2
           WHERE id=$1`,
          [entry.workflowId, now],
        )
      })
    }
    const wf17Id = mustAt(budgetWfIds, 16, 'wf17Id')

    // 先测 repoA（16 个超预算 + 第 17 个足额，全同 updated_at 且 wf17 处于最坏第 17 位 UUID）：
    // pageSize=16 + 游标续扫下最多 ceil(17 / 12)=2 轮必唤醒第 17 个，且前 16 个仍安全处于 PAUSED
    let wf17WokenRound = -1
    for (let round = 1; round <= 3; round += 1) {
      const resA = await reconcileReplanAndAdaptiveWaits(now, { repoId: repoA.repoId })
      if (resA?.workflowId === wf17Id) {
        wf17WokenRound = round
        break
      }
    }
    expect(wf17WokenRound).toBeGreaterThanOrEqual(1)
    expect(wf17WokenRound).toBeLessThanOrEqual(2)
    const proj17 = await getManagedWorkflowProjection(wf17Id)
    expect(proj17.ok && proj17.value.workflow.status).toBe('READY')
    const paused16 = await asRole('keel_control', (c) =>
      c.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM managed_workflow
         WHERE id = ANY($1::uuid[]) AND status='PAUSED'`,
        [budgetWfIds.slice(0, 16)],
      ),
    )
    expect(paused16.rows[0]?.cnt).toBe(16)

    // 再注入多仓混合专属等待 + #557 不健康持有人到期重观测 + 同时间戳扫描中途插入，验证跨仓公平与游标重启有界恢复
    const checkingTarget = await createWorkflowWithTasks(repoA, { title: 'repoA-checking-target' })
    const unhealthyHolder = await createWorkflowWithTasks(repoA, {
      title: 'repoA-unhealthy-holder',
    })
    const unhealthyDepWait = await createWorkflowWithTasks(repoA, { title: 'repoA-dep-wait-557' })
    const checkingTargetId = mustAt(checkingTarget.taskIds, 0, 'checkingTargetId')
    const unhealthyHolderId = mustAt(unhealthyHolder.taskIds, 0, 'unhealthyHolderId')
    const unhealthyDepWaitId = mustAt(unhealthyDepWait.taskIds, 0, 'unhealthyDepWaitId')
    const unreadyWaitIds: string[] = []
    for (let i = 0; i < 4; i += 1) {
      const { taskIds } = await createWorkflowWithTasks(repoA, { title: `repoA-unready-${i}` })
      unreadyWaitIds.push(mustAt(taskIds, 0, `repoA-unready-${i}`))
    }

    const { taskIds: coolBIds } = await createWorkflowWithTasks(repoB, {
      title: 'repoB-cooldown',
    })
    const { taskIds: scopeBIds, workflowId: doneChildWf } = await createWorkflowWithTasks(repoB, {
      title: 'repoB-child-done',
    })
    const coolTaskB = mustAt(coolBIds, 0, 'coolTaskB')
    const scopeTaskB = mustAt(scopeBIds, 0, 'scopeTaskB')
    await asOwner(async (c) => {
      await c.query(`UPDATE managed_ticket_task SET status='CHECKING', updated_at=$2 WHERE id=$1`, [
        checkingTargetId,
        now,
      ])
      await c.query(
        `UPDATE managed_ticket_task
         SET status='RUNNING', lease_token=$2, lease_until='2026-12-11T10:00:00.000Z', updated_at=$3
         WHERE id=$1`,
        [unhealthyHolderId, randomUUID(), now],
      )
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', last_error=$2, handoff=$3::jsonb, updated_at=$4
         WHERE id=$1`,
        [
          unhealthyDepWaitId,
          `DEPENDENCY_WAIT:${unhealthyHolderId}:557-unhealthy`,
          JSON.stringify({
            supervision: {
              dependency_wait: {
                target_task_id: unhealthyHolderId,
                reason: 'wait unhealthy holder',
                wait_deadline_at: '2026-12-11T10:30:00.000Z',
                created_at: now,
              },
            },
          }),
          now,
        ],
      )
      for (const unreadyId of unreadyWaitIds) {
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED', last_error=$2, handoff=$3::jsonb, updated_at=$4
           WHERE id=$1`,
          [
            unreadyId,
            `DEPENDENCY_WAIT:${checkingTargetId}:future`,
            JSON.stringify({
              supervision: {
                dependency_wait: {
                  target_task_id: checkingTargetId,
                  reason: 'wait checking target',
                  wait_deadline_at: '2026-12-11T12:00:00.000Z',
                  created_at: now,
                },
              },
            }),
            now,
          ],
        )
      }
      await c.query(`UPDATE managed_workflow SET status='DONE', updated_at=$2 WHERE id=$1`, [
        doneChildWf,
        now,
      ])
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', last_error='ADAPTIVE_RESCUE_COOLDOWN:2026-12-11T10:30:00.000Z:ready',
             handoff=$2::jsonb, updated_at=$3
         WHERE id=$1`,
        [
          coolTaskB,
          JSON.stringify({
            supervision: { adaptive_cooldown: { next_retry_at: '2026-12-11T10:30:00.000Z' } },
          }),
          now,
        ],
      )
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', last_error=$2, updated_at=$3
         WHERE id=$1`,
        [scopeTaskB, `SCOPE_FOLLOWUP_WORKFLOW:${doneChildWf}:expanded`, now],
      )
    })

    const actions: string[] = []
    for (let step = 0; step < 5; step += 1) {
      const res = await reconcileReplanAndAdaptiveWaits(now, {})
      if (res !== null) actions.push(`${res.taskId}:${res.action}`)
      if (step === 1) {
        resetSupervisorScanCursor()
        const midInsert = await createWorkflowWithTasks(repoA, { title: 'repoA-mid-scan-unready' })
        const midWaitId = mustAt(midInsert.taskIds, 0, 'midWaitId')
        await asOwner((c) =>
          c.query(
            `UPDATE managed_ticket_task
             SET status='PAUSED', last_error=$2, handoff=$3::jsonb, updated_at=$4
             WHERE id=$1`,
            [
              midWaitId,
              `DEPENDENCY_WAIT:${checkingTargetId}:mid-scan`,
              JSON.stringify({
                supervision: {
                  dependency_wait: {
                    target_task_id: checkingTargetId,
                    reason: 'mid-scan wait',
                    wait_deadline_at: '2026-12-11T12:00:00.000Z',
                    created_at: now,
                  },
                },
              }),
              now,
            ],
          ),
        )
      }
      if (
        actions.includes(`${coolTaskB}:cooldown_reschedule_wakeup`) &&
        actions.includes(`${scopeTaskB}:replan_child_delivered`)
      ) {
        break
      }
    }
    expect(actions).toContain(`${coolTaskB}:cooldown_reschedule_wakeup`)
    expect(actions).toContain(`${scopeTaskB}:replan_child_delivered`)
    const dep557After = await getManagedTicket(unhealthyDepWaitId)
    expect(dep557After.ok && dep557After.value.status).toBe('PAUSED')
    expect(
      dep557After.ok
        ? ((
            dep557After.value.handoff as {
              supervision?: { dependency_wait?: { wait_deadline_at?: string } }
            }
          )?.supervision?.dependency_wait?.wait_deadline_at ?? '') > now
        : false,
    ).toBe(true)
  })
})
