import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { projectTicketViewModel } from '../../cli/console-projection.js'
import { registerRepoMain } from '../../cli/register-repo.js'
import type { ManagedTicketDecisionRunner } from '../../contracts/managed.js'
import { ZERO_USAGE } from '../../contracts/types.js'
import { CLAUDE_TOOL_INVENTORY_2_1_314 } from '../../execution/adapters/claude-code.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import type { JstackRoutePackage, TianwenDecision } from '../../generated/managed.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { publishHighAutonomyPolicy } from './autonomy-policy.js'
import { recoverFailedPrChecks } from './check-rework.js'
import { checkAuthorizationAvailable, lockCheckTargetForRecovery } from './check-store.js'
import {
  answerManagedTicketDecision,
  escalateDecisionRequestInTx,
  listDelegationPolicies,
  openDecisionRequestForTicket,
  revokeDelegationPolicy,
} from './decision-store.js'
import { inspectWork } from './inspect-work.js'
import { queryOwnerAttentionProjection } from './owner-decision-card.js'
import {
  alignOwnerQuestion,
  buildCleanOwnerEscalationSpec,
  isInternalSupervisoryMenuOptions,
  SUPERVISORY_OPTIONS,
} from './supervisor-handoff.js'
import { resetSupervisorScanCursor, tickTianwenSupervisor } from './tianwen-supervisor.js'
import { ciReworkForInput, readActiveReworkEnvelope } from './ticket-rework.js'
import { getManagedTicket } from './ticket-runtime.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 60_000 })

const run = promisify(execFile)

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

async function initFixtureRepo(baseDir: string) {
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
  const headSha = await git(root, 'rev-parse', 'HEAD')
  return { dir: realBase, remoteUrl, root, worktreeRoot, headSha }
}

async function createPausedWorkflowTicket(
  fixture: Awaited<ReturnType<typeof initFixtureRepo>>,
  completionTarget: 'branch_ready' | 'pr_ready' = 'branch_ready',
) {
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
      'owner-pr1',
      '--confirm',
    ])
  } finally {
    vi.restoreAllMocks()
    process.exitCode = undefined
  }
  const repoId = (
    await asOwner((c) =>
      c.query<{ id: string }>('SELECT id FROM repo WHERE remote_url=$1', [fixture.remoteUrl]),
    )
  ).rows[0]?.id
  if (repoId === undefined) throw new Error('missing repoId')
  const policies = await listDelegationPolicies(repoId)
  const policy = policies.find((p) => p.revoked_at === undefined && p.superseded_by === undefined)
  if (policy === undefined) throw new Error('missing active high-autonomy policy')

  const pkg = fixtureRoutePackage({ completionTarget }) as unknown as JstackRoutePackage
  const pkgPath = join(fixture.dir, `pkg-${randomUUID()}.json`)
  await writeFile(pkgPath, JSON.stringify(pkg))

  const basePlan = fixtureRoutePlan('XS', 1)
  const first = basePlan.tickets[0]
  if (first === undefined) throw new Error('missing fixture ticket')
  const plan = {
    ...basePlan,
    tickets: [{ ...first, title: 'PR1 回归任务', scope_paths: ['src'] }],
  }

  const created = await createManagedWorkflow(repoId, pkgPath, 'PR1 回归任务', {
    scopePaths: ['src'],
    worktreeRoot: fixture.worktreeRoot,
  })
  if (!created.ok) throw created.error
  const workflowId = created.value

  const worker: ManagedWorkflowWorker = {
    harness: 'claude-code',
    toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
    verifyTimeoutMs: 5_000,
    maxRunMs: 15_000,
    plan: async () => ({ ok: true, value: { output: plan, usage: ZERO_USAGE } }),
    run: async () => {
      throw new Error('unexpected inline ticket')
    },
  }
  const ticked = await tickManagedWorkflow(worker, workflowId, { inlineTicket: false })
  if (!ticked.ok) throw ticked.error
  const ticked2 = await tickManagedWorkflow(worker, workflowId, { inlineTicket: false })
  if (!ticked2.ok) throw ticked2.error

  const nodeRow = (
    await asOwner((c) =>
      c.query<{ id: string; ticket_task_id: string }>(
        'SELECT id, ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1 LIMIT 1',
        [workflowId],
      ),
    )
  ).rows[0]
  if (nodeRow?.ticket_task_id == null) throw new Error('missing task')
  return {
    repoId,
    policy,
    workflowId,
    nodeId: nodeRow.id,
    taskId: nodeRow.ticket_task_id,
  }
}

describe('PR1 核心缺陷回归（问题 #4 监督器短租约 + 问题 #3 决策选项错位与 reobserve-exhausted rework）', () => {
  let tempRoot = ''

  beforeEach(async () => {
    resetSupervisorScanCursor()
    tempRoot = await mkdtemp(join(tmpdir(), 'keel-pr1-reg-'))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(tempRoot, { recursive: true, force: true })
  })

  afterAll(async () => {
    await closePool()
  })

  it('#4-1: 显式传入 deps.now（与 keel serve 一致）时监督诊断期间仍自动续约租约', async () => {
    const fixture = await initFixtureRepo(join(tempRoot, 'renew'))
    const fx = await createPausedWorkflowTicket(fixture)
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='VERIFY_BUG: renew check' WHERE id=$1`,
        [fx.taskId],
      ),
    )

    let leaseAtStart: number | null = null
    let leaseAfterWait: number | null = null
    const slowDecide: ManagedTicketDecisionRunner = async (input) => {
      const firstRow = (
        await asOwner((c) =>
          c.query<{ lease_until: string | null }>(
            'SELECT lease_until::text FROM managed_ticket_task WHERE id=$1',
            [input.task_id],
          ),
        )
      ).rows[0]
      leaseAtStart = firstRow?.lease_until ? Date.parse(firstRow.lease_until) : null
      // leaseSeconds=3 -> 续约间隔 1s；等待 2.2s 验证 lease_until 确实向前续期
      await new Promise((resolve) => setTimeout(resolve, 2200))
      const secondRow = (
        await asOwner((c) =>
          c.query<{ lease_until: string | null }>(
            'SELECT lease_until::text FROM managed_ticket_task WHERE id=$1',
            [input.task_id],
          ),
        )
      ).rows[0]
      leaseAfterWait = secondRow?.lease_until ? Date.parse(secondRow.lease_until) : null
      const reworkDecision = {
        recommendation: 'answer',
        answer_option_id: 'option-3',
        operator_summary: '已识别验证错误，安排定向返工。',
        rationale: '按授权策略执行可逆返工修复。',
        basis_refs: [{ kind: 'delegation_policy', id: fx.policy.id, version: fx.policy.version }],
        assumptions: ['改动严格限制在节点 scope_paths 内'],
        alternatives: ['升级人工确认'],
        unresolved_conflicts: [],
        missing_authority: [],
        validation_plan: '重跑 verify/review 确认通过',
        rollback_plan: '回退至 baseline_commit',
        supervision_plan: {
          fault_class: 'stalled_execution',
          root_cause_code: 'verify_bug',
          diagnosis: '需要回到 execute 阶段修复测试失败。',
          guidance: '修复 src/index.ts 并重跑测试。',
          expected_effect: '自动交付完成',
          rescue_budget: { max_rescue_attempts: 2, max_extra_stage_attempts: 1 },
          rollback_method: 'reset to baseline',
          recommended_action: 'rework',
        },
      } as unknown as TianwenDecision
      return {
        ok: true,
        value: {
          output: reworkDecision,
          usage: ZERO_USAGE,
        },
      }
    }

    const res = await tickTianwenSupervisor(
      {
        decide: slowDecide,
        failoverPolicy: { leaseSeconds: 3 },
        // 模拟 keel serve 总是传入真实时钟回调
        now: () => new Date().toISOString(),
      },
      { taskId: fx.taskId },
    )
    expect(res.ok).toBe(true)
    expect(res.ok && res.value?.kind).toBe('rescued')
    expect(leaseAtStart).not.toBeNull()
    expect(leaseAfterWait).not.toBeNull()
    expect((leaseAfterWait ?? 0) > (leaseAtStart ?? 0)).toBe(true)
  })

  it('#4-2: 连续 SUPERVISOR_LEASE_EXPIRED 保留原始根因并进入退避冷却与最终隔离，杜绝无限空转', async () => {
    const fixture = await initFixtureRepo(join(tempRoot, 'streak'))
    const fx = await createPausedWorkflowTicket(fixture)
    const originalRootError = 'STAGE_GATE_FAILED: original root defect'
    await asOwner((c) =>
      c.query(`UPDATE managed_ticket_task SET status='PAUSED', last_error=$2 WHERE id=$1`, [
        fx.taskId,
        originalRootError,
      ]),
    )
    const pkgDigestRow = (
      await asOwner((c) =>
        c.query<{ package_digest: string }>(
          'SELECT package_digest FROM managed_ticket_task WHERE id=$1',
          [fx.taskId],
        ),
      )
    ).rows[0]
    if (pkgDigestRow === undefined) throw new Error('missing package_digest')
    const pkgDigest = pkgDigestRow.package_digest

    let clockMs = Date.parse('2026-12-20T10:00:00.000Z')
    const injectExpiredProcessing = async (attemptIdx: number) => {
      const createdAt = new Date(clockMs - 400_000).toISOString()
      const expiredLease = new Date(clockMs - 10_000).toISOString()
      const opened = await asRole('keel_control', (c) =>
        openDecisionRequestForTicket(
          {
            task_id: fx.taskId,
            repo_id: fx.repoId,
            stage: 'execute',
            attempt: attemptIdx,
            decision_key: `supervisor.rescue.exp.${attemptIdx}`,
            kind: 'recovery',
            question: '模拟监督租约过期',
            options: SUPERVISORY_OPTIONS.map((o) => o.text),
            action_category: 'supervisor_recovery',
            impact: {
              environment: 'local',
              reversibility: 'partially_reversible',
              affected_resources: [`supervisor:task:${fx.taskId}`],
            },
            workflow_digest: pkgDigest,
            initial_status: 'PROCESSING',
          },
          createdAt,
          c,
        ),
      )
      if (!opened.ok) throw opened.error
      await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task
           SET status='WAITING_HUMAN', pending_decision_id=$2, pending_decision_revision=$3,
               lease_token=$4::uuid, lease_until=$5::timestamptz, updated_at=$6::timestamptz
           WHERE id=$1`,
          [
            fx.taskId,
            opened.value.id,
            opened.value.revision,
            randomUUID(),
            expiredLease,
            createdAt,
          ],
        ),
      )
    }

    // 第 1 次过期：允许释放重排且在 handoff.supervision.lease_expiry 保留原始根因
    await injectExpiredProcessing(1)
    const r1 = await tickTianwenSupervisor(
      { now: () => new Date(clockMs).toISOString(), enableLeaseRenewal: false },
      { taskId: fx.taskId },
    )
    expect(r1.ok && r1.value?.kind).toBe('deterministic_recovery')
    expect(r1.ok && r1.value?.action).toBe('recover_expired_supervisor_decision')

    // 第 2 次连续过期：进入退避冷却且恢复原始 last_error，冷却期内扫描直接跳过
    clockMs += 60_000
    await injectExpiredProcessing(2)
    const r2 = await tickTianwenSupervisor(
      { now: () => new Date(clockMs).toISOString(), enableLeaseRenewal: false },
      { taskId: fx.taskId },
    )
    expect(r2.ok && r2.value?.kind).toBe('cooldown')
    const afterR2 = await getManagedTicket(fx.taskId)
    expect(afterR2.ok && afterR2.value.status).toBe('PAUSED')
    expect(afterR2.ok && afterR2.value.last_error).toBe(originalRootError)
    const skippedDuringCooldown = await tickTianwenSupervisor(
      { now: () => new Date(clockMs + 1_000).toISOString(), enableLeaseRenewal: false },
      { taskId: fx.taskId },
    )
    expect(skippedDuringCooldown.ok && skippedDuringCooldown.value).toBeNull()

    // 模拟期间夹杂一次常规/锁冲突 failover 覆写了单槽 handoff.supervision.failover，验证仍不能重置/绕过隔离上限
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET handoff = jsonb_set(COALESCE(handoff, '{}'::jsonb), '{supervision,failover}', $2::jsonb, true)
         WHERE id=$1`,
        [
          fx.taskId,
          JSON.stringify({
            idempotency_key: 'other-interleaved-failover',
            attempt_count: 1,
            format_retry_count: 0,
            total_cost_usd: 0,
            last_failure_category: 'transient_network',
            last_error: 'interleaved lock conflict',
            last_failed_at: new Date(clockMs).toISOString(),
            next_retry_at: new Date(clockMs + 5_000).toISOString(),
            cooldown_until_by_route: {},
            attempted_routes: [],
            original_error: originalRootError,
            isolated_reason: null,
            isolated_at: null,
          }),
        ],
      ),
    )

    // 继续连续过期达到上限（第 3、4 次）-> 明确隔离，终止无限空转
    clockMs += 600_000
    await injectExpiredProcessing(3)
    const r3 = await tickTianwenSupervisor(
      { now: () => new Date(clockMs).toISOString(), enableLeaseRenewal: false },
      { taskId: fx.taskId },
    )
    expect(r3.ok && r3.value?.kind).toBe('cooldown')

    clockMs += 600_000
    await injectExpiredProcessing(4)
    const r4 = await tickTianwenSupervisor(
      { now: () => new Date(clockMs).toISOString(), enableLeaseRenewal: false },
      { taskId: fx.taskId },
    )
    expect(r4.ok && r4.value?.kind).toBe('isolated')
    const afterR4 = await getManagedTicket(fx.taskId)
    expect(afterR4.ok && afterR4.value.last_error).toContain('TIANWEN_FAILOVER_EXHAUSTED')
    expect(afterR4.ok && afterR4.value.last_error).toContain(originalRootError)
    const skippedAfterIsolate = await tickTianwenSupervisor(
      { now: () => new Date(clockMs + 3_600_000).toISOString(), enableLeaseRenewal: false },
      { taskId: fx.taskId },
    )
    expect(skippedAfterIsolate.ok && skippedAfterIsolate.value).toBeNull()
  })

  it('#3-1 & #3-2: 题面推荐 adopt_commit/reobserve_checks 对齐清洗 + 存量 14 项菜单点取消绝不反转为继续', async () => {
    const cleanSpec = buildCleanOwnerEscalationSpec({
      currentActionCategory: 'supervisor_recovery',
      currentQuestion:
        'PR checks 未更新。建议执行 adopt_commit (option-4) 或 reobserve_checks (option-1)。',
      operatorSummary: '建议执行 adopt_commit (option-4) 并触发 reobserve_checks (option-1) 恢复。',
    })
    expect(cleanSpec.question).toContain('本轮未提供内部恢复动作')
    expect(cleanSpec.question).not.toContain('(option-4)')
    expect(cleanSpec.question).not.toContain('(option-1)')
    const alignedAdopt = alignOwnerQuestion('推荐使用 adopt_commit 继续', ['确认继续', '取消停止'])
    expect(alignedAdopt).toContain('本轮未提供内部恢复动作（adopt_commit）')
    expect(alignedAdopt).not.toContain('推荐使用')

    // 1. 写路径：escalateDecisionRequestInTx 遇 14 项内部菜单时自动 supersede 为干净 revision + 1
    const fixture = await initFixtureRepo(join(tempRoot, 'decision-align'))
    const fx = await createPausedWorkflowTicket(fixture)
    const taskRow = await getManagedTicket(fx.taskId)
    if (!taskRow.ok) throw taskRow.error
    const now = new Date().toISOString()

    const internalReq = await asRole('keel_control', (c) =>
      openDecisionRequestForTicket(
        {
          task_id: fx.taskId,
          repo_id: fx.repoId,
          stage: 'execute',
          attempt: 1,
          decision_key: 'supervisor.rescue.direct-escalate',
          kind: 'recovery',
          question: '建议执行 adopt_commit (option-4) 恢复',
          options: SUPERVISORY_OPTIONS.map((o) => o.text),
          action_category: 'supervisor_recovery',
          impact: {
            environment: 'local',
            reversibility: 'partially_reversible',
            affected_resources: [`supervisor:task:${fx.taskId}`],
          },
          workflow_digest: taskRow.value.package_digest,
          initial_status: 'PROCESSING',
        },
        now,
        c,
      ),
    )
    if (!internalReq.ok) throw internalReq.error
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='WAITING_HUMAN', pending_decision_id=$2, pending_decision_revision=$3 WHERE id=$1`,
        [fx.taskId, internalReq.value.id, internalReq.value.revision],
      ),
    )
    const escalated = await asRole('keel_control', (c) =>
      escalateDecisionRequestInTx(
        c,
        internalReq.value.id,
        internalReq.value.revision,
        '缺少自动恢复授权',
        now,
      ),
    )
    expect(escalated.ok).toBe(true)
    // 返回的 resolution 必须精确绑定新创建的干净 revision=2，而非已 SUPERSEDED 的旧 revision=1
    expect(escalated.ok && escalated.value.request_revision).toBe(2)
    const afterEscTask = await getManagedTicket(fx.taskId)
    expect(afterEscTask.ok && afterEscTask.value.pending_decision_revision).toBe(2)
    const rev2 = (
      await asOwner((c) =>
        c.query<{ status: string; options: { id: string; text: string }[] }>(
          'SELECT status, options FROM managed_decision_request WHERE id=$1 AND revision=2',
          [internalReq.value.id],
        ),
      )
    ).rows[0]
    expect(rev2?.status).toBe('WAITING_HUMAN')
    expect(isInternalSupervisoryMenuOptions(rev2?.options ?? [])).toBe(false)
    const escCards = await queryOwnerAttentionProjection({ repoId: fx.repoId })
    const escCard = escCards.needs_owner.find((c) =>
      c.affected_tasks.some((m) => m.task_id === fx.taskId),
    )
    expect(escCard?.why_ai_cannot_proceed).toContain('缺少自动恢复授权')
    // 对已 SUPERSEDED 的旧 revision 再次调用 escalateDecisionRequestInTx 必须受控抛 CONFLICT，不能复活或抛 23505
    await expect(
      asRole('keel_control', (c) =>
        escalateDecisionRequestInTx(
          c,
          internalReq.value.id,
          internalReq.value.revision,
          '重复升级',
          now,
        ),
      ),
    ).rejects.toMatchObject({ kind: 'CONFLICT' })

    // 2. 读路径存量保护：若 DB 中已遗留 14 项 WAITING_HUMAN，投影出的停止选项 ID 提交后确定性转 CANCELLED（绝不反转为 READY）
    const legacyFixture = await initFixtureRepo(join(tempRoot, 'legacy-stop'))
    const legacyFx = await createPausedWorkflowTicket(legacyFixture)
    const legacyTask = await getManagedTicket(legacyFx.taskId)
    if (!legacyTask.ok) throw legacyTask.error
    const legacyReq = await asRole('keel_control', (c) =>
      openDecisionRequestForTicket(
        {
          task_id: legacyFx.taskId,
          repo_id: legacyFx.repoId,
          stage: 'execute',
          attempt: 1,
          decision_key: 'supervisor.rescue.legacy-14',
          kind: 'recovery',
          question: '建议执行 reobserve_checks (option-1)',
          options: SUPERVISORY_OPTIONS.map((o) => o.text),
          action_category: 'supervisor_recovery',
          impact: {
            environment: 'local',
            reversibility: 'partially_reversible',
            affected_resources: [`supervisor:task:${legacyFx.taskId}`],
          },
          workflow_digest: legacyTask.value.package_digest,
          initial_status: 'WAITING_HUMAN',
        },
        now,
        c,
      ),
    )
    if (!legacyReq.ok) throw legacyReq.error
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='WAITING_HUMAN', pending_decision_id=$2, pending_decision_revision=$3 WHERE id=$1`,
        [legacyFx.taskId, legacyReq.value.id, legacyReq.value.revision],
      ),
    )

    const attention = await queryOwnerAttentionProjection({ repoId: legacyFx.repoId })
    const card = attention.needs_owner.find((c) =>
      c.affected_tasks.some((m) => m.task_id === legacyFx.taskId),
    )
    expect(card).toBeDefined()
    const stopCardOpt = card?.options.find((opt) => opt.text.includes('取消并停止'))
    expect(stopCardOpt).toBeDefined()
    // DB 中 option-2 是 reverify，投影必须映射到真实停止项（isolate_cancel = option-12）而非 option-2！
    expect(stopCardOpt?.id).not.toBe('option-2')

    const inspected = await inspectWork(`ticket:${legacyFx.taskId}`)
    expect(inspected.ok).toBe(true)
    if (
      inspected.ok &&
      'owner_decisions' in inspected.value &&
      Array.isArray(inspected.value.owner_decisions)
    ) {
      const firstDecision = inspected.value.owner_decisions[0] as
        | { readonly options?: ReadonlyArray<{ readonly id: string; readonly text: string }> }
        | undefined
      const stopInspOpt = firstDecision?.options?.find((opt) => opt.text.includes('取消并停止'))
      expect(stopInspOpt?.id).toBe(stopCardOpt?.id)
    }

    const uiVm = projectTicketViewModel({
      ticket: {
        ...legacyTask.value,
        handoff: null,
        status: 'WAITING_HUMAN',
        pending_decision_id: legacyReq.value.id,
        pending_decision_revision: legacyReq.value.revision,
        repo: legacyFixture.remoteUrl,
        repo_provider: 'github',
      },
      node: null,
      siblings: [],
      stages: [],
      events: [],
      decisions: [{ ...legacyReq.value, updated_at: now }],
      proposals: [],
      resolutions: [],
      actions: [],
      checkTargets: [],
      evidence: [],
      specSupplements: [],
    })
    const uiStopOpt = uiVm.inspector.gate?.options.find((opt) => (opt.label ?? '').includes('停止'))
    expect(uiStopOpt?.id).toBe(stopCardOpt?.id)

    // 额外验证 mustStop=true 场景下点击投影出的“继续”选项绝不反向取消为 CANCELLED
    const mustStopFixture = await initFixtureRepo(join(tempRoot, 'legacy-must-stop-continue'))
    const mustStopFx = await createPausedWorkflowTicket(mustStopFixture)
    const mustStopTask = await getManagedTicket(mustStopFx.taskId)
    if (!mustStopTask.ok) throw mustStopTask.error
    const mustStopReq = await asRole('keel_control', (c) =>
      openDecisionRequestForTicket(
        {
          task_id: mustStopFx.taskId,
          repo_id: mustStopFx.repoId,
          stage: 'execute',
          attempt: 1,
          decision_key: 'supervisor.rescue.legacy-must-stop',
          kind: 'recovery',
          question: 'must_stop 存量 14 项菜单',
          options: SUPERVISORY_OPTIONS.map((o) => o.text),
          action_category: 'supervisor_recovery',
          impact: {
            environment: 'local',
            reversibility: 'partially_reversible',
            affected_resources: [`supervisor:task:${mustStopFx.taskId}`],
          },
          workflow_digest: mustStopTask.value.package_digest,
          initial_status: 'WAITING_HUMAN',
        },
        now,
        c,
      ),
    )
    if (!mustStopReq.ok) throw mustStopReq.error
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET status='WAITING_HUMAN', last_error='MUST_STOP', pending_decision_id=$2, pending_decision_revision=$3
         WHERE id=$1`,
        [mustStopFx.taskId, mustStopReq.value.id, mustStopReq.value.revision],
      ),
    )
    const mustStopCards = await queryOwnerAttentionProjection({ repoId: mustStopFx.repoId })
    const mustStopCard = mustStopCards.needs_owner.find((c) =>
      c.affected_tasks.some((m) => m.task_id === mustStopFx.taskId),
    )
    const continueOpt = mustStopCard?.options.find((opt) => !opt.text.includes('取消并停止'))
    if (continueOpt === undefined) throw new Error('missing continue option')
    const answerContinue = await answerManagedTicketDecision(
      mustStopReq.value.id,
      mustStopReq.value.revision,
      continueOpt.id,
      now,
    )
    expect(answerContinue.ok).toBe(true)
    expect(answerContinue.ok && answerContinue.value.taskStatus).toBe('READY')

    if (stopCardOpt === undefined) throw new Error('missing stop option')
    // 直接提交 UI/卡片 投影出来的停止 optionId -> 必须确定性 CANCELLED，绝不反转为 READY！
    const answerStop = await answerManagedTicketDecision(
      legacyReq.value.id,
      legacyReq.value.revision,
      stopCardOpt.id,
      now,
    )
    expect(answerStop.ok).toBe(true)
    expect(answerStop.ok && answerStop.value.taskStatus).toBe('CANCELLED')
    const afterStopTask = await getManagedTicket(legacyFx.taskId)
    expect(afterStopTask.ok && afterStopTask.value.status).toBe('CANCELLED')
  })

  it('#3-3: ticket.check.reobserve-exhausted 提供 rework 入口，人工选中后真实退回 execute 并失效下游证据', async () => {
    const fixture = await initFixtureRepo(join(tempRoot, 'reobs-rework'))
    const fx = await createPausedWorkflowTicket(fixture, 'pr_ready')
    const now = '2026-12-20T12:00:00.000Z'

    const intentId = randomUUID()
    const permitId = randomUUID()
    const targetId = randomUUID()
    const authEpoch =
      (
        await asOwner((c) =>
          c.query<{ authorization_epoch: string }>(
            'SELECT authorization_epoch::text FROM repo WHERE id=$1',
            [fx.repoId],
          ),
        )
      ).rows[0]?.authorization_epoch ?? '0'

    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PR_CHECKS_FAILED', current_stage='land', last_error='CHECK_TIMEOUT: required checks timed out'
         WHERE id=$1`,
        [fx.taskId],
      )
      await c.query(
        `INSERT INTO managed_action_intent(
          id, task_id, project_id, repo_id, action, remote_url,
          base_branch, head_branch, head_sha, diff_digest,
          environment, reversibility, affected_resources, pr_title, pr_body, idempotency_key
        ) VALUES ($1,$2,$3,$3,'push_and_pr',$4,'main','ai/pr1-reobs',$5,$6,'local','reversible','["src/index.ts"]'::jsonb,'t','b',$7)`,
        [
          intentId,
          fx.taskId,
          fx.repoId,
          fixture.remoteUrl,
          fixture.headSha,
          'b'.repeat(64),
          `intent:${intentId}`,
        ],
      )
      await c.query(
        `INSERT INTO managed_execution_permit(
          id, action_intent_id, project_id, repo_id, action,
          authorization_kind, authorization_id, authorization_version, authorization_rule_id, authorization_digest,
          expected_sha, diff_digest, target_digest, environment, idempotency_key,
          issued_at, expires_at, status, required_checks, authorization_epoch, task_control_generation
        ) VALUES ($1,$2,$3,$3,'push_and_pr','delegation_policy',$4,$5,'r1',$6,$7,$8,$9,'local',$10,$11::timestamptz,$12::timestamptz,'CONSUMED',$13::jsonb,$14::bigint,0)`,
        [
          permitId,
          intentId,
          fx.repoId,
          fx.policy.id,
          fx.policy.version,
          'c'.repeat(64),
          fixture.headSha,
          'b'.repeat(64),
          'd'.repeat(64),
          `permit:${permitId}`,
          now,
          '2026-12-20T18:00:00.000Z',
          JSON.stringify(['ci/check']),
          authEpoch,
        ],
      )
      await c.query(
        `INSERT INTO managed_check_target(
          id, action_intent_id, permit_id, task_id, project_id, repo_id,
          remote_url, base_branch, head_branch, head_sha, diff_digest, authorization_id, authorization_version,
          pr_number, pr_url, required_checks, status, failure_kind, attempts, next_attempt_at, deadline_at,
          reobserve_deadline_at, last_error, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$5,$6,'main','ai/pr1-reobs',$7,$8,$9,$10,88,'https://github.com/o/r/pull/88',$11::jsonb,'FAILED','CHECK_TIMEOUT',2,$12,$13,$14,'CI timed out twice',$15,$12)`,
        [
          targetId,
          intentId,
          permitId,
          fx.taskId,
          fx.repoId,
          fixture.remoteUrl,
          fixture.headSha,
          'b'.repeat(64),
          fx.policy.id,
          fx.policy.version,
          JSON.stringify(['ci/check']),
          now,
          '2026-12-20T11:00:00.000Z',
          '2026-12-20T11:30:00.000Z',
          '2026-12-20T10:00:00.000Z',
        ],
      )
      // 插入一条 VALID verify 证据，验证选择 rework 后被失效
      await c.query(
        `INSERT INTO managed_workflow_evidence(
          id, workflow_id, graph_version, node_id, stage, input_commit, diff_digest,
          stage_digest, branch, target_digest, result_digest, evidence_digest,
          status, created_at
        ) VALUES ($1,$2,1,$3,'verify',$4,$5,$6,'ai/pr1-reobs',$7,$8,$9,'VALID',$10)`,
        [
          randomUUID(),
          fx.workflowId,
          fx.nodeId,
          fixture.headSha,
          'b'.repeat(64),
          'd'.repeat(64),
          'f'.repeat(64),
          '1'.repeat(64),
          '2'.repeat(64),
          now,
        ],
      )
    })

    const recovered = await recoverFailedPrChecks({
      taskId: fx.taskId,
      now: () => now,
    })
    expect(recovered.ok).toBe(true)

    const waitingTask = await getManagedTicket(fx.taskId)
    if (!waitingTask.ok) throw waitingTask.error
    expect(waitingTask.value.status).toBe('WAITING_HUMAN')
    expect(waitingTask.value.pending_decision_id).not.toBeNull()

    const reqRow = (
      await asOwner((c) =>
        c.query<{
          id: string
          revision: number
          action_category: string
          options: { id: string; text: string }[]
        }>(
          'SELECT id, revision, action_category, options FROM managed_decision_request WHERE id=$1 AND revision=$2',
          [waitingTask.value.pending_decision_id, waitingTask.value.pending_decision_revision],
        ),
      )
    ).rows[0]
    if (reqRow === undefined) throw new Error('missing decision request')
    expect(reqRow.action_category).toBe('ticket.check.reobserve-exhausted')
    const reworkOption = reqRow.options.find((opt) => opt.text.includes('rework'))
    expect(reworkOption).toBeDefined()
    if (reworkOption === undefined) throw new Error('missing rework option')
    // 已耗尽重观测窗口时不虚假承诺“重观测 checks”
    expect(reqRow.options.some((opt) => opt.text.includes('重观测'))).toBe(false)

    // 选中 rework 选项 -> 回到 READY/execute，写入 handoff.ci_rework，失效旧 verify 证据
    const answered = await answerManagedTicketDecision(
      reqRow.id,
      reqRow.revision,
      reworkOption.id,
      '2026-12-20T12:05:00.000Z',
    )
    expect(answered.ok).toBe(true)
    expect(answered.ok && answered.value.taskStatus).toBe('READY')

    const afterRework = await getManagedTicket(fx.taskId)
    if (!afterRework.ok) throw afterRework.error
    expect(afterRework.value.status).toBe('READY')
    expect(afterRework.value.current_stage).toBe('execute')
    // 强断言：ciReworkForInput 与 readActiveReworkEnvelope 必须完整解析出 round/limit/target_id/pr_number
    const parsedCiRework = ciReworkForInput(afterRework.value.handoff, fixture.headSha)
    expect(parsedCiRework).not.toBeNull()
    expect(parsedCiRework?.target_id).toBe(targetId)
    expect(parsedCiRework?.pr_number).toBe(88)
    expect(parsedCiRework?.round).toBe(1)
    expect(parsedCiRework?.limit).toBeGreaterThanOrEqual(1)
    const parsedEnvelope = readActiveReworkEnvelope(afterRework.value.handoff, fixture.headSha)
    expect(parsedEnvelope?.kind).toBe('ci_checks')
    expect(parsedEnvelope?.round).toBe(1)

    const validEvidenceCount = (
      await asOwner((c) =>
        c.query<{ count: string }>(
          `SELECT count(*)::text FROM managed_workflow_evidence WHERE node_id=$1 AND stage='verify' AND status='VALID'`,
          [fx.nodeId],
        ),
      )
    ).rows[0]?.count
    expect(Number(validEvidenceCount)).toBe(0)
  })

  it('#3-4: reobserve-exhausted（尚有重观测窗口）选择重观测时按新 control_generation 重绑 permit；策略仍撤销时拒绝且不烧毁窗口', async () => {
    const fixture = await initFixtureRepo(join(tempRoot, 'reobs-rebind'))
    const fx = await createPausedWorkflowTicket(fixture, 'pr_ready')
    const now = '2026-12-20T12:00:00.000Z'
    const intentId = randomUUID()
    const permitId = randomUUID()
    const targetId = randomUUID()
    const authEpoch =
      (
        await asOwner((c) =>
          c.query<{ authorization_epoch: string }>(
            'SELECT authorization_epoch::text FROM repo WHERE id=$1',
            [fx.repoId],
          ),
        )
      ).rows[0]?.authorization_epoch ?? '0'

    // 构造一个因旧 control_generation 失配而无法自动重观测、但 reobserve_deadline_at 仍为 NULL 的目标
    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PR_CHECKS_FAILED', current_stage='land', control_generation=3,
             last_error='CHECK_TIMEOUT: required checks timed out'
         WHERE id=$1`,
        [fx.taskId],
      )
      await c.query(
        `INSERT INTO managed_action_intent(
          id, task_id, project_id, repo_id, action, remote_url,
          base_branch, head_branch, head_sha, diff_digest,
          environment, reversibility, affected_resources, pr_title, pr_body, idempotency_key
        ) VALUES ($1,$2,$3,$3,'push_and_pr',$4,'main','ai/pr1-rebind',$5,$6,'production','reversible',$8::jsonb,'t','b',$7)`,
        [
          intentId,
          fx.taskId,
          fx.repoId,
          fixture.remoteUrl,
          fixture.headSha,
          'b'.repeat(64),
          `intent:${intentId}`,
          JSON.stringify([fixture.remoteUrl, 'branch:ai/pr1-rebind', 'base:main']),
        ],
      )
      await c.query(
        `INSERT INTO managed_execution_permit(
          id, action_intent_id, project_id, repo_id, action,
          authorization_kind, authorization_id, authorization_version, authorization_rule_id, authorization_digest,
          expected_sha, diff_digest, target_digest, environment, idempotency_key,
          issued_at, expires_at, status, required_checks, authorization_epoch, task_control_generation
        ) VALUES ($1,$2,$3,$3,'push_and_pr','delegation_policy',$4,$5,'r1',$6,$7,$8,$9,'production',$10,$11::timestamptz,$12::timestamptz,'CONSUMED',$13::jsonb,$14::bigint,1)`,
        [
          permitId,
          intentId,
          fx.repoId,
          fx.policy.id,
          fx.policy.version,
          'c'.repeat(64),
          fixture.headSha,
          'b'.repeat(64),
          'd'.repeat(64),
          `permit:${permitId}`,
          now,
          '2026-12-20T18:00:00.000Z',
          JSON.stringify(['ci/check']),
          authEpoch,
        ],
      )
      // 插入满足 push_and_pr 策略 required_evidence（diff/verify/review）的阶段历史证据
      const pkgDigest = (
        await c.query<{ package_digest: string }>(
          'SELECT package_digest FROM managed_ticket_task WHERE id=$1',
          [fx.taskId],
        )
      ).rows[0]?.package_digest
      for (const stageName of ['execute', 'verify', 'review'] as const) {
        const stageResult =
          stageName === 'verify'
            ? {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'ok',
                worktree_head: fixture.headSha,
                checks: [
                  {
                    command: 'pnpm test',
                    exit_code: 0,
                    passed: true,
                    output_summary: 'ok',
                    output_excerpt: 'ok',
                    output_digest: '1'.repeat(64),
                  },
                ],
              }
            : stageName === 'review'
              ? {
                  schema_version: '1.0',
                  stage: 'review',
                  status: 'completed',
                  summary: 'ok',
                  worktree_head: fixture.headSha,
                  review: {
                    reviewed_commit: fixture.headSha,
                    diff_digest: 'b'.repeat(64),
                    findings: [],
                  },
                }
              : {
                  schema_version: '1.0',
                  stage: 'execute',
                  status: 'completed',
                  summary: 'ok',
                  worktree_head: fixture.headSha,
                }
        const stageEvidence = {
          git: {
            baseline_commit: fixture.headSha,
            input_commit: fixture.headSha,
            output_commit: fixture.headSha,
            diff_digest: 'b'.repeat(64),
            clean: true,
          },
        }
        await c.query(
          `INSERT INTO managed_ticket_stage(
             id, task_id, stage, attempt, package_digest, baseline_commit, input_commit,
             output_commit, input_digest, output_digest, evidence_digest, status, result, evidence, started_at, ended_at
           ) VALUES ($1,$2,$3,1,$4,$5,$5,$5,$6,$7,$8,'SUCCEEDED',$9::jsonb,$10::jsonb,$11::timestamptz,$11::timestamptz)`,
          [
            randomUUID(),
            fx.taskId,
            stageName,
            pkgDigest,
            fixture.headSha,
            'e'.repeat(64),
            sha256CanonicalJson(stageResult),
            sha256CanonicalJson(stageEvidence),
            JSON.stringify(stageResult),
            JSON.stringify(stageEvidence),
            now,
          ],
        )
      }
      await c.query(
        `INSERT INTO managed_check_target(
          id, action_intent_id, permit_id, task_id, project_id, repo_id,
          remote_url, base_branch, head_branch, head_sha, diff_digest, authorization_id, authorization_version,
          pr_number, pr_url, required_checks, status, failure_kind, attempts, next_attempt_at, deadline_at,
          reobserve_deadline_at, last_error, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$5,$6,'main','ai/pr1-rebind',$7,$8,$9,$10,89,'https://github.com/o/r/pull/89',$11::jsonb,'FAILED','CHECK_TIMEOUT',1,$12,$13,NULL,'CI timed out',$14,$12)`,
        [
          targetId,
          intentId,
          permitId,
          fx.taskId,
          fx.repoId,
          fixture.remoteUrl,
          fixture.headSha,
          'b'.repeat(64),
          fx.policy.id,
          fx.policy.version,
          JSON.stringify(['ci/check']),
          now,
          '2026-12-20T11:00:00.000Z',
          '2026-12-20T10:00:00.000Z',
        ],
      )
    })

    // 1. 构造 reobserve-exhausted 决策（含「重新观测」选项）
    const rebindPkgDigest = (
      await asOwner((c2) =>
        c2.query<{ package_digest: string }>(
          'SELECT package_digest FROM managed_ticket_task WHERE id=$1',
          [fx.taskId],
        ),
      )
    ).rows[0]?.package_digest
    if (rebindPkgDigest === undefined) throw new Error('missing package_digest')
    const req = await asRole('keel_control', (c) =>
      openDecisionRequestForTicket(
        {
          task_id: fx.taskId,
          repo_id: fx.repoId,
          stage: 'land',
          attempt: 1,
          decision_key: 'ticket.check.reobserve-exhausted.rebind-test',
          kind: 'recovery',
          question: '授权代次失配导致无法自动重观测',
          options: [
            '回到 execute 返工修复并生成新提交重跑 CI（rework）',
            '确认授权已恢复后重新观测当前 PR checks',
            '停止并保留检查失败现场',
          ],
          option_specs: [
            {
              text: '回到 execute 返工修复并生成新提交重跑 CI（rework）',
              control_effect: 'business_choice',
            },
            { text: '确认授权已恢复后重新观测当前 PR checks', control_effect: 'approve_once' },
            { text: '停止并保留检查失败现场', control_effect: 'stop_and_wait' },
          ],
          action_category: 'ticket.check.reobserve-exhausted',
          impact: {
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: [`check-target:${targetId}`],
          },
          workflow_digest: rebindPkgDigest,
          initial_status: 'WAITING_HUMAN',
        },
        now,
        c,
      ),
    )
    if (!req.ok) throw req.error
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='WAITING_HUMAN', pending_decision_id=$2, pending_decision_revision=$3 WHERE id=$1`,
        [fx.taskId, req.value.id, req.value.revision],
      ),
    )

    // 2. 当仓库策略仍被撤销时，选择“重新观测”必须被 PERMISSION_DENIED 拒绝，且不消耗 reobserve_deadline_at
    const revoked = await revokeDelegationPolicy(
      fx.policy.id,
      'owner-pr1',
      'test revoke before reobserve',
      now,
    )
    expect(revoked.ok).toBe(true)
    const deniedReobs = await answerManagedTicketDecision(
      req.value.id,
      req.value.revision,
      'option-2',
      '2026-12-20T12:01:00.000Z',
    )
    expect(deniedReobs.ok).toBe(false)
    if (!deniedReobs.ok) expect(deniedReobs.error.kind).toBe('PERMISSION_DENIED')
    const targetAfterDeny = (
      await asOwner((c) =>
        c.query<{ status: string; reobserve_deadline_at: string | null }>(
          'SELECT status, reobserve_deadline_at::text FROM managed_check_target WHERE id=$1',
          [targetId],
        ),
      )
    ).rows[0]
    expect(targetAfterDeny?.status).toBe('FAILED')
    expect(targetAfterDeny?.reobserve_deadline_at).toBeNull()

    // 3. 发布新的有效高自治策略后，选择“重新观测” -> 自动重绑新 control_generation 的 permit 并成功进入 CHECKING
    const republished = await publishHighAutonomyPolicy({
      projectId: fx.repoId,
      owner: 'owner-pr1',
      now: '2026-12-20T12:01:30.000Z',
    })
    expect(republished.ok).toBe(true)
    const approvedReobs = await answerManagedTicketDecision(
      req.value.id,
      req.value.revision,
      'option-2',
      '2026-12-20T12:02:00.000Z',
    )
    expect(approvedReobs.ok).toBe(true)
    expect(approvedReobs.ok && approvedReobs.value.taskStatus).toBe('CHECKING')
    const afterReobsTask = await getManagedTicket(fx.taskId)
    if (!afterReobsTask.ok) throw afterReobsTask.error
    expect(afterReobsTask.value.status).toBe('CHECKING')
    const authOkForNextGen = await asRole('keel_control', async (c) => {
      const lockedCt = await lockCheckTargetForRecovery(c, targetId)
      if (lockedCt === null) return false
      expect(lockedCt.status).toBe('CHECKING')
      expect(lockedCt.reobserve_deadline_at).not.toBeNull()
      expect(lockedCt.permit_id).not.toBe(permitId)
      return checkAuthorizationAvailable(
        c,
        lockedCt,
        afterReobsTask.value.control_generation,
        '2026-12-20T12:02:00.000Z',
      )
    })
    expect(authOkForNextGen).toBe(true)
  })
})
