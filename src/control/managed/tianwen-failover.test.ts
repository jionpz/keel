import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { registerRepoMain } from '../../cli/register-repo.js'
import { resolveSupervisorRuntimeConfig } from '../../cli/supervisor-runtime.js'
import { makeError } from '../../contracts/errors.js'
import type { ManagedTicketDecisionRunner } from '../../contracts/managed.js'
import { ZERO_USAGE } from '../../contracts/types.js'
import { CLAUDE_TOOL_INVENTORY_2_1_314 } from '../../execution/adapters/claude-code.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import type { JstackRoutePackage, TianwenDecision } from '../../generated/managed.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { publishHighAutonomyPolicy } from './autonomy-policy.js'
import { readRootWorkflowBudgetUsageInTx } from './budget-evidence.js'
import {
  listDelegationPolicies,
  openDecisionRequestForTicket,
  revokeDelegationPolicy,
} from './decision-store.js'
import { evaluateTicketLiveness } from './liveness-policy.js'
import { readTicketLivenessInTx } from './liveness-store.js'
import { queryOwnerAttentionProjection } from './owner-decision-card.js'
import {
  buildHighAutonomyTianwenFailoverPolicy,
  classifyTianwenFailure,
  computeFailoverBackoffMs,
  DEFAULT_TIANWEN_FAILOVER_POLICY,
  decideFailoverAction,
  parseRetryAfterMs,
  selectAuthorizedFailoverProfiles,
  type TianwenFailoverState,
} from './tianwen-failover-policy.js'
import { resetSupervisorScanCursor, tickTianwenSupervisor } from './tianwen-supervisor.js'
import { getManagedTicket, tickManagedTicket } from './ticket-runtime.js'
import { tickPendingTicketTianwen } from './ticket-tianwen.js'
import { diffDigest } from './ticket-workspace.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 60_000 })

const run = promisify(execFile)
const TEST_USAGE = { tokens_in: 120, tokens_out: 40, cost_usd: 0.02, cost_basis: 'billed' as const }

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await run('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
  })
  return res.stdout.trim()
}

async function initGitFixture(baseDir: string) {
  await mkdir(baseDir, { recursive: true })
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
  const policies = await listDelegationPolicies(repo.id)
  const policy = policies.find((p) => p.revoked_at === undefined && p.superseded_by === undefined)
  if (policy === undefined) throw new Error('missing active high-autonomy policy')
  return { repoId: repo.id, policy }
}

function makeReworkDecision(input: {
  readonly requestOptions: readonly { readonly id: string; readonly text: string }[]
  readonly policyId: string
  readonly policyVersion: number
  readonly guidance?: string
}): TianwenDecision {
  const reworkOpt = input.requestOptions.find((o) => o.text.startsWith('rework:'))
  return {
    recommendation: 'answer',
    ...(reworkOpt === undefined ? {} : { answer_option_id: reworkOpt.id }),
    operator_summary: '监督建议附带修复指导自动返工。',
    rationale: '瞬态失败后切换恢复路径，按授权策略返工重跑。',
    basis_refs: [{ kind: 'delegation_policy', id: input.policyId, version: input.policyVersion }],
    assumptions: ['改动严格限制在节点 scope_paths 内'],
    alternatives: ['升级人工确认'],
    unresolved_conflicts: [],
    missing_authority: [],
    validation_plan: '重新执行 execute→verify→review→land 并确认输出提交',
    rollback_plan: '回退至 baseline_commit',
    supervision_plan: {
      fault_class: 'stalled_execution',
      root_cause_code: 'stage.recoverable_fault',
      diagnosis: '上次阶段异常可逆，附带修复指导重跑',
      guidance: input.guidance ?? '按规范完成写入与自检',
      expected_effect: '自动交付完成',
      rescue_budget: { max_rescue_attempts: 2, max_extra_stage_attempts: 1 },
      rollback_method: 'reset to baseline',
      recommended_action: 'rework',
    },
  } as unknown as TianwenDecision
}

async function seedSingleTaskWorkflow(input: {
  readonly dir: string
  readonly repoId: string
  readonly worktreeRoot: string
  readonly title: string
}) {
  const pkg = fixtureRoutePackage({
    completionTarget: 'branch_ready',
  }) as unknown as JstackRoutePackage
  const pkgPath = join(input.dir, `pkg-${randomUUID()}.json`)
  await writeFile(pkgPath, JSON.stringify(pkg))

  const basePlan = fixtureRoutePlan('XS', 1)
  const first = basePlan.tickets[0]
  if (first === undefined) throw new Error('missing fixture ticket')
  const plan = {
    ...basePlan,
    tickets: [{ ...first, title: input.title, scope_paths: ['src'] }],
  }

  const created = await createManagedWorkflow(input.repoId, pkgPath, input.title, {
    scopePaths: ['src'],
    worktreeRoot: input.worktreeRoot,
  })
  if (!created.ok) throw created.error
  const workflowId = created.value

  const worker: ManagedWorkflowWorker = {
    harness: 'claude-code',
    toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
    verifyTimeoutMs: 5_000,
    maxRunMs: 15_000,
    plan: async () => ({ ok: true, value: { output: plan, usage: TEST_USAGE } }),
    run: async (stageInput) => {
      if (stageInput.stage === 'execute') {
        await mkdir(join(stageInput.workspace_path, 'src'), { recursive: true })
        await writeFile(
          join(stageInput.workspace_path, 'src', 'index.ts'),
          'export const ok = true\n',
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
          'feat: failover recovery',
        )
        const head = await git(stageInput.workspace_path, 'rev-parse', 'HEAD')
        return {
          ok: true,
          value: {
            usage: TEST_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'execute',
              status: 'completed',
              summary: 'execute done',
              commit: head,
              worktree_head: head,
            },
          },
        }
      }
      if (stageInput.stage === 'verify') {
        return {
          ok: true,
          value: {
            usage: TEST_USAGE,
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
                  output_digest: '0'.repeat(64),
                  output_excerpt: 'ok',
                },
              ],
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
        return {
          ok: true,
          value: {
            usage: TEST_USAGE,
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
            },
          },
        }
      }
      const branch = await git(stageInput.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
      return {
        ok: true,
        value: {
          usage: TEST_USAGE,
          output: {
            schema_version: '1.0',
            stage: 'land',
            status: 'completed',
            summary: 'branch ready',
            land: {
              branch,
              commit: stageInput.input_commit,
              action_intent: {
                kind: 'push_and_pr',
                remote: 'origin',
                pr_title: 'feat: failover recovery',
                pr_body: 'failover e2e',
              },
            },
          },
        },
      }
    },
  }

  await tickManagedWorkflow(worker, workflowId, { inlineTicket: false })
  await tickManagedWorkflow(worker, workflowId, { inlineTicket: false })
  const nodeRow = (
    await asOwner((c) =>
      c.query<{ ticket_task_id: string }>(
        'SELECT ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1 AND ticket_task_id IS NOT NULL',
        [workflowId],
      ),
    )
  ).rows[0]
  if (nodeRow === undefined) throw new Error('missing ticket task')
  return { workflowId, taskId: nodeRow.ticket_task_id, worker }
}

async function driveBranchReadyToDone(
  workflowId: string,
  taskId: string,
  worker: ManagedWorkflowWorker,
) {
  for (let i = 0; i < 6; i++) {
    const res = await tickManagedTicket(worker, taskId)
    if (!res.ok) throw res.error
    if (res.value?.status === 'DONE') break
  }
  await tickManagedWorkflow(worker, workflowId, { inlineTicket: false })
  const finalTask = await getManagedTicket(taskId)
  if (!finalTask.ok) throw finalTask.error
  return finalTask.value
}

describe('天问监督器自身高可用与故障转移 (#375)', () => {
  beforeEach(async () => {
    resetSupervisorScanCursor()
    await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  afterAll(closePool)

  it('纯策略：正确分类 8 类故障、解析 Retry-After 退避、严格白名单过滤及成本/次数上限隔离', () => {
    expect(
      classifyTianwenFailure({ kind: 'HARNESS_UNAVAILABLE', detail: 'HTTP 429 rate limit' }),
    ).toBe('rate_limit_or_quota')
    expect(
      classifyTianwenFailure({
        kind: 'HARNESS_UNAVAILABLE',
        detail: '503 service unavailable ECONNRESET',
      }),
    ).toBe('transient_network')
    expect(classifyTianwenFailure({ kind: 'RUN_TIMEOUT', detail: 'wall clock timeout' })).toBe(
      'timeout',
    )
    expect(
      classifyTianwenFailure({ kind: 'PROTOCOL_ERROR', detail: 'post_validate JSON 输出为空' }),
    ).toBe('format_or_schema_invalid')
    expect(classifyTianwenFailure({ kind: 'AUTH_FAILED', detail: '401 invalid API key' })).toBe(
      'permanent_config_or_auth',
    )
    expect(classifyTianwenFailure({ kind: 'BUDGET_EXCEEDED', detail: 'cost limit reached' })).toBe(
      'budget_or_context_exceeded',
    )
    expect(
      classifyTianwenFailure({
        kind: 'PERMISSION_DENIED',
        detail: 'expand_scope 命中 protected_paths',
      }),
    ).toBe('semantic_or_authority_violation')

    expect(parseRetryAfterMs('Rate limit hit; Retry-After: 45s')).toBe(45_000)
    expect(parseRetryAfterMs('wait 2500ms before retry')).toBe(2_500)
    const backoff = computeFailoverBackoffMs('rate_limit_or_quota', 1, 'Retry-After: 45s', {
      maxTransientAttempts: 4,
      maxFormatRetriesPerTurn: 1,
      maxFormatAttempts: 3,
      maxCostUsd: 0.5,
      baseBackoffMs: 15_000,
      maxBackoffMs: 120_000,
      routeCooldownMs: 60_000,
      leaseSeconds: 180,
    })
    expect(backoff).toBe(45_000)

    const allowed = selectAuthorizedFailoverProfiles({
      allowedProfiles: ['backup-1', 'backup-1', 'cooling-p', 'backup-2'],
      cooldownByRoute: { 'cooling-p': '2026-12-07T12:05:00.000Z' },
      nowIso: '2026-12-07T12:01:00.000Z',
    })
    expect(allowed).toEqual(['backup-1', 'backup-2'])

    // 成本或次数达到硬上限 -> 明确隔离，不再无限调度冷却
    const exhausted = decideFailoverAction({
      previousState: {
        idempotency_key: 'k1',
        attempt_count: 3,
        format_retry_count: 0,
        total_cost_usd: 0.45,
        last_failure_category: 'rate_limit_or_quota',
        last_error: '429',
        last_failed_at: '2026-12-07T12:00:00.000Z',
        next_retry_at: null,
        cooldown_until_by_route: {},
        attempted_routes: ['p1'],
        original_error: 'ERR',
        isolated_reason: null,
        isolated_at: null,
      },
      idempotencyKey: 'k1',
      category: 'rate_limit_or_quota',
      detail: '429 still limited',
      roundCostUsd: 0.06,
      originalError: 'ERR',
      nowIso: '2026-12-07T12:02:00.000Z',
      policy: { maxCostUsd: 0.5, maxTransientAttempts: 4 },
    })
    expect(exhausted.decision).toBe('isolate_permanent_or_exhausted')
    if (exhausted.decision === 'isolate_permanent_or_exhausted') {
      expect(exhausted.reasonCode).toBe('TIANWEN_BUDGET_EXHAUSTED')
    }

    // 持久化冷却窗口投影必须正确反映为 valid_wait（而非 stalled_paused）
    const coolingProj = evaluateTicketLiveness(
      {
        status: 'PAUSED',
        currentStage: 'execute',
        completionTarget: 'branch_ready',
        attempts: 1,
        maxAttempts: 5,
        leaseToken: null,
        leaseUntil: null,
        pendingDecisionId: null,
        lastError: 'EXEC_FAILED',
        handoff: {
          supervision: {
            failover: {
              idempotency_key: 'k1',
              attempt_count: 1,
              format_retry_count: 0,
              total_cost_usd: 0.02,
              last_failure_category: 'rate_limit_or_quota',
              last_error: '429',
              last_failed_at: '2026-12-07T12:00:00.000Z',
              next_retry_at: '2026-12-07T12:02:00.000Z',
              cooldown_until_by_route: {},
              attempted_routes: ['primary'],
              original_error: 'EXEC_FAILED',
              isolated_reason: null,
              isolated_at: null,
            },
          },
        },
        createdAt: '2026-12-07T11:00:00.000Z',
        updatedAt: '2026-12-07T12:00:00.000Z',
        activeDecisionStatus: null,
        activeDecisionCategory: null,
        activeDecisionExpiresAt: null,
        activeDecisionCreatedAt: null,
        hasUncertainOutbox: false,
        hasExpiredExecutingOutbox: false,
        hasInflightOutbox: false,
        latestOutboxStatus: null,
        latestOutboxAction: null,
        latestOutboxLeaseUntil: null,
        latestOutboxNextAttemptAt: null,
        latestOutboxUpdatedAt: null,
        latestOutboxCreatedAt: null,
        latestCheckTargetId: null,
        latestCheckStatus: null,
        latestCheckDeadlineAt: null,
        latestCheckReobserveDeadlineAt: null,
        latestCheckLeaseUntil: null,
        latestCheckUpdatedAt: null,
        lastMeaningfulProgressAt: '2026-12-07T11:50:00.000Z',
        lastHeartbeatAt: null,
        hasManualPauseEvent: false,
        worktreeAnomalyKind: null,
        recentFailedStageCount: 1,
      },
      '2026-12-07T12:01:00.000Z',
    )
    expect(coolingProj.liveness_state).toBe('valid_wait')
    expect(coolingProj.next_eligible_action).toBe('retry_supervisor_diagnosis')
  })

  it('故障注入 1&2：首选模型 429/超时 与 非法 Schema 均通过授权故障转移及有界纠错自动交付 DONE（0 人工、0 误扣返工）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-failover-sw-'))
    try {
      const fixture = await initGitFixture(dir)
      const { repoId, policy } = await setupHighAutonomyRepo(fixture)

      // 用例 A: 首选模型 429 + 备选模型超时 -> 第 3 个已授权 profile 成功恢复并交付 DONE
      const caseA = await seedSingleTaskWorkflow({
        dir,
        repoId,
        worktreeRoot: fixture.worktreeRoot,
        title: '主模型 429 自动切换备用 profile',
      })
      await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task SET status='PAUSED', last_error='PROTOCOL_ERROR: broken output' WHERE id=$1`,
          [caseA.taskId],
        ),
      )

      const seenProfilesA: string[] = []
      const decideSwitch: ManagedTicketDecisionRunner = async (input) => {
        const preferred = input.failover?.preferred_profiles ?? []
        const activeRoute = seenProfilesA.length === 0 ? 'primary' : (preferred[0] ?? 'unknown')
        seenProfilesA.push(activeRoute)
        if (seenProfilesA.length === 1) {
          return {
            ok: false,
            error: makeError('HARNESS_UNAVAILABLE', 'HTTP 429 rate limit exceeded'),
            usage: { tokens_in: 50, tokens_out: 0, cost_usd: 0.01, cost_basis: 'billed' },
          }
        }
        if (seenProfilesA.length === 2) {
          return {
            ok: false,
            error: makeError('RUN_TIMEOUT', 'upstream timeout on first backup'),
            usage: { tokens_in: 60, tokens_out: 0, cost_usd: 0.01, cost_basis: 'billed' },
          }
        }
        const facts = JSON.parse(
          input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
        ) as {
          request: { options: readonly { readonly id: string; readonly text: string }[] }
        }
        return {
          ok: true,
          value: {
            usage: TEST_USAGE,
            output: makeReworkDecision({
              requestOptions: facts.request.options,
              policyId: policy.id,
              policyVersion: policy.version,
            }),
          },
        }
      }

      const rescuedA = await tickTianwenSupervisor(
        { decide: decideSwitch, allowedProfiles: ['diag-backup-1', 'diag-backup-2'] },
        { taskId: caseA.taskId },
      )
      expect(rescuedA.ok).toBe(true)
      if (!rescuedA.ok) throw rescuedA.error
      expect(rescuedA.value?.kind).toBe('rescued')
      expect(rescuedA.value?.status).toBe('READY')
      expect(rescuedA.value?.failover?.switchedFrom).toEqual(['primary', 'diag-backup-1'])
      expect(rescuedA.value?.failover?.costUsd).toBe(0.04)
      expect(seenProfilesA).toEqual(['primary', 'diag-backup-1', 'diag-backup-2'])

      const doneA = await driveBranchReadyToDone(caseA.workflowId, caseA.taskId, caseA.worker)
      expect(doneA.status, doneA.last_error ?? 'no last_error').toBe('DONE')
      expect(doneA.rework_count).toBe(0)

      // 用例 B: 首轮返回非法 Schema，控制面触发有界纠错（携带 validation_feedback）一次纠偏 -> 交付 DONE
      const caseB = await seedSingleTaskWorkflow({
        dir,
        repoId,
        worktreeRoot: fixture.worktreeRoot,
        title: 'Schema 无效有界纠错自动交付',
      })
      await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task SET status='PAUSED', last_error='EXEC_STALL: retry' WHERE id=$1`,
          [caseB.taskId],
        ),
      )

      let schemaCall = 0
      const decideSchemaRetry: ManagedTicketDecisionRunner = async (input) => {
        schemaCall++
        if (schemaCall === 1) {
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: { invalid: true } as unknown as TianwenDecision,
            },
          }
        }
        expect(input.context.sections.some((s) => s.id === 'tianwen_validation_feedback')).toBe(
          true,
        )
        const facts = JSON.parse(
          input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
        ) as {
          request: { options: readonly { readonly id: string; readonly text: string }[] }
        }
        return {
          ok: true,
          value: {
            usage: TEST_USAGE,
            output: makeReworkDecision({
              requestOptions: facts.request.options,
              policyId: policy.id,
              policyVersion: policy.version,
            }),
          },
        }
      }

      const rescuedB = await tickTianwenSupervisor(
        { decide: decideSchemaRetry },
        { taskId: caseB.taskId },
      )
      expect(rescuedB.ok && rescuedB.value?.kind).toBe('rescued')
      expect(schemaCall).toBe(2)
      const doneB = await driveBranchReadyToDone(caseB.workflowId, caseB.taskId, caseB.worker)
      expect(doneB.status).toBe('DONE')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.each(['缺结构方案', '动作与选项错配', '持续错配后到期改正'] as const)(
    '#593 技术提案格式异常不打扰本人，安全重试后续跑（%s）',
    async (mode) => {
      const dir = await mkdtemp(join(tmpdir(), 'keel-supervisor-proposal-format-'))
      try {
        const fixture = await initGitFixture(dir)
        const { repoId, policy } = await setupHighAutonomyRepo(fixture)
        const affected = await seedSingleTaskWorkflow({
          dir,
          repoId,
          worktreeRoot: fixture.worktreeRoot,
          title: '本地报表异常',
        })
        const originalError = 'EXEC_STALL: 已授权的本地报表需重新观测'
        let clock = Date.now() + 60_000
        await asOwner((c) =>
          c.query("UPDATE managed_ticket_task SET status='PAUSED',last_error=$2 WHERE id=$1", [
            affected.taskId,
            originalError,
          ]),
        )
        const factsSchema = z.object({
          request: z.object({ options: z.array(z.object({ id: z.string(), text: z.string() })) }),
        })
        const alwaysMismatch = mode === '持续错配后到期改正'
        let produceInvalid = true
        const feedback: Array<string | null> = []
        const decide: ManagedTicketDecisionRunner = async (input) => {
          const facts = factsSchema.parse(
            JSON.parse(input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}'),
          )
          feedback.push(
            input.context.sections.find((s) => s.id === 'tianwen_validation_feedback')?.content ??
              null,
          )
          const good = makeReworkDecision({
            requestOptions: facts.request.options,
            policyId: policy.id,
            policyVersion: policy.version,
          })
          if (good.supervision_plan === undefined) throw new Error('测试夹具必须包含正确的方案')
          let output: TianwenDecision = good
          if (produceInvalid) {
            const { supervision_plan: plan, ...withoutPlan } = good
            output =
              mode === '缺结构方案'
                ? withoutPlan
                : {
                    ...withoutPlan,
                    supervision_plan: { ...plan, recommended_action: 'expand_scope' },
                  }
            if (!alwaysMismatch) produceInvalid = false
          }
          return { ok: true, value: { usage: TEST_USAGE, output } }
        }
        const deps = {
          decide,
          now: () => new Date(clock).toISOString(),
          failoverPolicy: {
            maxFormatRetriesPerTurn: 1,
            maxFormatAttempts: 3,
            baseBackoffMs: 1000,
            maxBackoffMs: 5000,
          },
        }
        const chosen = { taskId: affected.taskId }
        const first = await tickTianwenSupervisor(deps, chosen)
        if (!first.ok) throw first.error
        expect(first.value?.failover?.costUsd).toBe(0.04)
        expect(feedback).toHaveLength(2)
        expect(feedback[0]).toBeNull()
        expect(feedback[1]).toContain(
          mode === '缺结构方案' ? '缺少结构化 supervision_plan' : '与当前请求的答案选项不一致',
        )
        expect((await queryOwnerAttentionProjection({ repoId })).needs_owner).toEqual([])
        if (alwaysMismatch) {
          expect(first.value?.kind).toBe('cooldown')
          expect(first.value?.failover?.failureCategory).toBe('format_or_schema_invalid')
          const elapsed = first.value?.failover?.nextRetryAt
          if (elapsed === undefined || elapsed === null) throw new Error('未持久化技术故障醒来时间')
          const frozen = await getManagedTicket(affected.taskId)
          if (!frozen.ok) throw frozen.error
          expect(frozen.value).toMatchObject({
            status: 'PAUSED',
            last_error: originalError,
            pending_decision_id: null,
            lease_token: null,
          })
          expect(await tickTianwenSupervisor(deps, chosen)).toMatchObject({ ok: true, value: null })
          expect(feedback).toHaveLength(2)

          const sibling = await seedSingleTaskWorkflow({
            dir,
            repoId,
            worktreeRoot: fixture.worktreeRoot,
            title: '独立健康样例',
          })
          expect(
            (await driveBranchReadyToDone(sibling.workflowId, sibling.taskId, sibling.worker))
              .status,
          ).toBe('DONE')
          produceInvalid = false
          clock = Date.parse(elapsed) + 1000
          expect(await tickTianwenSupervisor(deps, chosen)).toMatchObject({
            ok: true,
            value: { kind: 'rescued', status: 'READY' },
          })
          expect(feedback).toHaveLength(3)
        } else {
          expect(first.value).toMatchObject({ kind: 'rescued', status: 'READY' })
        }
        const completed = await driveBranchReadyToDone(
          affected.workflowId,
          affected.taskId,
          affected.worker,
        )
        expect(completed.status).toBe('DONE')
        expect(completed.rework_count).toBe(0)
        const effective = await asOwner((c) =>
          c.query<{ statuses: string[]; settled_proposals: number }>(
            `SELECT ARRAY(SELECT r.status FROM managed_decision_request r WHERE r.managed_ticket_task_id=$1 ORDER BY r.created_at) AS statuses,
                  (SELECT count(*)::int FROM managed_tianwen_proposal p JOIN managed_decision_request r
                    ON r.id=p.request_id AND r.revision=p.request_revision WHERE r.managed_ticket_task_id=$1) AS settled_proposals`,
            [affected.taskId],
          ),
        )
        expect(effective.rows[0]).toEqual({
          statuses: alwaysMismatch ? ['CANCELLED', 'RESOLVED'] : ['RESOLVED'],
          settled_proposals: 1,
        })
        expect((await queryOwnerAttentionProjection({ repoId })).needs_owner).toEqual([])
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
  )

  it('故障注入 3&4：主备全不可用进入冷却不阻塞其他仓，额度恢复后自动交付 DONE；诊断崩溃接管不误扣预算', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-failover-cooldown-'))
    try {
      const f1 = await initGitFixture(join(dir, 'r1'))
      const { repoId: repo1, policy: policy1 } = await setupHighAutonomyRepo(f1)
      const f2 = await initGitFixture(join(dir, 'r2'))
      const { repoId: repo2 } = await setupHighAutonomyRepo(f2)

      const tFailover = await seedSingleTaskWorkflow({
        dir: join(dir, 'r1'),
        repoId: repo1,
        worktreeRoot: f1.worktreeRoot,
        title: '主备全部限流冷却待恢复任务',
      })
      const tOtherRepo = await seedSingleTaskWorkflow({
        dir: join(dir, 'r2'),
        repoId: repo2,
        worktreeRoot: f2.worktreeRoot,
        title: '独立仓库确定性过期租约任务',
      })

      const baseMs = Date.now() + 60_000
      await asOwner(async (c) => {
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED', last_error='EXEC_TEMP_ERROR: needs recovery', updated_at=$2::timestamptz
           WHERE id=$1`,
          [tFailover.taskId, new Date(baseMs - 7_200_000).toISOString()],
        )
        await c.query(
          `UPDATE managed_ticket_task
           SET status='WAITING_GATEWAY', updated_at=$2::timestamptz
           WHERE id=$1`,
          [tOtherRepo.taskId, new Date(baseMs - 1_800_000).toISOString()],
        )
      })

      let clockMs = baseMs
      let outageActive = true

      const decideFlaky: ManagedTicketDecisionRunner = async (input) => {
        if (outageActive) {
          return {
            ok: false,
            error: makeError('HARNESS_UNAVAILABLE', '429 quota exhausted; Retry-After: 30s'),
            usage: { tokens_in: 40, tokens_out: 0, cost_usd: 0.01, cost_basis: 'billed' },
          }
        }
        const facts = JSON.parse(
          input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
        ) as {
          request: { options: readonly { readonly id: string; readonly text: string }[] }
        }
        return {
          ok: true,
          value: {
            usage: TEST_USAGE,
            output: makeReworkDecision({
              requestOptions: facts.request.options,
              policyId: policy1.id,
              policyVersion: policy1.version,
            }),
          },
        }
      }

      // Tick 1: tFailover 主备全挂 -> 进入 30s 冷却 PAUSED，绝不升 WAITING_HUMAN
      const tick1 = await tickTianwenSupervisor(
        {
          decide: decideFlaky,
          allowedProfiles: ['backup-only'],
          now: () => new Date(clockMs).toISOString(),
        },
        { taskId: tFailover.taskId },
      )
      expect(tick1.ok).toBe(true)
      if (!tick1.ok) throw tick1.error
      expect(tick1.value?.kind).toBe('cooldown')
      expect(tick1.value?.status).toBe('PAUSED')
      expect(tick1.value?.failover?.nextRetryAt).toBe(new Date(baseMs + 30_000).toISOString())

      const projCooling = await asRole('keel_control', (c) =>
        readTicketLivenessInTx(c, tFailover.taskId, new Date(clockMs).toISOString()),
      )
      expect(projCooling?.liveness_state).toBe('valid_wait')
      expect(projCooling?.next_eligible_action).toBe('retry_supervisor_diagnosis')

      // 冷却期间全局扫描：跳过冷却中的 repo1，优先完成 repo2 的确定性租约恢复！
      clockMs = baseMs + 10_000
      const tick2 = await tickTianwenSupervisor({
        decide: decideFlaky,
        allowedProfiles: ['backup-only'],
        now: () => new Date(clockMs).toISOString(),
      })
      if (!tick2.ok) throw tick2.error
      expect(tick2.value?.taskId).toBe(tOtherRepo.taskId)
      expect(tick2.value?.kind).toBe('deterministic_recovery')

      // 模拟随后进入诊断并在 Step E 期间进程崩溃：PROCESSING + 过期短租约
      clockMs = baseMs + 40_000
      const crashedReq = await openDecisionRequestForTicket(
        {
          task_id: tFailover.taskId,
          repo_id: repo1,
          stage: 'execute',
          attempt: 99,
          decision_key: 'supervisor.rescue.crashed',
          kind: 'recovery',
          question: '诊断崩溃模拟',
          options: ['rework: x', 'escalate_human: y'],
          action_category: 'supervisor_recovery',
          workflow_digest: (await getManagedTicket(tFailover.taskId)).ok
            ? (
                (await getManagedTicket(tFailover.taskId)) as {
                  ok: true
                  value: { package_digest: string }
                }
              ).value.package_digest
            : '0'.repeat(64),
          impact: { environment: 'local', reversibility: 'reversible', affected_resources: ['x'] },
          initial_status: 'PROCESSING',
        },
        new Date(clockMs).toISOString(),
      )
      if (!crashedReq.ok) throw crashedReq.error
      await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task
           SET status='WAITING_HUMAN', pending_decision_id=$2, pending_decision_revision=$3,
               lease_token=$4, lease_until=$5::timestamptz,
               updated_at=$6::timestamptz
           WHERE id=$1`,
          [
            tFailover.taskId,
            crashedReq.value.id,
            crashedReq.value.revision,
            randomUUID(),
            new Date(baseMs + 35_000).toISOString(),
            new Date(baseMs - 60_000).toISOString(),
          ],
        ),
      )

      // 崩溃接管：先确定性释放崩溃残留的 PROCESSING，不误扣 rework_count
      const crashRecover = await tickTianwenSupervisor(
        {
          decide: decideFlaky,
          now: () => new Date(clockMs).toISOString(),
        },
        { taskId: tFailover.taskId },
      )
      expect(crashRecover.ok && crashRecover.value?.action).toBe(
        'recover_expired_supervisor_decision',
      )

      // 额度窗口恢复，冷却期已过 -> 监督器恢复该任务并清零 failover 状态，零人工跑完至 DONE
      outageActive = false
      const finalRescue = await tickTianwenSupervisor(
        {
          decide: decideFlaky,
          allowedProfiles: ['backup-only'],
          now: () => new Date(clockMs).toISOString(),
        },
        { taskId: tFailover.taskId },
      )
      expect(finalRescue.ok).toBe(true)
      if (!finalRescue.ok) throw finalRescue.error
      expect(finalRescue.value?.kind).toBe('rescued')
      expect(finalRescue.value?.status).toBe('READY')

      const afterRescued = await getManagedTicket(tFailover.taskId)
      if (!afterRescued.ok) throw afterRescued.error
      expect(afterRescued.value.rework_count).toBe(0)

      const delivered = await driveBranchReadyToDone(
        tFailover.workflowId,
        tFailover.taskId,
        tFailover.worker,
      )
      expect(delivered.status).toBe('DONE')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('故障注入 5&6：永久 AUTH_FAILED 与尝试耗尽立即隔离；语义越权与策略撤销永不重试并严格拒审', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-failover-iso-'))
    try {
      const fixture = await initGitFixture(dir)
      const { repoId, policy } = await setupHighAutonomyRepo(fixture)

      // 1. 永久 AUTH_FAILED -> 1 轮即明确隔离
      const authTask = await seedSingleTaskWorkflow({
        dir,
        repoId,
        worktreeRoot: fixture.worktreeRoot,
        title: '永久认证错误隔离任务',
      })
      await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task SET status='PAUSED', last_error='ERR_AUTH_TEST' WHERE id=$1`,
          [authTask.taskId],
        ),
      )
      let authCalls = 0
      const isoAuth = await tickTianwenSupervisor(
        {
          decide: async () => {
            authCalls++
            return {
              ok: false,
              error: makeError('AUTH_FAILED', '401 invalid api key'),
              usage: ZERO_USAGE,
            }
          },
          allowedProfiles: ['backup-1'],
        },
        { taskId: authTask.taskId },
      )
      expect(isoAuth.ok && isoAuth.value?.kind).toBe('isolated')
      expect(isoAuth.ok && isoAuth.value?.failover?.isolatedReason).toBe(
        'TIANWEN_AUTH_OR_CONFIG_ERROR',
      )
      expect(authCalls).toBe(1)

      // 已隔离任务后续巡检直接跳过，不空转
      const idleAfterIso = await tickTianwenSupervisor(
        {
          decide: async () => ({
            ok: false,
            error: makeError('HARNESS_UNAVAILABLE', 'x'),
            usage: ZERO_USAGE,
          }),
        },
        { taskId: authTask.taskId },
      )
      expect(idleAfterIso.ok && idleAfterIso.value).toBeNull()

      // 2. 长期 429 达到 maxTransientAttempts 后明确隔离
      const exhaustTask = await seedSingleTaskWorkflow({
        dir,
        repoId,
        worktreeRoot: fixture.worktreeRoot,
        title: '长期不可用耗尽预算隔离',
      })
      await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task SET status='PAUSED', last_error='ERR_EXHAUST' WHERE id=$1`,
          [exhaustTask.taskId],
        ),
      )
      let clockMs = Date.parse('2026-12-07T12:00:00.000Z')
      const always429: ManagedTicketDecisionRunner = async () => ({
        ok: false,
        error: makeError('HARNESS_UNAVAILABLE', '429 persistent limit'),
        usage: { tokens_in: 10, tokens_out: 0, cost_usd: 0.01, cost_basis: 'billed' },
      })
      const step1 = await tickTianwenSupervisor(
        {
          decide: always429,
          failoverPolicy: { maxTransientAttempts: 2, baseBackoffMs: 1_000, maxBackoffMs: 5_000 },
          now: () => new Date(clockMs).toISOString(),
        },
        { taskId: exhaustTask.taskId },
      )
      expect(step1.ok && step1.value?.kind).toBe('cooldown')

      clockMs += 10_000
      const step2 = await tickTianwenSupervisor(
        {
          decide: always429,
          failoverPolicy: { maxTransientAttempts: 2, baseBackoffMs: 1_000, maxBackoffMs: 5_000 },
          now: () => new Date(clockMs).toISOString(),
        },
        { taskId: exhaustTask.taskId },
      )
      expect(step2.ok && step2.value?.kind).toBe('isolated')
      expect(step2.ok && step2.value?.failover?.isolatedReason).toBe('TIANWEN_FAILOVER_EXHAUSTED')

      // 3. 策略撤销后即使正常产出提案也严格拒绝升级人工，绝不绕过
      const revTask = await seedSingleTaskWorkflow({
        dir,
        repoId,
        worktreeRoot: fixture.worktreeRoot,
        title: '策略撤销拒绝任务',
      })
      await revokeDelegationPolicy(
        policy.id,
        'owner-alice',
        '撤销授权验证',
        '2026-12-07T00:05:00.000Z',
      )
      await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task SET status='PAUSED', last_error='ERR_AFTER_REVOKE' WHERE id=$1`,
          [revTask.taskId],
        ),
      )
      let revokeCalls = 0
      const revRes = await tickTianwenSupervisor(
        {
          decide: async (input) => {
            revokeCalls++
            const facts = JSON.parse(
              input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
            ) as {
              request: { options: readonly { readonly id: string; readonly text: string }[] }
            }
            return {
              ok: true,
              value: {
                usage: TEST_USAGE,
                output: makeReworkDecision({
                  requestOptions: facts.request.options,
                  policyId: policy.id,
                  policyVersion: policy.version,
                }),
              },
            }
          },
        },
        { taskId: revTask.taskId },
      )
      expect(revRes.ok && revRes.value?.status).toBe('WAITING_HUMAN')
      expect(revokeCalls).toBe(1)
      const onlyOwnerDecision = (await queryOwnerAttentionProjection({ repoId })).needs_owner
      expect(onlyOwnerDecision).toHaveLength(1)
      expect(onlyOwnerDecision[0]?.affected_tasks.map(({ task_id }) => task_id)).toEqual([
        revTask.taskId,
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('故障注入 7&8&9：并发监督零重复调用；普通 ticket-tianwen 429 冷却恢复；统一运行时配置解析', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-failover-ticket-'))
    try {
      const fixture = await initGitFixture(dir)
      const { repoId } = await setupHighAutonomyRepo(fixture)
      const seeded = await seedSingleTaskWorkflow({
        dir,
        repoId,
        worktreeRoot: fixture.worktreeRoot,
        title: '普通决策与并发监督测试任务',
      })

      // 1. 普通 ticket-tianwen 遇 429 先冷却，恢复后自动决策进入 READY
      const decRes = await asOwner(async (c) => {
        const dId = randomUUID()
        await c.query(
          `INSERT INTO managed_project_decision(
             id, project_id, decision_key, version, statement, selected_option_id,
             options, scope, source_type, source_ref, created_by, valid_from, created_at
           ) VALUES (
             $1, $2, 'ticket.style', 1, '默认选择方案 A', 'option-1',
             '[{"id":"option-1","text":"方案 A"},{"id":"option-2","text":"方案 B"}]'::jsonb,
             '{"decision_kinds":["*"],"actions":["*"],"environments":["*"],"reversibilities":["*"],"resource_selectors":["*"]}'::jsonb,
             'owner_confirmed', 'cli:test', 'owner-alice',
             '2026-12-07T00:00:00.000Z'::timestamptz, '2026-12-07T00:00:00.000Z'::timestamptz
           )`,
          [dId, repoId],
        )
        const req = await openDecisionRequestForTicket(
          {
            task_id: seeded.taskId,
            repo_id: repoId,
            stage: 'execute',
            attempt: 1,
            decision_key: 'ticket.style',
            kind: 'preference',
            question: '选哪个样式？',
            options: ['方案 A', '方案 B'],
            action_category: 'ticket_stage',
            workflow_digest:
              (
                await c.query<{ package_digest: string }>(
                  'SELECT package_digest FROM managed_ticket_task WHERE id=$1',
                  [seeded.taskId],
                )
              ).rows[0]?.package_digest ?? '0'.repeat(64),
            impact: {
              environment: 'local',
              reversibility: 'reversible',
              affected_resources: ['x'],
            },
            initial_status: 'PROCESSING',
          },
          '2026-12-07T11:00:00.000Z',
          c,
        )
        if (!req.ok) throw req.error
        await c.query(
          `UPDATE managed_ticket_task
           SET status='WAITING_HUMAN', pending_decision_id=$2, pending_decision_revision=$3
           WHERE id=$1`,
          [seeded.taskId, req.value.id, req.value.revision],
        )
        return { decisionId: dId, req: req.value }
      })

      let clockMs = Date.parse('2026-12-07T12:00:00.000Z')
      let rateLimited = true
      const decideTicket: ManagedTicketDecisionRunner = async () => {
        if (rateLimited) {
          return {
            ok: false,
            error: makeError('HARNESS_UNAVAILABLE', '429 temporary quota limit; Retry-After: 20s'),
            usage: { tokens_in: 20, tokens_out: 0, cost_usd: 0.01, cost_basis: 'billed' },
          }
        }
        return {
          ok: true,
          value: {
            usage: TEST_USAGE,
            output: {
              recommendation: 'answer',
              answer_option_id: 'option-1',
              rationale: '按项目决定选择方案 A',
              basis_refs: [{ kind: 'project_decision', id: decRes.decisionId, version: 1 }],
              assumptions: [],
              alternatives: [],
              unresolved_conflicts: [],
              missing_authority: [],
            },
          },
        }
      }

      const tFail = await tickPendingTicketTianwen(decideTicket, seeded.taskId, {
        now: () => new Date(clockMs).toISOString(),
      })
      if (!tFail.ok) throw new Error(`${tFail.error.kind}: ${tFail.error.detail}`)
      expect(tFail.ok).toBe(true)
      expect(tFail.value?.failover?.deferred).toBe(true)
      expect(tFail.value?.failover?.nextRetryAt).toBe('2026-12-07T12:00:20.000Z')

      // 冷却中不重调
      clockMs += 5_000
      expect(
        await tickPendingTicketTianwen(decideTicket, seeded.taskId, {
          now: () => new Date(clockMs).toISOString(),
        }),
      ).toEqual({ ok: true, value: null })

      // 冷却后恢复并推进回 READY
      clockMs += 20_000
      rateLimited = false
      const tOk = await tickPendingTicketTianwen(decideTicket, seeded.taskId, {
        now: () => new Date(clockMs).toISOString(),
      })
      expect(tOk.ok && tOk.value?.status).toBe('READY')

      // 2. 并发监督同任务：仅 1 次胜出，不产生重复诊断事件
      await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task SET status='PAUSED', last_error='ERR_RACE' WHERE id=$1`,
          [seeded.taskId],
        ),
      )
      let concurrentCalls = 0
      const slowCooldownDecide: ManagedTicketDecisionRunner = async () => {
        concurrentCalls++
        await new Promise((r) => setTimeout(r, 80))
        return {
          ok: false,
          error: makeError('HARNESS_UNAVAILABLE', '503 concurrent check'),
          usage: ZERO_USAGE,
        }
      }
      const [c1, c2] = await Promise.all([
        tickTianwenSupervisor({ decide: slowCooldownDecide }, { taskId: seeded.taskId }),
        tickTianwenSupervisor({ decide: slowCooldownDecide }, { taskId: seeded.taskId }),
      ])
      expect(c1.ok && c2.ok).toBe(true)
      expect(concurrentCalls).toBe(1)

      // 3. resolveSupervisorRuntimeConfig 统一解析 allowedProfiles 与 runtimeVersion，拒绝非法配置
      const cfgPath = join(dir, 'profiles.json')
      await writeFile(
        cfgPath,
        JSON.stringify({
          profiles: {
            primary: { claude: { stages: { tianwen: { model: 'm1' } } } },
            fallback: { claude: { stages: { tianwen: { model: 'm2' } } } },
          },
        }),
      )
      const cfg = await resolveSupervisorRuntimeConfig({
        env: {
          ...process.env,
          KEEL_MODEL_PROFILES_FILE: cfgPath,
          KEEL_MODEL_PROFILE: 'primary',
          KEEL_HARNESS: '',
        },
      })
      expect(cfg.allowedProfiles).toEqual(['primary', 'fallback'])
      expect(cfg.runtimeVersion.length).toBeGreaterThan(0)

      await expect(
        resolveSupervisorRuntimeConfig({
          env: {
            ...process.env,
            KEEL_MODEL_PROFILE: 'invalid profile name',
          },
        }),
      ).rejects.toThrow(/KEEL_MODEL_PROFILE/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('#506 三组对照：单轮 $0.50、第 4 次瞬断、第 3 次不同格式错误、显式长 Retry-After 及同错热循环隔离', () => {
    const t0 = '2026-12-08T00:00:00.000Z'
    const haPolicy = buildHighAutonomyTianwenFailoverPolicy({ allowedProfileCount: 1 })
    const singleAblationOnlyCost = { ...DEFAULT_TIANWEN_FAILOVER_POLICY, maxCostUsd: null }

    // 1. 单轮花费 $0.50 遇限流：原版直接 TIANWEN_BUDGET_EXHAUSTED；关单阈值在第 4 次仍死于 maxTransientAttempts；#506 仍冷却等待恢复
    const origDollarCap = decideFailoverAction({
      previousState: null,
      idempotencyKey: 'k-cost',
      category: 'rate_limit_or_quota',
      detail: '429 temporary limit',
      roundCostUsd: 0.5,
      originalError: 'ERR',
      nowIso: t0,
      policy: DEFAULT_TIANWEN_FAILOVER_POLICY,
    })
    expect(origDollarCap.decision).toBe('isolate_permanent_or_exhausted')
    if (origDollarCap.decision === 'isolate_permanent_or_exhausted') {
      expect(origDollarCap.reasonCode).toBe('TIANWEN_BUDGET_EXHAUSTED')
    }

    const haDollarPass = decideFailoverAction({
      previousState: null,
      idempotencyKey: 'k-cost',
      category: 'rate_limit_or_quota',
      detail: '429 temporary limit',
      roundCostUsd: 0.5,
      originalError: 'ERR',
      nowIso: t0,
      policy: haPolicy,
    })
    expect(haDollarPass.decision).toBe('retry_after_cooldown')

    // 2. 第 4 次连续瞬断 + 显式 Retry-After: 900s：
    //    原版直接 TIANWEN_FAILOVER_EXHAUSTED 且旧退避被 300_000ms 截断；#506 严格遵从 900_000ms 且在第 4 次保持冷却
    expect(
      computeFailoverBackoffMs('rate_limit_or_quota', 1, 'HTTP 429 Retry-After: 900s', {
        ...DEFAULT_TIANWEN_FAILOVER_POLICY,
        maxExplicitRetryAfterMs: 300_000,
      }),
    ).toBe(300_000)
    expect(
      computeFailoverBackoffMs(
        'rate_limit_or_quota',
        4,
        'HTTP 429 Retry-After: 900s',
        haPolicy,
        Date.parse(t0),
      ),
    ).toBe(900_000)

    const threePrevTransient: TianwenFailoverState = {
      idempotency_key: 'k-tr4',
      attempt_count: 3,
      format_retry_count: 0,
      total_cost_usd: 0.6,
      last_failure_category: 'transient_network',
      last_error: '503',
      last_failed_at: t0,
      next_retry_at: null,
      cooldown_until_by_route: {},
      attempted_routes: ['primary'],
      original_error: 'ERR',
      isolated_reason: null,
      isolated_at: null,
    }
    const onlyCostOff4th = decideFailoverAction({
      previousState: threePrevTransient,
      idempotencyKey: 'k-tr4',
      category: 'rate_limit_or_quota',
      detail: 'HTTP 429 Retry-After: 900s',
      roundCostUsd: 0.05,
      originalError: 'ERR',
      nowIso: '2026-12-08T00:10:00.000Z',
      policy: singleAblationOnlyCost,
    })
    expect(onlyCostOff4th.decision).toBe('isolate_permanent_or_exhausted')

    const ha4thTransient = decideFailoverAction({
      previousState: threePrevTransient,
      idempotencyKey: 'k-tr4',
      category: 'rate_limit_or_quota',
      detail: 'HTTP 429 Retry-After: 900s',
      roundCostUsd: 0.05,
      originalError: 'ERR',
      nowIso: '2026-12-08T00:10:00.000Z',
      policy: haPolicy,
    })
    expect(ha4thTransient.decision).toBe('retry_after_cooldown')
    if (ha4thTransient.decision === 'retry_after_cooldown') {
      expect(ha4thTransient.backoffMs).toBe(900_000)
      expect(ha4thTransient.nextRetryAt).toBe('2026-12-08T00:25:00.000Z')
    }

    // 3. 第 3 次不同格式错误 vs 连续相同格式错误热循环隔离
    let origFmtState: TianwenFailoverState | null = null
    let haDiffFmtState: TianwenFailoverState | null = null
    for (let i = 1; i <= 3; i++) {
      const d1 = decideFailoverAction({
        previousState: origFmtState,
        idempotencyKey: 'k-fmt-orig',
        category: 'format_or_schema_invalid',
        detail: `schema field_${i} invalid json`,
        roundCostUsd: 0.02,
        originalError: 'ERR',
        nowIso: t0,
        policy: DEFAULT_TIANWEN_FAILOVER_POLICY,
      })
      origFmtState = d1.nextState

      const d2 = decideFailoverAction({
        previousState: haDiffFmtState,
        idempotencyKey: 'k-fmt-ha',
        category: 'format_or_schema_invalid',
        detail: `schema field_${i} invalid json`,
        roundCostUsd: 0.02,
        originalError: 'ERR',
        nowIso: t0,
        policy: haPolicy,
      })
      expect(d2.decision).toBe('retry_after_cooldown')
      haDiffFmtState = d2.nextState
    }
    expect(origFmtState?.isolated_reason).toBe('TIANWEN_FAILOVER_EXHAUSTED')
    expect(haDiffFmtState?.isolated_reason).toBeNull()

    // 连续完全相同的格式错误指纹耗尽换策后诚实隔离，不无限热循环
    let stuckSameFmt: TianwenFailoverState | null = null
    let sameDecision = decideFailoverAction({
      previousState: stuckSameFmt,
      idempotencyKey: 'k-fmt-same',
      category: 'format_or_schema_invalid',
      detail: 'schema violation: identical unfixable token output',
      roundCostUsd: 0.01,
      originalError: 'ERR',
      nowIso: t0,
      policy: haPolicy,
    })
    for (let i = 0; i < 3 && sameDecision.decision === 'retry_after_cooldown'; i++) {
      stuckSameFmt = sameDecision.nextState
      sameDecision = decideFailoverAction({
        previousState: stuckSameFmt,
        idempotencyKey: 'k-fmt-same',
        category: 'format_or_schema_invalid',
        detail: 'schema violation: identical unfixable token output',
        roundCostUsd: 0.01,
        originalError: 'ERR',
        nowIso: t0,
        policy: haPolicy,
      })
    }
    expect(sameDecision.decision).toBe('isolate_permanent_or_exhausted')
  })

  it('#506 端到端回放：跨越 $0.50、第 4 次限流、Retry-After 900s、第 3 次格式纠错后交付 DONE（兄弟不饥饿 + 显式预算保护）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-506-e2e-'))
    try {
      const f1 = await initGitFixture(join(dir, 'main-repo'))
      const { repoId: r1, policy: p1 } = await setupHighAutonomyRepo(f1)
      const f2 = await initGitFixture(join(dir, 'sibling-repo'))
      const { repoId: r2 } = await setupHighAutonomyRepo(f2)

      const mainTask = await seedSingleTaskWorkflow({
        dir: join(dir, 'main-repo'),
        repoId: r1,
        worktreeRoot: f1.worktreeRoot,
        title: '#506 主任务恢复交付',
      })
      const sibTask = await seedSingleTaskWorkflow({
        dir: join(dir, 'sibling-repo'),
        repoId: r2,
        worktreeRoot: f2.worktreeRoot,
        title: '#506 独立兄弟任务',
      })

      await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task SET status='PAUSED', last_error='TRANSIENT_STALL' WHERE id=$1`,
          [mainTask.taskId],
        ),
      )

      let clockMs = Date.now() + 1_000
      let mainDecideCalls = 0
      const mainDecide: ManagedTicketDecisionRunner = async (input) => {
        mainDecideCalls++
        const parsed = JSON.parse(
          input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
        ) as { request: { options: readonly { id: string; text: string }[] } }

        // 第 1 次：单轮花费 $0.50 遇 429
        if (mainDecideCalls === 1) {
          return {
            ok: false,
            error: makeError('HARNESS_UNAVAILABLE', 'HTTP 429 quota exhausted'),
            usage: { tokens_in: 500, tokens_out: 100, cost_usd: 0.5, cost_basis: 'billed' },
          }
        }
        // 第 2..3 次：连续瞬态网络故障
        if (mainDecideCalls <= 3) {
          return {
            ok: false,
            error: makeError('HARNESS_UNAVAILABLE', '503 ECONNRESET upstream glitch'),
            usage: { tokens_in: 100, tokens_out: 20, cost_usd: 0.05, cost_basis: 'billed' },
          }
        }
        // 第 4 次：超过 3 次阈值后带显式 Retry-After: 900s
        if (mainDecideCalls === 4) {
          return {
            ok: false,
            error: makeError('HARNESS_UNAVAILABLE', 'HTTP 429 Retry-After: 900s'),
            usage: { tokens_in: 100, tokens_out: 20, cost_usd: 0.05, cost_basis: 'billed' },
          }
        }
        // 第 5..8 次：4 次（跨 2 轮 × 单轮 1 次纠错）不同 Schema 格式错误
        if (mainDecideCalls <= 8) {
          return {
            ok: false,
            error: makeError(
              'PROTOCOL_ERROR',
              `post_validate schema mismatch variant_${mainDecideCalls}`,
            ),
            usage: { tokens_in: 80, tokens_out: 30, cost_usd: 0.02, cost_basis: 'billed' },
          }
        }
        // 第 8 次：恢复并输出合法返工决策
        return {
          ok: true,
          value: {
            usage: TEST_USAGE,
            output: makeReworkDecision({
              requestOptions: parsed.request.options,
              policyId: p1.id,
              policyVersion: p1.version,
              guidance: '恢复后执行交付',
            }),
          },
        }
      }

      // 跑前 4 轮：命中单轮 $0.50 + 第 4 次 429 Retry-After: 900s
      for (let i = 0; i < 4; i++) {
        const res = await tickTianwenSupervisor(
          {
            decide: mainDecide,
            now: () => new Date(clockMs).toISOString(),
          },
          { taskId: mainTask.taskId },
        )
        expect(res.ok && res.value?.kind).toBe('cooldown')
        const row = (
          await asOwner((c) =>
            c.query<{ lease_token: string | null; next_retry_at: string | null }>(
              `SELECT lease_token, handoff->'supervision'->'failover'->>'next_retry_at' AS next_retry_at
               FROM managed_ticket_task WHERE id=$1`,
              [mainTask.taskId],
            ),
          )
        ).rows[0]
        // 等待期间必须释放租约
        expect(row?.lease_token).toBeNull()
        if (i < 3) {
          clockMs = Date.parse(row?.next_retry_at ?? '') + 1000
        } else {
          // 第 4 次严格遵从 900s Retry-After（不得被 300s 截断），且提前 600s 尝试时零模型调用
          const targetRetryMs = Date.parse(row?.next_retry_at ?? '')
          expect(targetRetryMs - clockMs).toBe(900_000)
          const earlyAttempt = await tickTianwenSupervisor(
            {
              decide: mainDecide,
              now: () => new Date(clockMs + 600_000).toISOString(),
            },
            { taskId: mainTask.taskId },
          )
          expect(earlyAttempt.ok && earlyAttempt.value).toBeNull()
          expect(mainDecideCalls).toBe(4)

          // 兄弟仓在主仓冷却期间零阻塞完成 DELIVERED/DONE
          const sibDelivered = await driveBranchReadyToDone(
            sibTask.workflowId,
            sibTask.taskId,
            sibTask.worker,
          )
          expect(sibDelivered.status).toBe('DONE')
          clockMs = targetRetryMs + 1000
        }
      }

      // 第 5..7 轮：跨越 3 次不同格式错误
      for (let i = 0; i < 2; i++) {
        const fmtRes = await tickTianwenSupervisor(
          {
            decide: mainDecide,
            now: () => new Date(clockMs).toISOString(),
          },
          { taskId: mainTask.taskId },
        )
        expect(fmtRes.ok && fmtRes.value?.kind).toBe('cooldown')
        const nextIso = (
          await asOwner((c) =>
            c.query<{ next_retry_at: string | null }>(
              `SELECT handoff->'supervision'->'failover'->>'next_retry_at' AS next_retry_at
               FROM managed_ticket_task WHERE id=$1`,
              [mainTask.taskId],
            ),
          )
        ).rows[0]?.next_retry_at
        clockMs = Date.parse(nextIso ?? '') + 1000
      }

      // 第 9 次调用成功恢复 -> REWORK -> 完成 DONE
      const finalSup = await tickTianwenSupervisor(
        {
          decide: mainDecide,
          now: () => new Date(clockMs).toISOString(),
        },
        { taskId: mainTask.taskId },
      )
      expect(finalSup.ok).toBe(true)
      expect(finalSup.ok && finalSup.value?.status).toBe('READY')
      expect(mainDecideCalls).toBe(9)

      // 冷却轮次费用已持久化写入 #505 根账本（$0.50 + 0.05*3 + 0.02*4 + 0.02 = $0.75）
      const ledgerDuring = await asRole('keel_control', (c) =>
        readRootWorkflowBudgetUsageInTx(c, {
          taskId: mainTask.taskId,
          now: new Date(clockMs).toISOString(),
        }),
      )
      expect(ledgerDuring.knownCostUsd).toBeGreaterThanOrEqual(0.75)

      const delivered = await driveBranchReadyToDone(
        mainTask.workflowId,
        mainTask.taskId,
        mainTask.worker,
      )
      expect(delivered.status).toBe('DONE')

      // 保护反例：若所有者显式设定总预算 $0.72，新子票归属于同一根工作流且已达上限后立即被拦截
      const strictCap = await publishHighAutonomyPolicy({
        projectId: r1,
        owner: 'owner-alice',
        now: new Date(clockMs).toISOString(),
        maxCostUsd: 0.72,
      })
      expect(strictCap.ok).toBe(true)
      const capTask = await seedSingleTaskWorkflow({
        dir: join(dir, 'main-repo'),
        repoId: r1,
        worktreeRoot: f1.worktreeRoot,
        title: '#506 显式预算超限保护反例',
      })
      await asOwner(async (c) => {
        await c.query(
          `INSERT INTO managed_workflow_event(workflow_id, type, payload)
           VALUES($1, 'ManagedWorkflowBound', $2::jsonb)`,
          [capTask.workflowId, JSON.stringify({ parentWorkflowId: mainTask.workflowId })],
        )
        await c.query(
          `UPDATE managed_ticket_task SET status='PAUSED', last_error='OWNER_CAP_CHECK' WHERE id=$1`,
          [capTask.taskId],
        )
      })
      const blockedByOwnerCap = await tickTianwenSupervisor(
        {
          decide: mainDecide,
          now: () => new Date(clockMs + 1000).toISOString(),
        },
        { taskId: capTask.taskId },
      )
      expect(blockedByOwnerCap.ok && blockedByOwnerCap.value?.kind).toBe('budget_exhausted')
      expect(blockedByOwnerCap.ok && blockedByOwnerCap.value?.status).toBe('PAUSED')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
