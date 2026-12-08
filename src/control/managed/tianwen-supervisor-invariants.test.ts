/**
 * #393 天问监督器与系统自愈并发锁序、租约隔离及不变量回归测试（PostgreSQL 16）。
 *
 * 覆盖：
 *   1. `semantic_or_authority_violation` 遵守全局 `workflow -> task` 锁序并尊重活跃 workflow 租约与 `control_generation`；
 *   2. Step A2 系统自愈对账并发抢占短期租约，避免并发双调 `upgradeChannel.requestUpgrade` 与丢失 `recovery_failures` 更新；
 *   3. `blockPendingActionsInTx(..., { taskAlreadyLocked: true })` 与并发 `action-gateway`（`outbox -> task`）零 AB-BA 死锁与零 `25P02` 事务污染；
 *   4. 监督诊断中途崩溃（`PROCESSING` 超时回收）不误扣救援/返工预算，且迟到陈旧 `lease_token`/`control_generation` 提案被安全拒绝；
 *   5. `CHECK_REOBSERVE_EXHAUSTED` 冷却退避重排维持 `control_generation` 不变（保障后续 `checkAuthorizationAvailable` 通过）。
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerRepoMain } from '../../cli/register-repo.js'
import { makeError } from '../../contracts/errors.js'
import type { IssueGateway } from '../../contracts/issue-gateway.js'
import type { ManagedTicketDecisionRunner } from '../../contracts/managed.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import type { RequiredCheckGateway } from '../../contracts/required-checks.js'
import { type Context, ZERO_USAGE } from '../../contracts/types.js'
import { CLAUDE_TOOL_INVENTORY_2_1_314 } from '../../execution/adapters/claude-code.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import type {
  DecisionRequest,
  DelegationPolicyVersion,
  JstackRoutePackage,
  TianwenDecision,
} from '../../generated/managed.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { blockPendingActionsInTx } from './action-control.js'
import { publishHighAutonomyPolicy } from './autonomy-policy.js'
import { listDelegationPolicies, openDecisionRequestForTicket } from './decision-store.js'
import { buildHumanReevalStamp, filterActiveDelegationPolicies } from './escalation-policy.js'
import {
  isManualPauseError,
  isManualPauseEventRow,
  normalizedErrorCode,
} from './liveness-policy.js'
import { mergeSupervisionHandoffJson, readSupervisionState } from './supervisor-handoff.js'
import { reconcileSystemicIncidents } from './systemic-healing-store.js'
import { buildTianwenProposal, DEFAULT_TIANWEN_FAILOVER_POLICY } from './tianwen-failover-policy.js'
import { runTianwenDecisionWithFailover } from './tianwen-runner.js'
import { resetSupervisorScanCursor, tickTianwenSupervisor } from './tianwen-supervisor.js'
import { getManagedTicket } from './ticket-runtime.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 30_000 })

const run = promisify(execFile)
const NOW = '2026-12-08T10:00:00.000Z'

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

async function seedWorkflowTaskFixture(baseDir: string): Promise<{
  readonly repoId: string
  readonly remoteUrl: string
  readonly workflowId: string
  readonly taskId: string
  readonly policyId: string
  readonly pkgDigest: string
}> {
  const remote = join(baseDir, 'remote.git')
  const root = join(baseDir, 'repo')
  const worktreeRoot = join(baseDir, 'wts')

  await run('git', ['init', '--bare', remote])
  await run('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
  const realRemote = await realpath(remote)
  const remoteUrl = `file://${realRemote}`
  await run('git', ['init', '-b', 'main', root])
  await git(root, 'config', 'user.name', 'Keel Invariant')
  await git(root, 'config', 'user.email', 'inv@example.test')
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFile(join(root, 'src', 'index.ts'), 'export const ok = true\n')
  await git(root, 'add', '-A')
  await git(root, 'commit', '-m', 'init')
  await git(root, 'remote', 'add', 'origin', remoteUrl)
  await git(root, 'push', '-u', 'origin', 'main')

  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    await registerRepoMain([
      remoteUrl,
      '--local-path',
      root,
      '--default-branch',
      'main',
      '--issue-label',
      'keel',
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

  const repoId = (
    await asOwner((c) =>
      c.query<{ id: string }>('SELECT id FROM repo WHERE remote_url=$1', [remoteUrl]),
    )
  ).rows[0]?.id
  if (repoId === undefined) throw new Error('missing repo')

  const pkg = fixtureRoutePackage({
    completionTarget: 'branch_ready',
  }) as unknown as JstackRoutePackage
  const pkgPath = join(baseDir, `route-package-${randomUUID()}.json`)
  await writeFile(pkgPath, JSON.stringify(pkg))

  const basePlan = fixtureRoutePlan('XS', 1)
  const firstTicket = basePlan.tickets[0]
  if (firstTicket === undefined) throw new Error('missing fixture ticket')
  const plan = {
    ...basePlan,
    tickets: [{ ...firstTicket, title: '不变量验证工单', scope_paths: ['src'] }],
  }

  const wfRes = await createManagedWorkflow(repoId, pkgPath, 'invariant workflow', {
    scopePaths: ['src'],
    worktreeRoot,
  })
  if (!wfRes.ok) throw new Error(wfRes.error.detail)

  const worker: ManagedWorkflowWorker = {
    harness: 'claude-code',
    toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
    verifyTimeoutMs: 5_000,
    maxRunMs: 15_000,
    plan: async () => ({ ok: true as const, value: { usage: ZERO_USAGE, output: plan } }),
    run: async () => {
      throw new Error('unused')
    },
  }
  await tickManagedWorkflow(worker, wfRes.value, { inlineTicket: false })
  await tickManagedWorkflow(worker, wfRes.value, { inlineTicket: false })

  const taskRow = (
    await asOwner((c) =>
      c.query<{ ticket_task_id: string; package_digest: string }>(
        `SELECT n.ticket_task_id, w.package_digest
         FROM managed_workflow_node n
         JOIN managed_workflow w ON w.id = n.workflow_id
         WHERE n.workflow_id=$1 LIMIT 1`,
        [wfRes.value],
      ),
    )
  ).rows[0]
  if (!taskRow?.ticket_task_id) throw new Error('missing task')

  const activePolicy = (await listDelegationPolicies(repoId)).find(
    (p) => p.revoked_at === undefined && p.superseded_by === undefined,
  )
  if (!activePolicy) throw new Error('missing policy')

  return {
    repoId,
    remoteUrl,
    workflowId: wfRes.value,
    taskId: taskRow.ticket_task_id,
    policyId: activePolicy.id,
    pkgDigest: taskRow.package_digest,
  }
}

describe('#393 天问监督器与系统自愈并发锁序及不变量回归', () => {
  const dirs: string[] = []

  beforeEach(async () => {
    resetSupervisorScanCursor()
    await asOwner((c) =>
      c.query('TRUNCATE repo, managed_package, managed_runtime_upgrade RESTART IDENTITY CASCADE'),
    )
  })

  afterAll(async () => {
    resetSupervisorScanCursor()
    for (const d of dirs) {
      await rm(d, { recursive: true, force: true }).catch(() => undefined)
    }
    await asOwner((c) =>
      c.query('TRUNCATE repo, managed_package, managed_runtime_upgrade RESTART IDENTITY CASCADE'),
    )
    await closePool()
  })

  it('1. semantic_or_authority_violation 遵守 workflow -> task 锁序：尊重活跃 workflow 租约且并发零死锁', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-inv-sem-'))
    dirs.push(dir)
    const fx = await seedWorkflowTaskFixture(dir)

    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='VERIFY_BUG: semantic test' WHERE id=$1`,
        [fx.taskId],
      ),
    )

    // 给父 workflow 挂上活跃租约，同时让 decide 返回 FORBIDDEN (semantic_or_authority_violation)
    const activeWfLease = randomUUID()
    const decideForbidden: ManagedTicketDecisionRunner = async () => {
      // 在诊断进行期间模拟工作流认领活跃租约
      await asOwner((c) =>
        c.query(
          `UPDATE managed_workflow SET lease_token=$2::uuid, lease_until=now() + interval '5 minutes' WHERE id=$1`,
          [fx.workflowId, activeWfLease],
        ),
      )
      return {
        ok: false,
        usage: ZERO_USAGE,
        error: makeError(
          'PERMISSION_DENIED',
          'delegation_policy missing authority for expand_scope',
        ),
      }
    }

    const resWithActiveWfLease = await tickTianwenSupervisor(
      { decide: decideForbidden, runtimeVersion: '0.9.0' },
      { taskId: fx.taskId },
    )
    expect(resWithActiveWfLease.ok).toBe(true)
    expect(resWithActiveWfLease.ok && resWithActiveWfLease.value).toBeNull()
    const afterSkipped = await getManagedTicket(fx.taskId)
    expect(afterSkipped.ok && afterSkipped.value.lease_token).toBeNull()
    expect(afterSkipped.ok && afterSkipped.value.status).toBe('WAITING_HUMAN')

    // 清除 workflow 租约并将任务复原为 PAUSED（清理 PROCESSING 请求），与 workflow 状态锁并发压测 -> 零 40P01 死锁
    await asOwner(async (c) => {
      await c.query(`UPDATE managed_workflow SET lease_token=NULL, lease_until=NULL WHERE id=$1`, [
        fx.workflowId,
      ])
      await c.query(
        `UPDATE managed_decision_request SET status='CANCELLED' WHERE task_id=$1 AND status='PROCESSING'`,
        [fx.taskId],
      )
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', pending_decision_id=NULL, pending_decision_revision=NULL,
             last_error='VERIFY_BUG: semantic test', lease_token=NULL, lease_until=NULL
         WHERE id=$1`,
        [fx.taskId],
      )
    })
    const [wfLocker, supSettler] = await Promise.all([
      asRole('keel_control', async (c) => {
        await c.query('SELECT id FROM managed_workflow WHERE id=$1 FOR UPDATE', [fx.workflowId])
        await new Promise((r) => setTimeout(r, 80))
        await c.query('SELECT id FROM managed_ticket_task WHERE id=$1 FOR UPDATE', [fx.taskId])
        return 'wf_ok'
      }),
      tickTianwenSupervisor(
        {
          decide: async () => ({
            ok: false,
            usage: ZERO_USAGE,
            error: makeError(
              'PERMISSION_DENIED',
              'delegation_policy unauthorized cross scope edit',
            ),
          }),
          runtimeVersion: '0.9.0',
        },
        { taskId: fx.taskId },
      ),
    ])
    expect(wfLocker).toBe('wf_ok')
    expect(supSettler.ok).toBe(true)
    expect(supSettler.ok && supSettler.value?.kind).toBe('rejected')
    const afterSettled = await getManagedTicket(fx.taskId)
    expect(afterSettled.ok && afterSettled.value.status).toBe('WAITING_HUMAN')
  })

  it('2. Step A2 并发系统自愈抢占短期租约：upgradeChannel.requestUpgrade 至多调用一次且 recovery_failures 不丢失更新', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-inv-a2-'))
    dirs.push(dir)
    const fx = await seedWorkflowTaskFixture(dir)
    const incidentId = randomUUID()
    const fixMergeSha = 'a'.repeat(40)

    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='SYSTEMIC_ISSUE_WAIT:#388 pending' WHERE id=$1`,
        [fx.taskId],
      )
      await c.query(
        `INSERT INTO managed_systemic_incident (
           id, idempotency_key, fingerprint, attribution, root_cause_code,
           origin_repo_id, target_repo_id, target_remote_url, status,
           issue_number, issue_title, issue_marker, component_fingerprint,
           required_fix_spec, affected_task_ids, recovery_failures, max_recovery_failures,
           created_at, updated_at
         ) VALUES (
           $1, $2, $3, 'keel', 'keel.verify.concurrent_a2',
           $4, $4, $5, 'FIX_MERGED_PENDING_DEPLOY',
           388, 'fix a2 race', '<!-- m -->', '{"keel":"0.9.0-rc.1"}'::jsonb,
           '{"component":"keel","requiredVersion":"0.9.0-rc.2","requiredCapability":null,"observedBrokenVersion":"0.9.0-rc.1","fixProbeHint":null}'::jsonb,
           $6::jsonb, 0, 5, now(), now()
         )`,
        [
          incidentId,
          `idemp-${incidentId}`,
          `fp-${incidentId}`,
          fx.repoId,
          fx.remoteUrl,
          JSON.stringify([fx.taskId]),
        ],
      )
    })

    const okRes = <T>(value: T) => ({ ok: true as const, value })
    const issueGateway: IssueGateway = {
      async getIssue(_remoteUrl, num) {
        return okRes({
          number: num,
          title: 'fix',
          body: '',
          state: 'closed',
          stateReason: 'completed',
          labels: ['keel-systemic-fix'],
          linkedPullRequests: [
            {
              number: 406,
              state: 'closed',
              merged: true,
              mergeCommitSha: fixMergeSha,
              headSha: fixMergeSha,
              baseBranch: 'main',
            },
          ],
        })
      },
      async listLinkedPullRequests() {
        return okRes([
          {
            number: 406,
            state: 'closed',
            merged: true,
            mergeCommitSha: fixMergeSha,
            headSha: fixMergeSha,
            baseBranch: 'main',
          },
        ])
      },
      async createIssueComment() {
        return okRes({ id: 1, body: '', author: 'bot', createdAt: NOW })
      },
      async closeIssue() {
        return okRes(undefined)
      },
      async listIssueComments() {
        return okRes({ comments: [], truncated: false })
      },
      async issueActor() {
        return okRes('keel-bot')
      },
    }
    const pullRequestStates: PullRequestStateGateway = {
      async getPullRequest(input) {
        return okRes({
          number: input.number,
          url: `https://github.com/org/repo/pull/${input.number}`,
          state: 'closed',
          merged: true,
          mergedAt: NOW,
          mergeSha: fixMergeSha,
          closedAt: NOW,
          headSha: fixMergeSha,
          baseBranch: 'main',
          headBranch: 'ai/fix-388',
        })
      },
    }
    const requiredChecks: RequiredCheckGateway = {
      async observeRequiredChecks(input) {
        return okRes({
          repoId: input.repoId,
          repo: 'org/repo',
          remoteUrl: input.remoteUrl,
          prNumber: input.prNumber,
          prUrl: `https://github.com/org/repo/pull/${input.prNumber}`,
          prState: 'closed',
          prMerged: true,
          prMergeable: true,
          prMergeableState: 'clean',
          headBranch: 'ai/fix-388',
          baseBranch: 'main',
          headSha: fixMergeSha,
          observedAt: input.observedAt,
          checks: [
            {
              name: 'CI/check',
              source: 'check_run',
              conclusion: 'success',
              externalId: '1',
              detailsUrl: null,
            },
          ],
        })
      },
    }

    let upgradeCalls = 0
    const reconcileOnce = () =>
      reconcileSystemicIncidents({
        pageSize: 10,
        issueGateway,
        pullRequestStates,
        requiredChecks,
        componentVersions: { keel: '0.9.0-rc.1' },
        healingConfig: {
          targetRepos: { keel: { repoId: fx.repoId, remoteUrl: fx.remoteUrl, enabled: true } },
          probeBackoffBaseMs: 0,
        },
        upgradeChannel: {
          channelId: 'conc-upgrade-test',
          async requestUpgrade(req) {
            upgradeCalls++
            await new Promise((r) => setTimeout(r, 150))
            return {
              status: 'rejected',
              channelId: 'conc-upgrade-test',
              auditRef: `aud-${req.incidentId}`,
              detail: 'simulated single-flight failure',
            }
          },
        },
        now: new Date().toISOString(),
      })

    const results = await Promise.all([reconcileOnce(), reconcileOnce(), reconcileOnce()])
    expect(upgradeCalls).toBe(1)
    expect(results.filter((r) => r?.kind === 'systemic_deployment_pending')).toHaveLength(1)
    expect(results.filter((r) => r === null)).toHaveLength(2)

    const incAfter = (
      await asOwner((c) =>
        c.query<{ recovery_failures: number; lease_token: string | null }>(
          'SELECT recovery_failures, lease_token FROM managed_systemic_incident WHERE id=$1',
          [incidentId],
        ),
      )
    ).rows[0]
    expect(incAfter?.recovery_failures).toBe(1)
    expect(incAfter?.lease_token).toBeNull()
  })

  it('3. blockPendingActionsInTx({ taskAlreadyLocked: true }) 与并发 outbox -> task 零 AB-BA 死锁与 25P02 污染', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-inv-outbox-'))
    dirs.push(dir)
    const fx = await seedWorkflowTaskFixture(dir)
    const intent1 = randomUUID()
    const intent2 = randomUUID()
    const outbox1 = randomUUID()
    const outbox2 = randomUUID()

    await asOwner(async (c) => {
      for (const [iid, oid, st, headSha] of [
        [intent1, outbox1, 'EXECUTING', '1'.repeat(40)],
        [intent2, outbox2, 'PENDING', '3'.repeat(40)],
      ] as const) {
        await c.query(
          `INSERT INTO managed_action_intent (
             id, task_id, project_id, repo_id, action, remote_url,
             base_branch, head_branch, head_sha, diff_digest,
             environment, reversibility, affected_resources, pr_title, pr_body, idempotency_key
           ) VALUES (
             $1, $2, $3, $3, 'push_and_pr', $4,
             'main', $5, $6, $7,
             'local', 'reversible', '["src/index.ts"]'::jsonb, 'pr', 'body', $8
           )`,
          [
            iid,
            fx.taskId,
            fx.repoId,
            fx.remoteUrl,
            `ai/t-${iid.slice(0, 6)}`,
            headSha,
            '2'.repeat(64),
            `idemp-${iid}`,
          ],
        )
        await c.query(
          `INSERT INTO managed_action_outbox (id, action_intent_id, status) VALUES ($1, $2, $3)`,
          [oid, iid, st],
        )
      }
    })

    // 事务 A 模拟 action-gateway 先锁 outbox1 再锁 task；事务 B 模拟 supervisor 先锁 task 再调 blockPendingActionsInTx(taskAlreadyLocked: true)
    const [gwRes, supRes] = await Promise.all([
      asRole('keel_control', async (c) => {
        await c.query('SELECT id FROM managed_action_outbox WHERE id=$1 FOR UPDATE', [outbox1])
        await new Promise((r) => setTimeout(r, 120))
        await c.query('SELECT id FROM managed_ticket_task WHERE id=$1 FOR UPDATE', [fx.taskId])
        return 'gateway_ok'
      }),
      (async () => {
        await new Promise((r) => setTimeout(r, 30))
        return asRole('keel_control', async (c) => {
          await c.query('SELECT id FROM managed_ticket_task WHERE id=$1 FOR UPDATE', [fx.taskId])
          const boundary = await blockPendingActionsInTx(c, fx.taskId, 'concurrent override', NOW, {
            taskAlreadyLocked: true,
          })
          // 若未发生 25P02 污染，同一事务内后续 SELECT 必须正常执行
          const checkPending = await c.query<{ status: string }>(
            'SELECT status FROM managed_action_outbox WHERE id=$1',
            [outbox2],
          )
          return { boundary, outbox2Status: checkPending.rows[0]?.status }
        })
      })(),
    ])

    expect(gwRes).toBe('gateway_ok')
    expect(supRes.boundary.blockedOutboxIds).toEqual([outbox2])
    expect(supRes.outbox2Status).toBe('BLOCKED')
  })

  it('4. 监督诊断中途崩溃超期回收不误扣预算，且 CHECK_REOBSERVE_EXHAUSTED 冷却维持 control_generation 不变', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-inv-crash-gen-'))
    dirs.push(dir)
    const fx = await seedWorkflowTaskFixture(dir)

    const staleCreatedAt = new Date(Date.now() - 300_000).toISOString()
    const staleLeaseUntil = new Date(Date.now() - 180_000).toISOString()
    const staleCooldownExit = new Date(Date.now() - 240_000).toISOString()
    const staleCooldownRetry = new Date(Date.now() - 60_000).toISOString()

    await publishHighAutonomyPolicy({
      projectId: fx.repoId,
      owner: 'owner-alice',
      now: staleCreatedAt,
    })

    // Scenario A：模拟 Step D 已打开 PROCESSING 监督请求且租约已过期 -> 确定性恢复 reclaimed 且不消耗救援次数
    const opened = await asOwner((c) =>
      openDecisionRequestForTicket(
        {
          task_id: fx.taskId,
          repo_id: fx.repoId,
          stage: 'execute',
          attempt: 1,
          decision_key: 'supervisor.rescue.g1',
          kind: 'recovery',
          question: 'diagnose',
          options: ['重试当前 stage（默认）', '升级人工确认'],
          action_category: 'supervisor_recovery',
          impact: {
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: [`task:${fx.taskId}`],
          },
          workflow_digest: fx.pkgDigest,
          initial_status: 'PROCESSING',
        },
        staleCreatedAt,
        c,
      ),
    )
    if (!opened.ok) throw new Error(opened.error.detail)

    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET status='WAITING_HUMAN',
             last_error='VERIFY_BUG: simulated crash mid diagnosis',
             pending_decision_id=$2,
             pending_decision_revision=$3,
             lease_token=$4::uuid,
             lease_until=$5::timestamptz,
             updated_at=$6::timestamptz
         WHERE id=$1`,
        [
          fx.taskId,
          opened.value.id,
          opened.value.revision,
          randomUUID(),
          staleLeaseUntil,
          staleCreatedAt,
        ],
      ),
    )

    const reclaimed = await tickTianwenSupervisor(
      { runtimeVersion: '0.9.0' },
      { taskId: fx.taskId },
    )
    expect(reclaimed.ok && reclaimed.value?.kind).toBe('deterministic_recovery')
    expect(reclaimed.ok && reclaimed.value?.action).toBe('recover_expired_supervisor_decision')
    const afterReclaim = await getManagedTicket(fx.taskId)
    expect(afterReclaim.ok && afterReclaim.value.pending_decision_id).toBeNull()
    expect(afterReclaim.ok && afterReclaim.value.lease_token).toBeNull()

    // Scenario B：CHECK_REOBSERVE_EXHAUSTED 冷却进入与到期重观测均必须保留 control_generation 不变
    const intentId = randomUUID()
    const permitId = randomUUID()
    const targetId = randomUUID()
    const activePol = (await listDelegationPolicies(fx.repoId)).find(
      (p) => p.revoked_at === undefined && p.superseded_by === undefined,
    )
    if (activePol === undefined) throw new Error('missing active high autonomy policy')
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
         SET status='PAUSED',
             control_generation=7,
             last_error='CHECK_REOBSERVE_EXHAUSTED: waiting ci cooldown',
             handoff=$2::jsonb,
             updated_at=$3::timestamptz
         WHERE id=$1`,
        [
          fx.taskId,
          JSON.stringify({
            supervision: {
              non_business_exit: {
                attribution: 'transient_resource_unavailable',
                code: 'CHECK_REOBSERVE_EXHAUSTED',
                reason: 'checks slow',
                retry_condition: 'ci_checks_cooldown_or_remote_state_change',
                next_retry_at: staleCooldownRetry,
                cooldown_attempts: 1,
                exited_at: staleCooldownExit,
              },
            },
          }),
          staleCooldownExit,
        ],
      )
      await c.query(
        `INSERT INTO managed_action_intent (
           id, task_id, project_id, repo_id, action, remote_url,
           base_branch, head_branch, head_sha, diff_digest,
           environment, reversibility, affected_resources, pr_title, pr_body, idempotency_key
         ) VALUES (
           $1, $2, $3, $3, 'push_and_pr', $4,
           'main', 'ai/reobs-1', $5, $6,
           'local', 'reversible', '["src/index.ts"]'::jsonb, 'pr', 'body', $7
         )`,
        [
          intentId,
          fx.taskId,
          fx.repoId,
          fx.remoteUrl,
          'a'.repeat(40),
          'b'.repeat(64),
          `k-${intentId}`,
        ],
      )
      await c.query(
        `INSERT INTO managed_execution_permit (
           id, action_intent_id, project_id, repo_id, action,
           authorization_kind, authorization_id, authorization_version, authorization_rule_id, authorization_digest,
           expected_sha, diff_digest, target_digest, environment, idempotency_key,
           issued_at, expires_at, status, required_checks, authorization_epoch, task_control_generation
         ) VALUES (
           $1, $2, $3, $3, 'push_and_pr',
           'delegation_policy', $4, $5, 'autonomy-rule-1', $6,
           $7, $8, $9, 'local', $10,
           now() - interval '5 minutes', now() + interval '1 hour', 'CONSUMED', '["CI/check"]'::jsonb, $11::bigint, 7
         )`,
        [
          permitId,
          intentId,
          fx.repoId,
          activePol.id,
          activePol.version,
          'c'.repeat(64),
          'a'.repeat(40),
          'b'.repeat(64),
          'd'.repeat(64),
          `perm-${permitId}`,
          authEpoch,
        ],
      )
      await c.query(
        `INSERT INTO managed_check_target (
           id, action_intent_id, permit_id, task_id, project_id, repo_id, remote_url,
           base_branch, head_branch, head_sha, diff_digest, authorization_id, authorization_version,
           pr_number, pr_url, required_checks, status, deadline_at
         ) VALUES (
           $1, $2, $3, $4, $5, $5, $6,
           'main', 'ai/reobs-1', $7, $8, $9, $10,
           501, 'https://github.com/org/repo/pull/501', '["CI/check"]'::jsonb, 'FAILED', now() + interval '10 minutes'
         )`,
        [
          targetId,
          intentId,
          permitId,
          fx.taskId,
          fx.repoId,
          fx.remoteUrl,
          'a'.repeat(40),
          'b'.repeat(64),
          activePol.id,
          activePol.version,
        ],
      )
    })

    const cooledOut = await tickTianwenSupervisor(
      { runtimeVersion: '0.9.0' },
      { taskId: fx.taskId },
    )
    expect(cooledOut.ok && cooledOut.value?.kind).toBe('deterministic_recovery')
    expect(cooledOut.ok && cooledOut.value?.action).toBe('non_business_cooldown_reobserve')
    const afterCooldown = await getManagedTicket(fx.taskId)
    expect(afterCooldown.ok && afterCooldown.value.status).toBe('PR_OPENED')
    expect(afterCooldown.ok && Number(afterCooldown.value.control_generation)).toBe(7)
    const targetAfterFirst = (
      await asOwner((c) =>
        c.query<{ status: string; reobserve_deadline_at: string | null }>(
          'SELECT status, reobserve_deadline_at::text FROM managed_check_target WHERE id=$1',
          [targetId],
        ),
      )
    ).rows[0]
    expect(targetAfterFirst?.status).toBe('CHECKING')
    expect(targetAfterFirst?.reobserve_deadline_at).not.toBeNull()

    // 当该 target 一次性重观测配额已耗尽并再次 CHECK_REOBSERVE_EXHAUSTED 到期时，应安全终结为 FAILED 而不触发数据库 trigger 异常
    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_check_target
         SET status='FAILED',
             failure_kind='CHECK_TIMEOUT',
             updated_at=$2::timestamptz
         WHERE id=$1`,
        [targetId, staleCooldownExit],
      )
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED',
             last_error='CHECK_REOBSERVE_EXHAUSTED: reobserve budget consumed',
             handoff=$2::jsonb,
             updated_at=$3::timestamptz
         WHERE id=$1`,
        [
          fx.taskId,
          JSON.stringify({
            supervision: {
              non_business_exit: {
                attribution: 'transient_resource_unavailable',
                code: 'CHECK_REOBSERVE_EXHAUSTED',
                reason: 'checks still slow after reobserve',
                retry_condition: 'ci_checks_cooldown_or_remote_state_change',
                next_retry_at: staleCooldownRetry,
                cooldown_attempts: 1,
                exited_at: staleCooldownExit,
              },
            },
          }),
          staleCooldownExit,
        ],
      )
    })

    const budgetConsumedOut = await tickTianwenSupervisor(
      { runtimeVersion: '0.9.0' },
      { taskId: fx.taskId },
    )
    expect(budgetConsumedOut.ok && budgetConsumedOut.value?.kind).toBe('deterministic_recovery')
    expect(budgetConsumedOut.ok && budgetConsumedOut.value?.action).toBe('non_business_exit_failed')
    expect(budgetConsumedOut.ok && budgetConsumedOut.value?.status).toBe('FAILED')
    const afterConsumed = await getManagedTicket(fx.taskId)
    expect(afterConsumed.ok && afterConsumed.value.status).toBe('FAILED')
  })

  it('5. 共享 tianwen-runner 一致性：Schema 纠错反馈注入、备用 profile 切换、成本上限熔断与提案构造', async () => {
    const baseCtx: Context = {
      context_id: randomUUID(),
      recipe_id: 'managed-ticket/tianwen-supervisor',
      recipe_version: '1',
      sections: [
        {
          id: 'role',
          content: 'test',
          source_ref: 'fixed:test',
          source_kind: 'fixed',
          priority: 'required',
          tokens: 1,
        },
      ],
      total_tokens: 1,
      dropped: [],
    }
    const validDecision: TianwenDecision = {
      recommendation: 'answer',
      answer_option_id: 'opt-1',
      operator_summary: '测试恢复',
      rationale: '已核对持久化事实并确认可重放',
      basis_refs: [{ kind: 'delegation_policy', id: randomUUID(), version: 1 }],
      assumptions: [],
      alternatives: [],
      unresolved_conflicts: [],
      missing_authority: [],
    }

    // 5a: 瞬态 429 后切换到授权备用 profile，再遇 Schema 失败注入 validation_feedback 后纠错成功
    let calls = 0
    const runnerCalls: {
      attemptId: string
      preferred: readonly string[]
      hasFeedback: boolean
      formatAttempt: number | undefined
    }[] = []
    const resOk = await runTianwenDecisionWithFailover({
      decide: async (input) => {
        calls++
        runnerCalls.push({
          attemptId: input.attempt_id,
          preferred: input.failover?.preferred_profiles ?? [],
          hasFeedback: input.context.sections.some((s) => s.id === 'tianwen_validation_feedback'),
          formatAttempt: input.failover?.format_attempt,
        })
        if (calls === 1) {
          return {
            ok: false,
            error: makeError('HARNESS_UNAVAILABLE', '429 rate limit exceeded'),
            usage: { tokens_in: 10, tokens_out: 0, cost_usd: 0.05, cost_basis: 'billed' },
          }
        }
        if (calls === 2) {
          return {
            ok: true,
            value: {
              output: { schema_version: '1.0', invalid: true } as unknown as TianwenDecision,
              usage: { tokens_in: 20, tokens_out: 10, cost_usd: 0.05, cost_basis: 'billed' },
            },
          }
        }
        return {
          ok: true,
          value: {
            output: validDecision,
            usage: { tokens_in: 30, tokens_out: 20, cost_usd: 0.05, cost_basis: 'billed' },
          },
        }
      },
      attemptId: 'att-base',
      taskId: 'task-1',
      repoId: 'repo-1',
      workspacePath: '/tmp/ws',
      context: baseCtx,
      nowIso: NOW,
      allowedProfiles: ['backup-a', 'backup-b'],
      cooldownUntilByRoute: { 'profile:backup-a': '2099-01-01T00:00:00.000Z' },
      failoverPolicy: DEFAULT_TIANWEN_FAILOVER_POLICY,
      enableLeaseRenewal: false,
      feedbackSourceRef: 'control:test:feedback',
    })
    expect(resOk.decision).toEqual(validDecision)
    expect(resOk.selectedRoute).toBe('profile:backup-b')
    expect(resOk.switchedFrom).toEqual(['primary', 'profile:backup-b'])
    expect(resOk.failedRoutes).toEqual(['primary'])
    expect(resOk.roundCostUsd).toBe(0.15)
    expect(resOk.roundUsage.tokens_in).toBe(60)
    expect(runnerCalls[1]?.preferred).toEqual(['backup-b'])
    expect(runnerCalls[1]?.hasFeedback).toBe(false)
    expect(runnerCalls[2]?.hasFeedback).toBe(true)
    expect(runnerCalls[2]?.formatAttempt).toBe(1)

    // 5b: priorCostUsd + roundCostUsd 触达 maxCostUsd 时停止继续重试/切换
    let cappedCalls = 0
    const resCapped = await runTianwenDecisionWithFailover({
      decide: async () => {
        cappedCalls++
        return {
          ok: false,
          error: makeError('HARNESS_UNAVAILABLE', '429'),
          usage: { tokens_in: 10, tokens_out: 0, cost_usd: 0.1, cost_basis: 'billed' },
        }
      },
      attemptId: 'att-cap',
      taskId: 'task-1',
      repoId: 'repo-1',
      workspacePath: '/tmp/ws',
      context: baseCtx,
      nowIso: NOW,
      allowedProfiles: ['backup-b'],
      priorCostUsd: 0.4,
      failoverPolicy: DEFAULT_TIANWEN_FAILOVER_POLICY,
      enableLeaseRenewal: false,
    })
    expect(cappedCalls).toBe(1)
    expect(resCapped.decision).toBeNull()

    // 5c: buildTianwenProposal 绑定 Control 持久化 request 字段
    const req: DecisionRequest = {
      schema_version: '1.0',
      id: randomUUID(),
      revision: 3,
      project_id: randomUUID(),
      repo_id: randomUUID(),
      decision_key: 'k',
      kind: 'recovery',
      question: 'q',
      options: [{ id: 'opt-1', text: 'o' }],
      constraints: [],
      missing_information: [],
      impact: { environment: 'local', reversibility: 'reversible', affected_resources: [] },
      action_category: 'supervisor_recovery',
      input_digest: 'e'.repeat(64),
      idempotency_key: 'idemp-test',
      status: 'PROCESSING',
      created_at: NOW,
    }
    const prop = buildTianwenProposal(req, validDecision)
    expect(prop.request_id).toBe(req.id)
    expect(prop.request_revision).toBe(3)
    expect(prop.input_digest).toBe('e'.repeat(64))
    expect(prop.claimed_evidence_grade).toBe('E0')
  })

  it('6. 合并后的纯判定规则（人工暂停事件/策略过滤/再评估标记/handoff 补丁）与原语义等价', () => {
    // 6a: 人工暂停判定
    expect(isManualPauseError('PAUSED_BY_USER: operator stopped')).toBe(true)
    expect(isManualPauseError('CHECK_REOBSERVE_EXHAUSTED: timeout')).toBe(false)
    expect(isManualPauseEventRow({ type: 'ManagedTicketPaused', payload: null })).toBe(true)
    expect(isManualPauseEventRow({ type: 'ManagedTicketPaused', payload: { code: '' } })).toBe(true)
    expect(
      isManualPauseEventRow({ type: 'ManagedTicketPaused', payload: { code: 'STALL_AUTO' } }),
    ).toBe(false)
    expect(isManualPauseEventRow({ type: 'ManagedTicketResumed', payload: null })).toBe(false)
    expect(normalizedErrorCode('ERR_ONE: detail line')).toBe('ERR_ONE')
    expect(normalizedErrorCode(null)).toBe('UNKNOWN')

    // 6b: filterActiveDelegationPolicies 仅保留 owner 非空、未撤销/取代且在有效期内的策略
    const makePol = (extra: Record<string, string | undefined> = {}): DelegationPolicyVersion => ({
      schema_version: '1.0',
      id: randomUUID(),
      policy_id: 'p1',
      version: 1,
      project_id: randomUUID(),
      rules: [],
      valid_from: extra.valid_from ?? '2026-12-01T00:00:00.000Z',
      approved_by_owner: extra.approved_by_owner ?? 'owner-alice',
      approved_at: '2026-12-01T00:00:00.000Z',
      created_at: '2026-12-01T00:00:00.000Z',
      ...(extra.revoked_at === undefined ? {} : { revoked_at: extra.revoked_at }),
      ...(extra.superseded_by === undefined ? {} : { superseded_by: extra.superseded_by }),
      ...(extra.valid_until === undefined ? {} : { valid_until: extra.valid_until }),
    })
    const active = makePol({})
    const revoked = makePol({ revoked_at: NOW })
    const superseded = makePol({ superseded_by: randomUUID() })
    const expired = makePol({ valid_until: '2026-12-02T00:00:00.000Z' })
    const future = makePol({ valid_from: '2099-01-01T00:00:00.000Z' })
    const blankOwner = makePol({ approved_by_owner: '  ' })
    expect(
      filterActiveDelegationPolicies(
        [active, revoked, superseded, expired, future, blankOwner],
        NOW,
      ).map((p) => p.id),
    ).toEqual([active.id])

    // 6c: buildHumanReevalStamp + handoff patch 往返保留同请求标签并在新请求时重置
    const req1 = randomUUID()
    const existingStamp = buildHumanReevalStamp({
      existing: null,
      requestId: req1,
      revision: 1,
      now: NOW,
      attribution: 'delegatable_within_policy',
      lastReason: 'r1',
      repoConfigTag: 'rc1',
      policyEpochTag: 'pe1',
      factEpochTag: 'fe1',
      sqlEpochTag: 'se1',
      reevalCount: 2,
      deterministicRecheckCount: 3,
      seenFactFingerprints: ['fp-a'],
    })
    const updatedSameReq = buildHumanReevalStamp({
      existing: existingStamp,
      requestId: req1,
      revision: 2,
      now: NOW,
      attribution: 'missing_or_denied_authority',
      lastReason: 'r2',
      sqlEpochTag: 'se2',
    })
    expect(updatedSameReq.repo_config_tag).toBe('rc1')
    expect(updatedSameReq.reeval_count).toBe(2)
    expect(updatedSameReq.deterministic_recheck_count).toBe(3)
    expect(updatedSameReq.seen_fact_fingerprints).toEqual(['fp-a'])

    const resetNewReq = buildHumanReevalStamp({
      existing: existingStamp,
      requestId: randomUUID(),
      revision: 1,
      now: NOW,
      attribution: 'missing_or_denied_authority',
      lastReason: 'r3',
    })
    expect(resetNewReq.repo_config_tag).toBe('')
    expect(resetNewReq.reeval_count).toBe(0)

    const handoffJson = mergeSupervisionHandoffJson({}, { humanReeval: updatedSameReq })
    const readBack = readSupervisionState(JSON.parse(handoffJson))
    expect(readBack.human_reeval?.sql_epoch_tag).toBe('se2')
    expect(readBack.human_reeval?.reeval_count).toBe(2)
  })
})
