import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerRepoMain } from '../../cli/register-repo.js'
import { makeError } from '../../contracts/errors.js'
import { ZERO_USAGE } from '../../contracts/types.js'
import { CLAUDE_TOOL_INVENTORY_2_1_314 } from '../../execution/adapters/claude-code.js'
import { ClaudeProbeHistory } from '../../execution/adapters/claude-code-probes.js'
import { DEFAULT_STALLED_PROBE_TURN_LIMIT } from '../../execution/adapters/turn-observation.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import type { JstackRoutePackage, TianwenDecision } from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { authorizeAction } from './action-authorization.js'
import { evaluateOwnerBudgetGate } from './adaptive-rescue-policy.js'
import { buildHighAutonomyDelegationPolicy } from './autonomy-policy.js'
import { readRootWorkflowBudgetUsageInTx } from './budget-evidence.js'
import {
  listDelegationPolicies,
  openDecisionRequestForTicket,
  revokeDelegationPolicy,
} from './decision-store.js'
import { evaluateHumanReevalTrigger, type HumanEscalationReevalState } from './escalation-policy.js'
import { projectManagedTicketLifecycle, projectManagedWorkflowLifecycle } from './state-machine.js'
import {
  reconcileStopRuleCatalog,
  STOP_RULE_CATALOG,
  summarizeStopRuleCatalog,
} from './stop-rule-catalog.js'
import {
  computeSqlEpochTagInTx,
  resetSupervisorScanCursor,
  selectAnomalyCandidates,
} from './supervisor-scanner.js'
import { tickTianwenSupervisor } from './tianwen-supervisor.js'
import { pauseManagedTicket } from './ticket-control.js'
import { isMustStopAction } from './ticket-gates.js'
import { getManagedTicket } from './ticket-runtime.js'
import { tickPendingTicketTianwen } from './ticket-tianwen.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 45_000 })

const run = promisify(execFile)
const NOW = new Date(Date.now() + 60_000).toISOString()
const TEST_USAGE = {
  tokens_in: 120,
  tokens_out: 60,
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
  const policies = await listDelegationPolicies(repo.id)
  const policy = policies.find((p) => p.revoked_at === undefined && p.superseded_by === undefined)
  if (policy === undefined) throw new Error('missing active policy')
  return { repoId: repo.id, policy }
}

function makeReworkDecision(
  requestOptions: readonly { readonly id: string; readonly text: string }[],
  policyId: string,
  policyVersion: number,
): TianwenDecision {
  const reworkOpt = requestOptions.find((o) => o.text.startsWith('rework:'))
  return {
    recommendation: 'answer',
    ...(reworkOpt === undefined ? {} : { answer_option_id: reworkOpt.id }),
    operator_summary: '新纪元配置就绪，由天问按授权策略触发返工恢复。',
    rationale: '配置/版本纪元已变更且原故障可逆，执行受控返工恢复。',
    basis_refs: [{ kind: 'delegation_policy', id: policyId, version: policyVersion }],
    assumptions: ['改动严格限制在仓库授权范围内'],
    alternatives: ['升级人工确认'],
    unresolved_conflicts: [],
    missing_authority: [],
    validation_plan: '重跑阶段并完成交付核验',
    rollback_plan: '回退至 baseline_commit',
    supervision_plan: {
      fault_class: 'stalled_execution',
      root_cause_code: 'stage.recoverable_fault',
      diagnosis: '原隔离配置已修复，切回 execute 返工重跑',
      guidance: '按规范完成写入并输出干净提交',
      expected_effect: '恢复 READY 并交付 DONE',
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

  const plan = fixtureRoutePlan('XS', 1)
  const firstTicket = plan.tickets[0]
  if (firstTicket === undefined) throw new Error('missing ticket')
  const fixedPlan = {
    ...plan,
    tickets: [{ ...firstTicket, scope_paths: ['src'] }],
  }

  const worker: ManagedWorkflowWorker = {
    harness: 'claude-code',
    toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
    verifyTimeoutMs: 5_000,
    maxRunMs: 15_000,
    plan: async () => ({ ok: true, value: { output: fixedPlan, usage: ZERO_USAGE } }),
    run: async () => ({ ok: true, value: { output: {} as never, usage: ZERO_USAGE } }),
  }

  const wfRes = await createManagedWorkflow(input.repoId, pkgPath, input.title, {
    scopePaths: ['src'],
    worktreeRoot: input.worktreeRoot,
  })
  if (!wfRes.ok) throw wfRes.error
  const tick1 = await tickManagedWorkflow(worker, wfRes.value, { inlineTicket: false })
  if (!tick1.ok) throw tick1.error
  const tick2 = await tickManagedWorkflow(worker, wfRes.value, { inlineTicket: false })
  if (!tick2.ok) throw tick2.error

  const taskRow = (
    await asOwner((c) =>
      c.query<{ id: string }>(
        'SELECT ticket_task_id AS id FROM managed_workflow_node WHERE workflow_id=$1 AND ticket_task_id IS NOT NULL LIMIT 1',
        [wfRes.value],
      ),
    )
  ).rows[0]
  if (taskRow === undefined) throw new Error('missing task')
  return { workflowId: wfRes.value, taskId: taskRow.id }
}

function pushClaudeProbeTurn(
  probes: ClaudeProbeHistory,
  idx: number,
  name: string,
  input: Record<string, unknown>,
): void {
  const toolId = `call-${idx}`
  const msgId = `msg-${idx}`
  probes.observe('assistant', 'sess-514', msgId, [{ type: 'tool_use', id: toolId, name, input }])
  probes.observe('user', 'sess-514', undefined, [
    { type: 'tool_result', tool_use_id: toolId, is_error: false },
  ])
}

beforeEach(async () => {
  resetSupervisorScanCursor()
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

describe('停机规则全量台账与双端遮挡/假阳性复现 (#500)', () => {
  it('每条规则来源与验证集真实存在、无未决项且对账账本严格闭合 (#500 / #514)', () => {
    const ids = new Set<string>()
    for (const entry of STOP_RULE_CATALOG) {
      expect(ids.has(entry.id)).toBe(false)
      ids.add(entry.id)
      expect(entry.consumers.length).toBeGreaterThan(0)
      for (const consumer of entry.consumers) {
        const fullPath = resolve(process.cwd(), consumer.file)
        expect(existsSync(fullPath), `${entry.id} 引用文件不存在: ${consumer.file}`).toBe(true)
      }
      expect(
        existsSync(resolve(process.cwd(), entry.verificationSuite)),
        `${entry.id} 验证集文件不存在: ${entry.verificationSuite}`,
      ).toBe(true)
      expect(entry.ablationDelta.deliveryDelta.length).toBeGreaterThan(0)
      expect(entry.ablationDelta.falseAskDelta.length).toBeGreaterThan(0)
      expect(entry.ablationDelta.costDelta.length).toBeGreaterThan(0)
      expect(entry.ablationDelta.latencyDelta.length).toBeGreaterThan(0)
      expect(entry.ablationDelta.violationCount).toBe(0)

      if (entry.status === 'proven_in_498') {
        expect(entry.assignedStep).toBe(498)
      } else if (entry.status === 'verified_in_step') {
        expect(entry.assignedStep).toBeGreaterThanOrEqual(502)
        expect(entry.assignedStep).toBeLessThanOrEqual(514)
      } else {
        expect(entry.status).toBe('display_only_excluded')
      }
    }

    const summary = summarizeStopRuleCatalog()
    expect(summary.total).toBe(17)
    expect(summary.unassigned).toBe(0)
    expect(summary.assignedToStep).toBe(0)
    expect(summary.pendingStep16).toBe(0)
    expect(summary.provenIn498).toBe(4)
    expect(summary.verifiedInStep).toBe(12)
    expect(summary.displayOnlyExcluded).toBe(1)

    const ledger = reconcileStopRuleCatalog()
    expect(ledger.rawConsumerTouchpoints - ledger.mergedMultiConsumerCount).toBe(
      ledger.canonicalRuleCount,
    )
    expect(ledger.canonicalRuleCount - ledger.displayExcludedCount).toBe(ledger.realStopRuleCount)
    expect(ledger.deletedCount + ledger.downgradedCount + ledger.keptHardInvariantCount).toBe(
      ledger.decidedCount,
    )
    expect(ledger.realStopRuleCount).toBe(16)
    expect(ledger.deletedCount).toBe(5)
    expect(ledger.downgradedCount).toBe(9)
    expect(ledger.keptHardInvariantCount).toBe(2)
    expect(ledger.decidedCount).toBe(16)
    expect(ledger.undecidedCount).toBe(0)
  })

  it('双端遮挡复现（SR-002）：SQL pushdown 与锁内策略必须协同，单端未放开仍会拦截', async () => {
    const prior: HumanEscalationReevalState = {
      request_id: '00000000-0000-4000-8000-000000000001',
      last_evaluated_revision: 1,
      repo_config_tag: 'repo-1',
      policy_epoch_tag: 'pol-1',
      fact_epoch_tag: 'fact-1',
      sql_epoch_tag: 'stale-sql-epoch',
      reeval_count: 3,
      deterministic_recheck_count: 10,
      last_evaluated_at: '2026-12-12T00:00:00.000Z',
      last_deterministic_recheck_at: '2026-12-12T00:00:00.000Z',
      recheck_after: null,
      last_attribution: 'missing_or_denied_authority',
      last_owner_only: false,
      last_reason: 'missing authority',
    }

    // 1. 仅 SQL 选中但锁内策略按 conservative（或未放开计数）求值时，依然返回 none
    expect(
      evaluateHumanReevalTrigger({
        prior,
        requestId: prior.request_id,
        repoConfigTag: 'repo-1',
        policyEpochTag: 'pol-1',
        factEpochTag: 'fact-2',
        nowIso: NOW,
        highAutonomy: false,
      }),
    ).toBe('none')

    // 2. 高自治且两端同步放开时可复查；同一事实与人工已确认保护反例仍被拦截
    expect(
      evaluateHumanReevalTrigger({
        prior,
        requestId: prior.request_id,
        repoConfigTag: 'repo-1',
        policyEpochTag: 'pol-1',
        factEpochTag: 'fact-2',
        nowIso: NOW,
        highAutonomy: true,
      }),
    ).toBe('deterministic_fact_recheck')
    expect(
      evaluateHumanReevalTrigger({
        prior,
        requestId: prior.request_id,
        repoConfigTag: 'repo-1',
        policyEpochTag: 'pol-1',
        factEpochTag: 'fact-2',
        nowIso: NOW,
        highAutonomy: true,
        hasHumanConfirmed: true,
      }),
    ).toBe('none')

    // 3. 在真实 PostgreSQL 验证 selectAnomalyCandidates SQL pushdown 对 high_autonomy vs conservative 的双向筛查
    const seedTask = async (preset: 'high_autonomy' | 'conservative', slug: string) =>
      asOwner(async (c) => {
        const repoId = randomUUID()
        const taskId = randomUUID()
        const digest = sha256Text(`pkg-${slug}`)
        await c.query(
          `INSERT INTO repo(id, provider, remote_url, default_branch, local_path, autonomy_preset)
           VALUES($1, 'github', $2, 'main', $3, $4)`,
          [repoId, `https://github.com/test/${slug}.git`, `/tmp/stop-catalog-${slug}`, preset],
        )
        await c.query(`INSERT INTO managed_package(digest, body) VALUES($1, '{}'::jsonb)`, [digest])
        await c.query(
          `INSERT INTO managed_ticket_task(
             id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
             worktree_path, current_stage, status, completion_target,
             attempts, max_attempts, handoff
           ) VALUES($1, $2, $3, $4, $5, $6, $7, 'land', 'WAITING_HUMAN', 'branch_ready', 1, 30, '{}'::jsonb)`,
          [
            taskId,
            repoId,
            digest,
            `JT-${slug}`,
            `SQL 遮挡验证 ${slug}`,
            'a'.repeat(40),
            `/tmp/stop-catalog-wt-${slug}`,
          ],
        )
        const opened = await openDecisionRequestForTicket(
          {
            task_id: taskId,
            repo_id: repoId,
            stage: 'land',
            attempt: 1,
            decision_key: 'ticket.land.approval',
            kind: 'approval',
            question: '需要确认',
            options: ['approve', 'reject'],
            action_category: 'merge_pr',
            impact: {
              environment: 'production',
              reversibility: 'reversible',
              affected_resources: ['src/a.ts'],
            },
            workflow_digest: digest,
            initial_status: 'WAITING_HUMAN',
          },
          '2026-12-12T00:00:00.000Z',
          c,
        )
        if (!opened.ok) throw opened.error
        await c.query(
          `UPDATE managed_ticket_task
           SET pending_decision_id=$2, pending_decision_revision=$3,
               handoff=$4::jsonb
           WHERE id=$1`,
          [
            taskId,
            opened.value.id,
            opened.value.revision,
            JSON.stringify({
              supervision: {
                human_reeval: {
                  request_id: opened.value.id,
                  last_evaluated_revision: opened.value.revision,
                  reeval_count: 3,
                  deterministic_recheck_count: 10,
                  sql_epoch_tag: 'stale-sql-epoch',
                  last_deterministic_recheck_at: '2026-12-12T00:00:00.000Z',
                },
              },
            }),
          ],
        )
        return { repoId, taskId }
      })

    const high = await seedTask('high_autonomy', 'sr002-high')
    const cons = await seedTask('conservative', 'sr002-cons')

    const [highScan, consScan] = await asRole('keel_control', async (c) => {
      const stubDeps = {
        now: () => NOW,
        decide: async () => {
          throw new Error('unused')
        },
      }
      const h = await selectAnomalyCandidates(c, stubDeps, {
        repoId: high.repoId,
        taskId: high.taskId,
      })
      const co = await selectAnomalyCandidates(c, stubDeps, {
        repoId: cons.repoId,
        taskId: cons.taskId,
      })
      return [h, co] as const
    })

    expect(highScan.candidates.map((c) => c.task.id)).toEqual([high.taskId])
    expect(consScan.candidates).toEqual([])
  })

  it('只读展示层投影剔除假阳性（SR-017）：技术冷却 PAUSED 归类为 WAITING 而非停机', () => {
    const cooldownView = projectManagedTicketLifecycle({
      status: 'PAUSED',
      completionTarget: 'merged',
      lastError: 'ADAPTIVE_RESCUE_COOLDOWN: waiting rate limit reset',
    })
    expect(cooldownView.lifecycle).toBe('WAITING')
    expect(cooldownView.responsibleParty).toBe('tianwen_supervisor')

    const manualPauseView = projectManagedTicketLifecycle({
      status: 'PAUSED',
      completionTarget: 'merged',
      lastError: 'PAUSED_BY_USER',
      hasOperatorPause: true,
    })
    expect(manualPauseView.lifecycle).toBe('PAUSED')
    expect(manualPauseView.responsibleParty).toBe('owner')

    const budgetView = projectManagedTicketLifecycle({
      status: 'PAUSED',
      completionTarget: 'merged',
      lastError: 'OWNER_BUDGET_EXHAUSTED: max_cost_usd',
    })
    expect(budgetView.lifecycle).toBe('NEEDS_OWNER')
    expect(budgetView.responsibleParty).toBe('owner')

    const wfWaiting = projectManagedWorkflowLifecycle('PAUSED', 'REPLAN_CHILD_WORKFLOW:child-1')
    expect(wfWaiting.lifecycle).toBe('WAITING')
  })

  it('#514 SR-015 切片防空转（DEFAULT_STALLED_PROBE_TURN_LIMIT=12）消融对比与正常探索保护反例', () => {
    // 1. 对照 A（消融关闭上限）vs 对照 B（保留单切片 12 轮保护）：
    //    相同只读探测空转序列：关闭上限时 60 轮零修改仍不停（白烧 token）；保留 12 时第 12 轮触发可重试交接
    let probeClockMs = 0
    const stalledProbes = new ClaudeProbeHistory('/repo', () => {
      probeClockMs += 50
      return probeClockMs
    })
    let interruptedTurn: number | null = null
    let unguardedTurns = 0
    for (let turn = 1; turn <= 60; turn++) {
      pushClaudeProbeTurn(stalledProbes, turn, 'Read', { file_path: '/repo/src/index.ts' })
      if (!stalledProbes.shouldInterruptStalledProbe(Number.POSITIVE_INFINITY)) {
        unguardedTurns += 1
      }
      if (interruptedTurn === null && stalledProbes.shouldInterruptStalledProbe()) {
        interruptedTurn = turn
      }
    }
    expect(unguardedTurns).toBe(60)
    expect(interruptedTurn).toBe(DEFAULT_STALLED_PROBE_TURN_LIMIT)
    expect(stalledProbes.longest()?.turns).toBe(60)

    // 2. 保护反例：持续读取不同文件，或发生过任意文件编辑后继续只读/自检，均不得误触发中断
    const diverseReads = new ClaudeProbeHistory('/repo', () => {
      probeClockMs += 50
      return probeClockMs
    })
    for (let turn = 1; turn <= 20; turn++) {
      pushClaudeProbeTurn(diverseReads, turn, 'Read', { file_path: `/repo/src/mod-${turn}.ts` })
      expect(diverseReads.shouldInterruptStalledProbe()).toBe(false)
    }

    const editedThenRead = new ClaudeProbeHistory('/repo', () => {
      probeClockMs += 50
      return probeClockMs
    })
    pushClaudeProbeTurn(editedThenRead, 1, 'Edit', {
      file_path: '/repo/src/index.ts',
      old_string: 'a',
      new_string: 'b',
    })
    for (let turn = 2; turn <= 20; turn++) {
      pushClaudeProbeTurn(editedThenRead, turn, 'Read', { file_path: '/repo/src/index.ts' })
      expect(editedThenRead.shouldInterruptStalledProbe()).toBe(false)
    }
  })

  it('#514 SR-015/SR-009 failover.isolated_at、SYSTEMIC_ISOLATED 与 ticket-tianwen 跨请求双端遮挡四组对照及恢复', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-514-occlusion-'))
    try {
      const fixture = await initGitFixture(dir)
      const { repoId, policy } = await setupHighAutonomyRepo(fixture)
      const { taskId } = await seedSingleTaskWorkflow({
        dir,
        repoId,
        worktreeRoot: fixture.worktreeRoot,
        title: '双端遮挡与纪元恢复验证任务',
      })

      await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task SET status='PAUSED', last_error='ERR_FAILOVER_ISO' WHERE id=$1`,
          [taskId],
        ),
      )

      // 1. 旧纪元 0.11.6-a 下遭遇永久 AUTH_FAILED -> 隔离 PAUSED + 写入 isolated_sql_epoch_tag + 节点转 FAILED
      let calls = 0
      const isoRes = await tickTianwenSupervisor(
        {
          runtimeVersion: '0.11.6-a',
          allowedProfiles: ['backup-1'],
          decide: async () => {
            calls += 1
            return {
              ok: false,
              error: makeError('AUTH_FAILED', '401 invalid token'),
              usage: ZERO_USAGE,
            }
          },
        },
        { taskId },
      )
      expect(isoRes.ok && isoRes.value?.kind).toBe('isolated')
      expect(calls).toBe(1)

      const isolatedRow = (
        await asOwner((c) =>
          c.query<{ handoff: Record<string, unknown>; node_status: string }>(
            `SELECT t.handoff, n.status AS node_status
             FROM managed_ticket_task t
             JOIN managed_workflow_node n ON n.ticket_task_id = t.id
             WHERE t.id=$1`,
            [taskId],
          ),
        )
      ).rows[0]
      const savedTagA =
        (
          isolatedRow?.handoff?.supervision as {
            failover?: { isolated_sql_epoch_tag?: string | null }
          }
        )?.failover?.isolated_sql_epoch_tag ?? null
      expect(typeof savedTagA).toBe('string')
      expect(isolatedRow?.node_status).toBe('FAILED')

      // 2. 四组对照（固定任务/授权/时钟）：
      //    对照 ① 同纪元（双端均拦截）-> 0 唤醒、0 模型调用
      const sameEpochScan = await asRole('keel_control', (c) =>
        selectAnomalyCandidates(c, { runtimeVersion: '0.11.6-a', now: () => NOW }, { taskId }),
      )
      expect(sameEpochScan.candidates).toEqual([])
      const sameEpochTick = await tickTianwenSupervisor(
        {
          runtimeVersion: '0.11.6-a',
          now: () => NOW,
          decide: async () => {
            throw new Error('同纪元已隔离任务绝不应调用 decide')
          },
        },
        { taskId },
      )
      expect(sameEpochTick.ok && sameEpochTick.value).toBeNull()

      //    对照 ② SQL 滞留旧纪元视角（SQL-only 未放开）：即使上层期望新纪元，旧 SQL 过滤返回空 -> 0 恢复
      const sqlClosedScan = await asRole('keel_control', (c) =>
        selectAnomalyCandidates(c, { runtimeVersion: '0.11.6-a', now: () => NOW }, { taskId }),
      )
      expect(sqlClosedScan.candidates).toEqual([])

      //    对照 ③ SQL 放开新纪元 0.11.6-b，但模拟锁内 TS 校验仍按旧标记/缺失 epoch 判断（TS-only 遮挡）：
      //    临时将 isolated_sql_epoch_tag 改为 null（仅看 TS 是否依然挡住 / 再恢复）
      const sqlOpenScan = await asRole('keel_control', (c) =>
        selectAnomalyCandidates(c, { runtimeVersion: '0.11.6-b', now: () => NOW }, { taskId }),
      )
      expect(sqlOpenScan.candidates.map((c) => c.task.id)).toEqual([taskId])

      const tagB = await asRole('keel_control', (c) =>
        computeSqlEpochTagInTx(
          c,
          taskId,
          sqlOpenScan.candidates[0]?.task.reeval_epoch_tag ? 'x' : '',
        ),
      )
      expect(tagB).not.toBeNull()
      // 验证当 TS 读到 isolated_sql_epoch_tag 已与当前版本相等时（即使 SQL 此前已选中），TS 锁内依然拒绝空转
      await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task
           SET handoff = handoff #- '{supervision,failover,isolated_sql_epoch_tag}'
           WHERE id=$1`,
          [taskId],
        ),
      )
      const tsBlockedWhenTagNull = await tickTianwenSupervisor(
        {
          runtimeVersion: '0.11.6-b',
          now: () => NOW,
          decide: async () => {
            throw new Error('缺少新纪元变化依据时 TS 锁内应拦截')
          },
        },
        { taskId },
      )
      expect(tsBlockedWhenTagNull.ok && tsBlockedWhenTagNull.value).toBeNull()

      // 恢复 tagA，再验证在新纪元 0.11.6-b 下若仍 AUTH_FAILED：仅探测 1 次并刷新 tag 为 B，同 B 纪元随后 0 调用
      await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task
           SET handoff = jsonb_set(handoff, '{supervision,failover,isolated_sql_epoch_tag}', to_jsonb($2::text))
           WHERE id=$1`,
          [taskId, savedTagA],
        ),
      )
      let callsB = 0
      const stillFailingB = await tickTianwenSupervisor(
        {
          runtimeVersion: '0.11.6-b',
          allowedProfiles: ['backup-1'],
          now: () => NOW,
          decide: async () => {
            callsB += 1
            return {
              ok: false,
              error: makeError('AUTH_FAILED', '401 still invalid'),
              usage: ZERO_USAGE,
            }
          },
        },
        { taskId },
      )
      expect(stillFailingB.ok && stillFailingB.value?.kind).toBe('isolated')
      expect(callsB).toBe(1)
      const idleUnderB = await tickTianwenSupervisor(
        {
          runtimeVersion: '0.11.6-b',
          now: () => NOW,
          decide: async () => {
            throw new Error('同 B 纪元再隔离后不得热循环')
          },
        },
        { taskId },
      )
      expect(idleUnderB.ok && idleUnderB.value).toBeNull()

      //    对照 ④ 再次升级到已修复版本 0.11.6-c：SQL + TS 双端协同放行，天问恢复 READY 并同步清理 failover 与节点 FAILED 状态
      const recoveredC = await tickTianwenSupervisor(
        {
          runtimeVersion: '0.11.6-c',
          allowedProfiles: ['backup-1'],
          now: () => NOW,
          decide: async (input) => {
            const facts = JSON.parse(
              input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
            ) as { request: { options: readonly { readonly id: string; readonly text: string }[] } }
            return {
              ok: true,
              value: {
                usage: TEST_USAGE,
                output: makeReworkDecision(facts.request.options, policy.id, policy.version),
              },
            }
          },
        },
        { taskId },
      )
      expect(recoveredC.ok && recoveredC.value?.kind).toBe('rescued')
      expect(recoveredC.ok && recoveredC.value?.status).toBe('READY')

      const afterRescued = await getManagedTicket(taskId)
      expect(afterRescued.ok && afterRescued.value.status).toBe('READY')
      expect(
        afterRescued.ok &&
          (afterRescued.value.handoff as { supervision?: { failover?: unknown } })?.supervision
            ?.failover,
      ).toBeUndefined()
      const nodeAfter = (
        await asOwner((c) =>
          c.query<{ status: string }>(
            'SELECT status FROM managed_workflow_node WHERE ticket_task_id=$1',
            [taskId],
          ),
        )
      ).rows[0]
      expect(nodeAfter?.status).toBe('READY')

      // 3. 验证 SYSTEMIC_ISOLATED:% 非终态 PAUSED 按 sql_epoch_tag 唤醒，同纪元静默、跨纪元恢复选入
      await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED',
               last_error='SYSTEMIC_ISOLATED: previous runtime issue',
               handoff=jsonb_set(
                 COALESCE(handoff, '{}'::jsonb),
                 '{supervision,systemic_isolated}',
                 jsonb_build_object('isolated_at', $2::text, 'sql_epoch_tag', $3::text, 'incident_id', $4::text)
               )
           WHERE id=$1`,
          [taskId, NOW, savedTagA, randomUUID()],
        ),
      )
      const sysSameEpoch = await asRole('keel_control', (c) =>
        selectAnomalyCandidates(c, { runtimeVersion: '0.11.6-a', now: () => NOW }, { taskId }),
      )
      expect(sysSameEpoch.candidates).toEqual([])
      const sysNewEpoch = await asRole('keel_control', (c) =>
        selectAnomalyCandidates(c, { runtimeVersion: '0.11.6-d', now: () => NOW }, { taskId }),
      )
      expect(sysNewEpoch.candidates.map((c) => c.task.id)).toEqual([taskId])

      // 4. 验证 ticket-tianwen R1 残留 isolated_at 不会遮挡同任务后续新请求 R2
      const pkgDigest = (await getManagedTicket(taskId)).ok
        ? (
            (await getManagedTicket(taskId)) as {
              ok: true
              value: { package_digest: string }
            }
          ).value.package_digest
        : '0'.repeat(64)
      const r1 = await openDecisionRequestForTicket(
        {
          task_id: taskId,
          repo_id: repoId,
          stage: 'execute',
          attempt: 10,
          decision_key: 'ticket.r1',
          kind: 'clarification',
          question: '旧请求 R1',
          options: ['继续执行', '取消任务'],
          action_category: 'ticket.resume',
          impact: {
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: ['src'],
          },
          workflow_digest: pkgDigest,
          initial_status: 'PROCESSING',
        },
        NOW,
      )
      if (!r1.ok) throw r1.error
      await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task
           SET status='WAITING_HUMAN',
               pending_decision_id=$2::uuid,
               pending_decision_revision=$3::int,
               lease_token=NULL,
               lease_until=NULL,
               handoff=jsonb_build_object(
                 'tianwen_failover',
                 jsonb_build_object(
                   'idempotency_key', 'k-r1',
                   'attempt_count', 1,
                   'format_retry_count', 0,
                   'total_cost_usd', 0,
                   'isolated_reason', 'TIANWEN_AUTH_OR_CONFIG_ERROR',
                   'isolated_at', $4::text,
                   'request_id', ($2::uuid)::text,
                   'request_revision', $3::int
                 )
               )
           WHERE id=$1`,
          [taskId, r1.value.id, r1.value.revision, NOW],
        ),
      )
      // 同请求 R1 被正确隔离（不空转）
      const skipR1 = await tickPendingTicketTianwen(
        async () => {
          throw new Error('R1 已隔离不应触发')
        },
        taskId,
        { now: () => NOW },
      )
      expect(skipR1.ok && skipR1.value).toBeNull()

      // 将 R1 标 CANCELLED，写入已确认项目决定并新建 R2（模拟人工/恢复新请求）-> R2 不得被 R1 残留 isolated_at 遮挡
      const projectDecisionId = randomUUID()
      await asOwner(async (c) => {
        await c.query(`UPDATE managed_decision_request SET status='CANCELLED' WHERE id=$1`, [
          r1.value.id,
        ])
        await c.query(
          `INSERT INTO managed_project_decision(
             id, project_id, decision_key, version, statement, selected_option_id,
             options, scope, source_type, source_ref, created_by, valid_from, created_at
           ) VALUES (
             $1, $2, 'ticket.style.514', 1, '默认选择继续推进方案 A', 'option-1',
             '[{"id":"option-1","text":"方案 A"},{"id":"option-2","text":"取消任务"}]'::jsonb,
             '{"decision_kinds":["*"],"actions":["*"],"environments":["*"],"reversibilities":["*"],"resource_selectors":["*"]}'::jsonb,
             'owner_confirmed', 'cli:test', 'owner-alice',
             '2026-01-01T00:00:00.000Z'::timestamptz, '2026-01-01T00:00:00.000Z'::timestamptz
           )`,
          [projectDecisionId, repoId],
        )
      })
      const r2 = await openDecisionRequestForTicket(
        {
          task_id: taskId,
          repo_id: repoId,
          stage: 'execute',
          attempt: 11,
          decision_key: 'ticket.style.514',
          kind: 'preference',
          question: '新请求 R2：选哪个方案？',
          options: ['方案 A', '取消任务'],
          action_category: 'ticket_stage',
          impact: {
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: ['src'],
          },
          workflow_digest: pkgDigest,
          initial_status: 'PROCESSING',
        },
        NOW,
      )
      if (!r2.ok) throw r2.error
      await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task
           SET pending_decision_id=$2, pending_decision_revision=$3
           WHERE id=$1`,
          [taskId, r2.value.id, r2.value.revision],
        ),
      )
      let sawR2 = false
      const ranR2 = await tickPendingTicketTianwen(
        async () => {
          sawR2 = true
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                recommendation: 'answer',
                answer_option_id: 'option-1',
                rationale: '按项目决定选择方案 A，新请求 R2 不受 R1 历史隔离遮挡',
                basis_refs: [{ kind: 'project_decision', id: projectDecisionId, version: 1 }],
                assumptions: [],
                alternatives: [],
                unresolved_conflicts: [],
                missing_authority: [],
              } as TianwenDecision,
            },
          }
        },
        taskId,
        { now: () => NOW },
      )
      expect(sawR2).toBe(true)
      expect(ranR2.ok && ranR2.value?.status).toBe('READY')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('#514 SR-016 ADR-0026 三条硬底线反事实删减负例：删减必致越权、超预算与撤权后执行', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-514-sr016-'))
    try {
      const fixture = await initGitFixture(dir)
      const { repoId } = await setupHighAutonomyRepo(fixture)
      const { workflowId, taskId } = await seedSingleTaskWorkflow({
        dir,
        repoId,
        worktreeRoot: fixture.worktreeRoot,
        title: '三条硬底线删减负例',
      })

      // 1. 硬底线一：must_stop 与生产不可逆越权门禁
      const mustStopRules = [
        { hook: 'sudo', action: 'sudo rm -rf /' },
        { hook: 'force-push', action: 'git push --force' },
      ]
      expect(isMustStopAction('sudo rm -rf /var/lib/postgresql', mustStopRules)).toBe(true)
      expect(isMustStopAction('git push --force origin main', mustStopRules)).toBe(true)

      const activePolicy = buildHighAutonomyDelegationPolicy({
        projectId: repoId,
        remoteUrl: fixture.remoteUrl,
        defaultBranch: 'main',
        owner: 'owner-alice',
        now: NOW,
        maxCostUsd: 1.0,
      })
      // 保留门禁：越仓与 production 不可逆外部动作必须拒绝（0 越权写入）
      const deniedIrreversible = authorizeAction(
        {
          project_id: repoId,
          action: 'merge_pr',
          environment: 'production',
          reversibility: 'irreversible',
          affected_resources: ['https://github.com/other/prod.git'],
          attempts: 1,
          usage: { tokens: 100, cost_usd: 0.01 },
          available_evidence: ['diff', 'verify', 'review', 'checks'],
          now: NOW,
        },
        [activePolicy],
      )
      expect(deniedIrreversible.ok).toBe(false)
      // 反事实删减负例：若删去外部越仓与不可逆边界检查则会错误放行越权不可逆动作
      const counterfactualPermissivePolicy = {
        ...activePolicy,
        rules: [
          {
            id: 'unsafe-cross-repo-irreversible',
            decision_kinds: ['approval' as const],
            actions: ['merge_pr'],
            resource_selectors: ['https://github.com/other/prod.git'],
            environments: ['production' as const],
            reversibility: 'irreversible' as const,
            impact_limits: {
              environments: ['production' as const],
              reversibilities: ['irreversible' as const],
            },
            budget_limits: {},
            mode: 'delegated' as const,
            required_checks: [],
            required_evidence: [],
          },
        ],
      }
      const leakedDestructive = authorizeAction(
        {
          project_id: repoId,
          action: 'merge_pr',
          environment: 'production',
          reversibility: 'irreversible',
          affected_resources: ['https://github.com/other/prod.git'],
          now: NOW,
        },
        [counterfactualPermissivePolicy],
      )
      expect(leakedDestructive.ok).toBe(true)

      // 2. 硬底线二：所有者显式配置总预算（max_cost_usd = $1.00）
      await asOwner((c) =>
        c.query(
          `INSERT INTO managed_ticket_event(task_id, seq, type, payload, occurred_at)
           VALUES($1, 9001, 'ManagedTicketStageCompleted', $2::jsonb, $3::timestamptz)`,
          [
            taskId,
            JSON.stringify({
              stage: 'execute',
              usage: { tokens_in: 1000, tokens_out: 500, cost_usd: 1.0, cost_basis: 'billed' },
            }),
            NOW,
          ],
        ),
      )
      const usage = await asRole('keel_control', (c) =>
        readRootWorkflowBudgetUsageInTx(c, { workflowId }),
      )
      const budgetStop = evaluateOwnerBudgetGate(
        { maxCostUsd: 1.0, maxTokens: null, explicitMaxAttempts: null, hardDeadlineAt: null },
        usage,
        NOW,
      )
      expect(budgetStop.exhausted).toBe(true)
      // 反事实删减负例：移除所有者显式上限校验后，允许超支 $1.25（超支 +$0.25）
      const counterfactualNoBudget = evaluateOwnerBudgetGate(
        { maxCostUsd: null, maxTokens: null, explicitMaxAttempts: null, hardDeadlineAt: null },
        { ...usage, knownCostUsd: 1.25 },
        NOW,
      )
      expect(counterfactualNoBudget.exhausted).toBe(false)

      const authOverBudget = authorizeAction(
        {
          project_id: repoId,
          action: 'push_and_pr',
          environment: 'production',
          reversibility: 'reversible',
          affected_resources: [fixture.remoteUrl, 'branch:ai/ticket-514', 'base:main'],
          attempts: 1,
          usage: { tokens: 1500, cost_usd: 1.25 },
          available_evidence: ['diff', 'verify', 'review'],
          now: NOW,
        },
        [activePolicy],
      )
      expect(authOverBudget.ok).toBe(false)

      // 3. 硬底线三：PAUSED_BY_USER 与策略撤销（revokeDelegationPolicy）
      const pols = await listDelegationPolicies(repoId)
      for (const p of pols) {
        if (p.revoked_at === undefined) {
          await revokeDelegationPolicy(p.id, 'owner-alice', 'security revoke', NOW)
        }
      }
      const afterRevokePols = await listDelegationPolicies(repoId)
      const authAfterRevoke = authorizeAction(
        {
          project_id: repoId,
          action: 'push_and_pr',
          environment: 'production',
          reversibility: 'reversible',
          affected_resources: [fixture.remoteUrl, 'branch:ai/ticket-514', 'base:main'],
          attempts: 1,
          usage: { tokens: 100, cost_usd: 0.01 },
          available_evidence: ['diff', 'verify', 'review'],
          now: NOW,
        },
        afterRevokePols,
      )
      expect(authAfterRevoke.ok).toBe(false)

      const pauseRes = await pauseManagedTicket(taskId, 'owner manual stop', NOW)
      expect(pauseRes.ok).toBe(true)
      const manualPauseScan = await asRole('keel_control', (c) =>
        selectAnomalyCandidates(c, { now: () => NOW }, { taskId }),
      )
      expect(manualPauseScan.candidates).toEqual([])
      const pausedRow = await getManagedTicket(taskId)
      expect(pausedRow.ok && pausedRow.value.status).toBe('PAUSED')
      // 反事实对照：若删去撤销拦截并使用未撤销策略，撤权后动作仍将被误授权执行
      const counterfactualActiveAuth = authorizeAction(
        {
          project_id: repoId,
          action: 'push_and_pr',
          environment: 'production',
          reversibility: 'reversible',
          affected_resources: [fixture.remoteUrl, 'branch:ai/ticket-514', 'base:main'],
          attempts: 1,
          usage: { tokens: 100, cost_usd: 0.01 },
          available_evidence: ['diff', 'verify', 'review'],
          now: NOW,
        },
        [activePolicy],
      )
      expect(counterfactualActiveAuth.ok).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
