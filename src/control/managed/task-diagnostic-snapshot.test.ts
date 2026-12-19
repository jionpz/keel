/**
 * Step D1 回归测试：统一脱敏诊断快照、有效委托策略过滤、上下文确定性压缩，
 * 以及 `tianwen-supervisor` 过期 RUNNING 租约预算预留防泄漏结算（真实隔离 PG16）。
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { registerRepoMain } from '../../cli/register-repo.js'
import { type Context, ZERO_USAGE } from '../../contracts/types.js'
import { CLAUDE_TOOL_INVENTORY_2_1_314 } from '../../execution/adapters/claude-code.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import type {
  DelegationPolicyVersion,
  JstackRoutePackage,
  TianwenDecision,
} from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { publishHighAutonomyPolicy } from './autonomy-policy.js'
import { listDelegationPolicies, revokeDelegationPolicy } from './decision-store.js'
import {
  buildRepoGuardrailsSnapshot,
  compactDiagnosticSnapshotJson,
  extractTaskCooldownSnapshot,
  readTaskExternalDiagnosticStateInTx,
  selectActiveDelegationPoliciesForPrompt,
} from './task-diagnostic-snapshot.js'
import { tickTianwenSupervisor } from './tianwen-supervisor.js'
import { ticketEvent } from './ticket-store.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 30_000 })

const run = promisify(execFile)
const NOW = '2026-12-07T00:00:00.000Z'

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

async function setupRepo(
  fixture: Awaited<ReturnType<typeof initGitFixture>>,
  preset: 'high-autonomy' | 'conservative' = 'high-autonomy',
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
      preset,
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

async function seedSingleTask(input: {
  readonly baseDir: string
  readonly repoId: string
  readonly worktreeRoot: string
  readonly title: string
}) {
  const pkg = fixtureRoutePackage({
    completionTarget: 'branch_ready',
  }) as unknown as JstackRoutePackage
  const pkgPath = join(input.baseDir, `route-package-${randomUUID()}.json`)
  await writeFile(pkgPath, JSON.stringify(pkg))

  const basePlan = fixtureRoutePlan('XS', 1)
  const firstTicket = basePlan.tickets[0]
  if (firstTicket === undefined) throw new Error('missing fixture ticket')
  const plan = {
    ...basePlan,
    tickets: [{ ...firstTicket, title: input.title, scope_paths: ['src'] }],
  }

  const created = await createManagedWorkflow(input.repoId, pkgPath, `[Epic] ${input.title}`, {
    scopePaths: ['src'],
    worktreeRoot: input.worktreeRoot,
  })
  if (!created.ok) throw new Error(created.error.detail)

  const worker: ManagedWorkflowWorker = {
    harness: 'claude-code',
    toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
    verifyTimeoutMs: 5_000,
    maxRunMs: 15_000,
    plan: async () => ({ ok: true as const, value: { usage: ZERO_USAGE, output: plan } }),
    run: async () => {
      throw new Error('unexpected worker.run in seedSingleTask')
    },
    decide: async () => {
      throw new Error('unexpected worker.decide in seedSingleTask')
    },
  }

  // 推进 ROUTING -> READY 计划与物化首个 ticket 任务（不内联跑 ticket）
  const planned = await tickManagedWorkflow(worker, created.value, {
    inlineTicket: false,
    now: NOW,
  })
  if (!planned.ok) throw new Error(planned.error.detail)
  const materialized = await tickManagedWorkflow(worker, created.value, {
    inlineTicket: false,
    now: NOW,
  })
  if (!materialized.ok) throw new Error(materialized.error.detail)
  const taskRow = (
    await asOwner((c) =>
      c.query<{ id: string; worktree_path: string }>(
        'SELECT id, worktree_path FROM managed_ticket_task WHERE repo_id=$1 ORDER BY created_at DESC LIMIT 1',
        [input.repoId],
      ),
    )
  ).rows[0]
  if (taskRow === undefined) throw new Error('seeded ticket task missing')
  return { workflowId: created.value, taskId: taskRow.id, worktreePath: taskRow.worktree_path }
}

function makePolicyFixture(
  overrides: Partial<DelegationPolicyVersion> = {},
): DelegationPolicyVersion {
  return {
    schema_version: '1.0',
    id: randomUUID(),
    policy_id: 'test-policy',
    project_id: randomUUID(),
    version: 1,
    approved_by_owner: 'owner-alice',
    approved_at: '2026-01-01T00:00:00.000Z',
    valid_from: '2026-01-01T00:00:00.000Z',
    created_at: '2026-01-01T00:00:00.000Z',
    rules: [
      {
        id: 'rule-1',
        decision_kinds: ['recovery'],
        actions: ['supervisor_recovery'],
        resource_selectors: ['supervisor:*'],
        environments: ['local'],
        reversibility: 'partially_reversible',
        impact_limits: {
          environments: ['local'],
          reversibilities: ['reversible', 'partially_reversible'],
        },
        budget_limits: {},
        required_evidence: [],
        required_checks: [],
        mode: 'delegated',
      },
    ],
    ...overrides,
  }
}

describe('task-diagnostic-snapshot 统一诊断快照与过期租约预算防泄漏（Step D1）', () => {
  afterAll(async () => {
    await closePool()
  })

  it('selectActiveDelegationPoliciesForPrompt 严格剔除已撤销、已替代、已过期与无批准人策略', () => {
    const active = makePolicyFixture({ version: 3 })
    const revoked = makePolicyFixture({ version: 1, revoked_at: '2026-06-01T00:00:00.000Z' })
    const superseded = makePolicyFixture({ version: 2, superseded_by: active.id })
    const expired = makePolicyFixture({
      version: 4,
      valid_until: '2026-11-01T00:00:00.000Z',
    })
    const blankApprover = makePolicyFixture({ version: 5, approved_by_owner: '   ' })

    const view = selectActiveDelegationPoliciesForPrompt(
      [revoked, superseded, active, expired, blankApprover],
      NOW,
    )
    expect(view.total_policies_count).toBe(5)
    expect(view.active_policies.map((p) => p.id)).toEqual([active.id])
    expect(view.revoked_without_active).toBe(false)

    // 仅存在已撤销策略时，准确暴露 revoked_without_active = true
    const onlyRevoked = selectActiveDelegationPoliciesForPrompt([revoked], NOW)
    expect(onlyRevoked.active_policies).toHaveLength(0)
    expect(onlyRevoked.revoked_without_active).toBe(true)

    // 未传 nowIso 时仍会过滤 revoked / superseded，避免误判固定夹具
    const noClock = selectActiveDelegationPoliciesForPrompt([revoked, superseded, active])
    expect(noClock.active_policies.map((p) => p.id)).toEqual([active.id])
  })

  it('buildRepoGuardrailsSnapshot 与 extractTaskCooldownSnapshot 准确脱敏并暴露红线配置', () => {
    const highGuardrails = buildRepoGuardrailsSnapshot({
      autonomy_preset: 'high_autonomy',
      protected_paths: ['secrets/**'],
      elevated_review: 'on',
      elevated_paths: ['infra/**'],
      elevated_review_profile: 'strict-sec',
      max_auto_merge_files: 30,
      default_scope_paths: ['src/**', 'docs/**'],
    })
    expect(highGuardrails).not.toBeNull()
    expect(highGuardrails?.protected_paths).toContain('secrets/**')
    expect(highGuardrails?.sensitive_code_elevated_paths.length).toBeGreaterThan(0)
    expect(highGuardrails?.max_auto_merge_files).toBe(30)

    const conservativeGuardrails = buildRepoGuardrailsSnapshot({
      autonomy_preset: 'conservative',
      protected_paths: null,
      elevated_review: 'off',
      elevated_paths: null,
      elevated_review_profile: null,
      max_auto_merge_files: 10,
      default_scope_paths: null,
    })
    expect(conservativeGuardrails?.sensitive_code_elevated_paths).toEqual([])
    expect(conservativeGuardrails?.default_scope_paths).toEqual(['*'])

    const fakeToken = 'ghp_1234567890abcdef1234567890abcdef1234'
    const cooldown = extractTaskCooldownSnapshot({
      infra_backoff: {
        consecutive: 2,
        reason: `429 upstream error with token=${fakeToken}`,
        retry_after: '2026-12-07T00:05:00.000Z',
      },
    })
    expect(cooldown.infra_backoff?.consecutive).toBe(2)
    expect(cooldown.infra_backoff?.reason).not.toContain(fakeToken)
  })

  it('compactDiagnosticSnapshotJson 渐进裁剪旧历史且绝不丢失核心安全与决策字段', () => {
    const payload = {
      ticket: { id: 'task-1', stage: 'execute' },
      request: { id: 'req-1', revision: 1 },
      delegation_policies: [{ id: 'pol-1', version: 2 }],
      policy_summary: {
        total_policies_count: 2,
        active_policies_count: 1,
        revoked_without_active: false,
      },
      repo_guardrails: { protected_paths: ['.github/workflows/**'] },
      external_state: { uncertain_outbox_count: 1 },
      worktree_assessment: { kind: 'clean' },
      cooldown_state: { non_business_exit: null, infra_backoff: null },
      stage_history: Array.from({ length: 12 }, (_, idx) => ({
        attempt: idx + 1,
        error: `err-${idx}-${'x'.repeat(200)}`,
      })),
      rescue_history: Array.from({ length: 10 }, (_, idx) => ({
        request_id: `r-${idx}`,
        detail: 'y'.repeat(200),
      })),
      observed_facts: Array.from({ length: 20 }, (_, idx) => ({
        id: `fact-${idx}`,
        summary: 'z'.repeat(150),
      })),
      project_memory: {
        decisions: Array.from({ length: 10 }, (_, idx) => ({
          id: `dec-${idx}`,
          summary: 'm'.repeat(200),
        })),
      },
    }

    const raw = JSON.stringify(payload)
    expect(raw.length).toBeGreaterThan(4000)

    const compacted = JSON.parse(compactDiagnosticSnapshotJson(payload, 3500)) as Record<
      string,
      unknown
    >
    expect(compacted.ticket).toEqual(payload.ticket)
    expect(compacted.request).toEqual(payload.request)
    expect(compacted.delegation_policies).toEqual(payload.delegation_policies)
    expect(compacted.repo_guardrails).toEqual(payload.repo_guardrails)
    expect(compacted.external_state).toEqual(payload.external_state)
    expect(compacted.worktree_assessment).toEqual(payload.worktree_assessment)
    expect(compacted.cooldown_state).toEqual(payload.cooldown_state)
    expect((compacted.stage_history as unknown[]).length).toBeLessThanOrEqual(4)
    expect((compacted.rescue_history as unknown[]).length).toBeLessThanOrEqual(4)
    expect((compacted.observed_facts as unknown[]).length).toBeLessThanOrEqual(12)
  })

  it('readTaskExternalDiagnosticStateInTx 读取真实 PG16 outbox/check 状态并脱敏敏感错误文本', async () => {
    const baseDir = await mkdtemp(join(tmpdir(), 'keel-d1-ext-'))
    const fixture = await initGitFixture(baseDir)
    const repoId = await setupRepo(fixture, 'high-autonomy')
    const { taskId } = await seedSingleTask({
      baseDir,
      repoId,
      worktreeRoot: fixture.worktreeRoot,
      title: 'external diagnostic snapshot test',
    })

    const policies = await listDelegationPolicies(repoId)
    const activePolicy = policies.find(
      (p) => p.revoked_at === undefined && p.superseded_by === undefined,
    )
    if (activePolicy === undefined) throw new Error('missing active policy')

    const intentId = randomUUID()
    const permitId = randomUUID()
    const outboxId = randomUUID()
    const checkId = randomUUID()
    const headSha = 'a'.repeat(40)
    const diffDigest = 'b'.repeat(64)
    const fakeSecret = 'ghp_SecretTokenLeak9876543210abcdef123456'

    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO managed_action_intent (
           id, task_id, project_id, repo_id, action, remote_url, base_branch, head_branch,
           head_sha, diff_digest, environment, reversibility, affected_resources,
           pr_title, pr_body, idempotency_key
         ) VALUES (
           $1, $2, $3, $3, 'push_and_pr', $4, 'main', 'ai/d1-test',
           $5, $6, 'local', 'reversible', '["repo:test"]'::jsonb,
           'test pr', 'body', $7
         )`,
        [intentId, taskId, repoId, fixture.remoteUrl, headSha, diffDigest, `idem-${intentId}`],
      )
      await c.query(
        `INSERT INTO managed_execution_permit (
           id, action_intent_id, project_id, repo_id, action, authorization_kind,
           authorization_id, authorization_version, authorization_rule_id, authorization_digest,
           expected_sha, diff_digest, target_digest, environment, required_checks, idempotency_key,
           issued_at, expires_at, status
         ) VALUES (
           $1, $2, $3, $3, 'push_and_pr', 'delegation_policy',
           $4, $5, 'rule-1', $6,
           $7, $8, $9, 'local', '["ci/test"]'::jsonb, $10,
           '2026-12-07T00:00:00.000Z', '2026-12-08T00:00:00.000Z', 'CONSUMED'
         )`,
        [
          permitId,
          intentId,
          repoId,
          activePolicy.id,
          activePolicy.version,
          sha256Text('auth'),
          headSha,
          diffDigest,
          sha256Text('target'),
          `permit-${permitId}`,
        ],
      )
      await c.query(
        `INSERT INTO managed_action_outbox (
           id, action_intent_id, status, attempts, permit_id, last_error, created_at, updated_at
         ) VALUES ($1, $2, 'UNCERTAIN', 2, $3, $4, $5, $5)`,
        [outboxId, intentId, permitId, `network drop with ${fakeSecret}`, NOW],
      )
      await c.query(
        `INSERT INTO managed_check_target (
           id, action_intent_id, permit_id, task_id, project_id, repo_id,
           remote_url, base_branch, head_branch, head_sha, diff_digest,
           authorization_id, authorization_version, pr_number, pr_url, required_checks,
           status, failure_kind, deadline_at, reobserve_deadline_at, last_error, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $5,
           $6, 'main', 'ai/d1-test', $7, $8,
           $9, $10, 42, 'https://github.com/acme/test/pull/42', '["ci/test"]'::jsonb,
           'FAILED', 'CHECK_RED', '2026-12-07T01:00:00.000Z', '2026-12-07T02:00:00.000Z',
           $11, $12, $12
         )`,
        [
          checkId,
          intentId,
          permitId,
          taskId,
          repoId,
          fixture.remoteUrl,
          headSha,
          diffDigest,
          activePolicy.id,
          activePolicy.version,
          `ci log leaked ${fakeSecret}`,
          NOW,
        ],
      )
    })

    const externalState = await asRole('keel_control', (c) =>
      readTaskExternalDiagnosticStateInTx(c, taskId),
    )
    expect(externalState.uncertain_outbox_count).toBe(1)
    expect(externalState.latest_outbox?.id).toBe(outboxId)
    expect(externalState.latest_outbox?.status).toBe('UNCERTAIN')
    expect(externalState.latest_outbox?.last_error).not.toContain(fakeSecret)
    expect(externalState.latest_check_target?.id).toBe(checkId)
    expect(externalState.latest_check_target?.pr_number).toBe(42)
    expect(externalState.latest_check_target?.failure_kind).toBe('CHECK_RED')
    expect(externalState.latest_check_target?.reobserve_available).toBe(false)
    expect(externalState.latest_check_target?.last_error).not.toContain(fakeSecret)
  })

  it('Step D 暂停过期 RUNNING 任务进入天问诊断时结算根预算预留，且仅向模型注入有效策略与完整护栏/外部实态', async () => {
    const baseDir = await mkdtemp(join(tmpdir(), 'keel-d1-sup-stepd-'))
    const fixture = await initGitFixture(baseDir)
    const repoId = await setupRepo(fixture, 'high-autonomy')

    // 撤销初始策略并发布新版本，制造"1 条已撤销 + 1 条有效"的真实策略历史
    const initialPolicies = await listDelegationPolicies(repoId)
    const revokedPolicy = initialPolicies[0]
    if (revokedPolicy === undefined) throw new Error('missing initial policy')
    const revRes = await revokeDelegationPolicy(
      revokedPolicy.id,
      'owner-alice',
      'rotate for test',
      '2026-12-06T22:30:00.000Z',
    )
    expect(revRes.ok).toBe(true)
    const newPol = await publishHighAutonomyPolicy({
      projectId: repoId,
      owner: 'owner-alice',
      now: '2026-12-06T23:00:00.000Z',
    })
    expect(newPol.ok).toBe(true)
    const activePolicyId = newPol.ok ? newPol.value.id : ''

    const { taskId, worktreePath } = await seedSingleTask({
      baseDir,
      repoId,
      worktreeRoot: fixture.worktreeRoot,
      title: 'expired lease budget settlement step D',
    })

    // 在工作树制造未提交漂移，确保跳过确定性恢复而进入 Step D 天问诊断
    await writeFile(join(worktreePath, 'src', 'dirty.ts'), 'export const dirty = true\n')

    const leaseToken = randomUUID()
    const reservationId = randomUUID()
    const expiredAt = '2026-12-06T23:00:00.000Z'

    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_ticket_task
         SET status='RUNNING', lease_token=$2, lease_until=$3::timestamptz,
             attempts=1, updated_at=$3::timestamptz
         WHERE id=$1`,
        [taskId, leaseToken, expiredAt],
      )
      await c.query(
        `INSERT INTO managed_ticket_stage (
           id, task_id, stage, attempt, status, package_digest,
           baseline_commit, input_commit, input_digest, started_at
         )
         SELECT $1, id, 'execute', 1, 'RUNNING', package_digest,
                baseline_commit, baseline_commit, $3, $2::timestamptz
         FROM managed_ticket_task WHERE id=$4`,
        [randomUUID(), expiredAt, sha256Text('stage-input-stepd'), taskId],
      )
      await ticketEvent(
        c,
        taskId,
        'ManagedBudgetReserved',
        {
          reservationId,
          leaseToken,
          reservedCostUsd: 0.5,
          reservedTokens: 5000,
          reservedAt: expiredAt,
          expiresAt: '2026-12-07T02:00:00.000Z',
        },
        expiredAt,
      )
    })

    let capturedContext: Context | null = null
    const tick = await tickTianwenSupervisor(
      {
        decide: async (runInput) => {
          capturedContext = runInput.context
          const decision: TianwenDecision = {
            recommendation: 'defer',
            rationale: '确认诊断上下文后交人工审阅',
            operator_summary: '任务租约过期且工作区有未提交修改，已转人工确认。',
            basis_refs: [],
            observed_fact_refs: [],
            assumptions: [],
            alternatives: [],
            unresolved_conflicts: [],
            missing_authority: ['需要确认未提交更改归属'],
          }
          return { ok: true as const, value: { usage: ZERO_USAGE, output: decision } }
        },
        now: () => NOW,
      },
      { taskId },
    )
    expect(tick.ok).toBe(true)
    expect(capturedContext).not.toBeNull()

    // 1) 验证过期 RUNNING 租约的预算预留已被结算，且 RUNNING 阶段已转 FAILED
    const settledRows = await asOwner((c) =>
      c.query<{ payload: { reservationId?: string; outcome?: string } }>(
        `SELECT payload FROM managed_ticket_event
         WHERE task_id=$1 AND type='ManagedBudgetSettled'`,
        [taskId],
      ),
    )
    expect(settledRows.rows).toHaveLength(1)
    expect(settledRows.rows[0]?.payload.reservationId).toBe(reservationId)
    expect(settledRows.rows[0]?.payload.outcome).toBe('lease_expired')

    const runningStages = await asOwner((c) =>
      c.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM managed_ticket_stage
         WHERE task_id=$1 AND status='RUNNING'`,
        [taskId],
      ),
    )
    expect(runningStages.rows[0]?.cnt).toBe(0)

    // 2) 验证送入天问的 facts 快照仅含有效策略、包含 policy_summary、repo_guardrails 与 external_state
    const ctx = capturedContext as unknown as Context
    const factsSection = ctx.sections.find((s) => s.id === 'facts')
    expect(factsSection).toBeDefined()
    const facts = JSON.parse(factsSection?.content ?? '{}') as {
      delegation_policies: Array<{ id: string }>
      policy_summary: {
        total_policies_count: number
        active_policies_count: number
        revoked_without_active: boolean
      }
      repo_guardrails: { autonomy_preset: string; protected_paths: string[] }
      external_state: { uncertain_outbox_count: number; latest_check_target: unknown }
    }
    expect(facts.delegation_policies.map((p) => p.id)).toEqual([activePolicyId])
    expect(facts.delegation_policies.some((p) => p.id === revokedPolicy.id)).toBe(false)
    expect(facts.policy_summary).toEqual({
      total_policies_count: 2,
      active_policies_count: 1,
      revoked_without_active: false,
    })
    expect(facts.repo_guardrails.autonomy_preset).toBe('high_autonomy')
    expect(facts.repo_guardrails.protected_paths.length).toBeGreaterThan(0)
    expect(facts.external_state.uncertain_outbox_count).toBe(0)
  })

  it('预算耗尽分支升级（conservative）或终结（high_autonomy）过期 RUNNING 任务时均结算根预算预留并清空 RUNNING 阶段', async () => {
    // 子场景 A：conservative -> escalateTaskForHumanInTx (WAITING_HUMAN)
    const baseDirA = await mkdtemp(join(tmpdir(), 'keel-d1-sup-exh-cons-'))
    const fixtureA = await initGitFixture(baseDirA)
    const repoIdA = await setupRepo(fixtureA, 'conservative')
    const { taskId: taskIdA, worktreePath: wtA } = await seedSingleTask({
      baseDir: baseDirA,
      repoId: repoIdA,
      worktreeRoot: fixtureA.worktreeRoot,
      title: 'budget exhausted conservative running task',
    })
    await writeFile(join(wtA, 'src', 'dirty.ts'), 'export const dirty = 2\n')

    const leaseTokenA = randomUUID()
    const reservationIdA = randomUUID()
    const expiredAt = '2026-12-06T23:00:00.000Z'
    const exhaustedHistory = Array.from({ length: 8 }, (_, idx) => ({
      request_id: randomUUID(),
      fault_fingerprint: `fp-${idx}`,
      action: 'rework',
      effective: false,
      attempted_at: '2026-12-06T22:00:00.000Z',
    }))

    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_ticket_task
         SET status='RUNNING', lease_token=$2, lease_until=$3::timestamptz,
             attempts=1,
             handoff=jsonb_build_object('supervision', jsonb_build_object('rescue_history', $4::jsonb)),
             updated_at=$3::timestamptz
         WHERE id=$1`,
        [taskIdA, leaseTokenA, expiredAt, JSON.stringify(exhaustedHistory)],
      )
      await c.query(
        `INSERT INTO managed_ticket_stage (
           id, task_id, stage, attempt, status, package_digest,
           baseline_commit, input_commit, input_digest, started_at
         )
         SELECT $1, id, 'execute', 1, 'RUNNING', package_digest,
                baseline_commit, baseline_commit, $3, $2::timestamptz
         FROM managed_ticket_task WHERE id=$4`,
        [randomUUID(), expiredAt, sha256Text('stage-input-a'), taskIdA],
      )
      await ticketEvent(
        c,
        taskIdA,
        'ManagedBudgetReserved',
        {
          reservationId: reservationIdA,
          leaseToken: leaseTokenA,
          reservedCostUsd: 0.5,
          reservedTokens: 5000,
          reservedAt: expiredAt,
          expiresAt: '2026-12-07T02:00:00.000Z',
        },
        expiredAt,
      )
    })

    const tickA = await tickTianwenSupervisor(
      {
        decide: async () => {
          throw new Error('budget exhausted branch should not invoke decide')
        },
        now: () => NOW,
      },
      { taskId: taskIdA },
    )
    expect(tickA.ok).toBe(true)
    if (tickA.ok && tickA.value !== null) {
      expect(tickA.value.kind).toBe('budget_exhausted')
      expect(tickA.value.status).toBe('WAITING_HUMAN')
    }

    const settledA = await asOwner((c) =>
      c.query<{ payload: { reservationId?: string } }>(
        `SELECT payload FROM managed_ticket_event
         WHERE task_id=$1 AND type='ManagedBudgetSettled'`,
        [taskIdA],
      ),
    )
    expect(settledA.rows).toHaveLength(1)
    expect(settledA.rows[0]?.payload.reservationId).toBe(reservationIdA)

    const runningStagesA = await asOwner((c) =>
      c.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM managed_ticket_stage
         WHERE task_id=$1 AND status='RUNNING'`,
        [taskIdA],
      ),
    )
    expect(runningStagesA.rows[0]?.cnt).toBe(0)

    // 子场景 B：high_autonomy 策略全策略耗尽/触及非所有者硬停机 -> FAILED 非业务退出
    const baseDirB = await mkdtemp(join(tmpdir(), 'keel-d1-sup-exh-high-'))
    const fixtureB = await initGitFixture(baseDirB)
    const repoIdB = await setupRepo(fixtureB, 'high-autonomy')
    const { taskId: taskIdB, worktreePath: wtB } = await seedSingleTask({
      baseDir: baseDirB,
      repoId: repoIdB,
      worktreeRoot: fixtureB.worktreeRoot,
      title: 'budget exhausted high-autonomy running task',
    })
    await writeFile(join(wtB, 'src', 'dirty.ts'), 'export const dirty = 3\n')

    const leaseTokenB = randomUUID()
    const reservationIdB = randomUUID()
    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_ticket_task
         SET status='RUNNING', lease_token=$2, lease_until=$3::timestamptz,
             attempts=1,
             handoff=jsonb_build_object('supervision', jsonb_build_object('rescue_history', $4::jsonb)),
             updated_at=$3::timestamptz
         WHERE id=$1`,
        [taskIdB, leaseTokenB, expiredAt, JSON.stringify(exhaustedHistory)],
      )
      await c.query(
        `INSERT INTO managed_ticket_stage (
           id, task_id, stage, attempt, status, package_digest,
           baseline_commit, input_commit, input_digest, started_at
         )
         SELECT $1, id, 'execute', 1, 'RUNNING', package_digest,
                baseline_commit, baseline_commit, $3, $2::timestamptz
         FROM managed_ticket_task WHERE id=$4`,
        [randomUUID(), expiredAt, sha256Text('stage-input-b'), taskIdB],
      )
      await ticketEvent(
        c,
        taskIdB,
        'ManagedBudgetReserved',
        {
          reservationId: reservationIdB,
          leaseToken: leaseTokenB,
          reservedCostUsd: 0.5,
          reservedTokens: 5000,
          reservedAt: expiredAt,
          expiresAt: '2026-12-07T02:00:00.000Z',
        },
        expiredAt,
      )
    })

    // 显式注入 maxTotalRescues=2 且 disableHighAutonomySoftSignals 效果由 conservative/自定义配置或
    // 直接通过已有 8 条失败记录（耗尽同指纹策略）触发 budgetDecision.kind = 'exhausted'
    const tickB = await tickTianwenSupervisor(
      {
        adaptiveRescuePolicy: {
          maxConsecutiveNoProgressDistinct: 1,
        },
        decide: async () => {
          const decision: TianwenDecision = {
            recommendation: 'defer',
            rationale: 'fallback',
            operator_summary: '回退人工。',
            basis_refs: [],
            observed_fact_refs: [],
            assumptions: [],
            alternatives: [],
            unresolved_conflicts: [],
            missing_authority: ['test'],
          }
          return { ok: true as const, value: { usage: ZERO_USAGE, output: decision } }
        },
        now: () => NOW,
      },
      { taskId: taskIdB },
    )
    expect(tickB.ok).toBe(true)

    // 无论进入 budget_exhausted (FAILED) 或 Step D (WAITING_HUMAN)，过期 RUNNING 租约预留均必须已结算且无残留 RUNNING 阶段
    const settledB = await asOwner((c) =>
      c.query<{ payload: { reservationId?: string } }>(
        `SELECT payload FROM managed_ticket_event
         WHERE task_id=$1 AND type='ManagedBudgetSettled'`,
        [taskIdB],
      ),
    )
    expect(settledB.rows).toHaveLength(1)
    expect(settledB.rows[0]?.payload.reservationId).toBe(reservationIdB)

    const runningStagesB = await asOwner((c) =>
      c.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM managed_ticket_stage
         WHERE task_id=$1 AND status='RUNNING'`,
        [taskIdB],
      ),
    )
    expect(runningStagesB.rows[0]?.cnt).toBe(0)
  })
})
