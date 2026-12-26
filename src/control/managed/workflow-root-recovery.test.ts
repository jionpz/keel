import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { PoolClient } from 'pg'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RUN_PID_ENV, workerDatabaseUrl } from '../../../vitest.db.js'
import { err, makeError, ok } from '../../contracts/errors.js'
import { ZERO_USAGE } from '../../contracts/types.js'
import { runProjectChecks } from '../../execution/project-verification.js'
import * as db from '../../fact/db.js'
import { asOwner, asOwnerTx, asRole, closePool, getPool } from '../../fact/db.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import type {
  DelegationPolicyVersion,
  JstackRoutePlan,
  TianwenDecision,
} from '../../generated/managed.js'
import { sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import {
  commitFile,
  fixtureDeliveryPolicy,
  git,
  happyWorker,
  head,
  nodeRow,
  obligationVerifyingWorker,
  run,
  seedWorkflow,
  success,
  tickUntil,
  workerTools,
  workerWith,
} from '../../test-support/workflow-runtime-test-utils.js'
import { drainIssueWriteback } from '../issue-writeback.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { publishHighAutonomyPolicy } from './autonomy-policy.js'
import { readRootWorkflowBudgetUsageInTx } from './budget-evidence.js'
import { runCheckGatewayOnce } from './check-gateway.js'
import {
  answerManagedTicketDecision,
  recordDelegationPolicy,
  revokeDelegationPolicy,
} from './decision-store.js'
import { inspectWork } from './inspect-work.js'
import { extractStageObligationSnapshot } from './requirement-obligations.js'
import { tickTianwenSupervisor } from './tianwen-supervisor.js'
import { resumeManagedTicket } from './ticket-control.js'
import { type ManagedTicketWorker, tickManagedTicket } from './ticket-runtime.js'
import { integrationConflictForTask } from './ticket-store.js'
import { diffDigest, probeAndIntegrateDependencyCommits } from './ticket-workspace.js'
import { materializeOneNode, validateConflictRepairScope } from './workflow-archive.js'
import { cancelManagedWorkflow } from './workflow-control.js'
import {
  reconcileStalledRootVerificationWithTianwen,
  reconcileWorkflowRootDelivery,
} from './workflow-root-verification.js'
import {
  commitManagedWorkflowPlan,
  createManagedWorkflow,
  getManagedWorkflowProjection,
  type ManagedWorkflowWorker,
  retryManagedWorkflow,
  tickManagedWorkflow,
} from './workflow-runtime.js'
import { claimIssue, claimManagedWorkflow } from './workflow-store.js'

vi.setConfig({ testTimeout: 30_000 })

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

describe('managed ingress remote mirror baseline · 根验证与冲突恢复', () => {
  const tempRoots: string[] = []

  afterEach(async () => {
    vi.unstubAllEnvs()
    for (const root of tempRoots.splice(0)) {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('#546 合流冲突修复票自动物化执行、双独立行为断言防 -s ours、基线前移防旧证据复用并保留输入映射', async () => {
    const plan = fixtureRoutePlan('M', 2)
    const parallelConflictPlan: JstackRoutePlan = {
      ...plan,
      summary: 'two independent leaves editing same file for conflict repair',
      tickets: plan.tickets.map((t) => ({
        ...t,
        depends_on: [],
        scope_paths: ['src'],
        acceptance: [`实现 ${t.key} 行为并在 src/shared.txt 保留标记`],
      })),
    }
    const seeded = await seedWorkflow(parallelConflictPlan, {
      completionTarget: 'branch_ready',
      importPlan: false,
    })
    const advisoryPath = join(dirname(seeded.repo), 'route-546-advisory.json')
    await writeFile(
      advisoryPath,
      JSON.stringify(
        fixtureRoutePackage({
          planningContract: 'advisory',
          completionTarget: 'branch_ready',
        }),
      ),
    )
    // 提前在 repo 写入两条互相独立的本地行为断言（仅当某侧分支出现在祖先历史时检查该侧成果，不依赖事先硬编码 SHA）
    const dualIndependentChecks = {
      version: '1',
      checks: [
        {
          id: 'preserve-p1',
          kind: 'local',
          argv: [
            'node',
            '-e',
            "const {execFileSync}=require('child_process'),fs=require('fs');const log=execFileSync('git',['log','--format=%s','-n','20','HEAD'],{encoding:'utf8'});if(log.includes('part-1-commit')&&!fs.readFileSync('src/shared.txt','utf8').includes('FROM_P1'))process.exit(1)",
          ],
          paths: ['.'],
        },
        {
          id: 'preserve-p2',
          kind: 'local',
          argv: [
            'node',
            '-e',
            "const {execFileSync}=require('child_process'),fs=require('fs');const log=execFileSync('git',['log','--format=%s','-n','20','HEAD'],{encoding:'utf8'});if(log.includes('part-2-commit')&&!fs.readFileSync('src/shared.txt','utf8').includes('FROM_P2'))process.exit(1)",
          ],
          paths: ['.'],
        },
      ],
    }
    await asOwner((c) =>
      c.query('UPDATE repo SET verification_contract=$2::jsonb WHERE id=$1', [
        seeded.repoId,
        JSON.stringify(dualIndependentChecks),
      ]),
    )
    const wfRes = await createManagedWorkflow(
      seeded.repoId,
      advisoryPath,
      [
        'GitHub issue acme/widget#546：双并行叶节点写同一文件合流修复',
        '',
        '## 验收标准',
        '- [ ] part-1 在 src/shared.txt 写入 FROM_P1',
        '- [ ] part-2 在 src/shared.txt 写入 FROM_P2',
      ].join('\n'),
      { scopePaths: ['src'], worktreeRoot: join(seeded.worktreeRoot, 'run-546') },
    )
    if (!wfRes.ok) throw new Error(wfRes.error.detail)
    const wfId = wfRes.value
    expect((await commitManagedWorkflowPlan(wfId, parallelConflictPlan)).ok).toBe(true)

    const branchCommits = new Map<string, string>()
    let repairMode: 'drop_side' | 'merge_ours' | 'proper' = 'drop_side'
    let sawIntegrationConflictContext = false
    let driftedBase: string | null = null
    let injectDriftOnDeltaReview = false
    const makeConflictWorker = (): ManagedWorkflowWorker => {
      const ticketWorker: ManagedTicketWorker = {
        harness: 'pi',
        toolInventory: workerTools,
        verifyProject: runProjectChecks,
        run: async (input) => {
          if (input.stage === 'execute') {
            if (input.package.ticket.id === parallelConflictPlan.tickets[0]!.ticket_id) {
              await mkdir(join(input.workspace_path, 'src'), { recursive: true })
              await writeFile(join(input.workspace_path, 'src', 'shared.txt'), 'FROM_P1\n')
              await git(input.workspace_path, 'add', 'src/shared.txt')
              await git(input.workspace_path, 'commit', '-m', 'part-1-commit')
              const sha = await head(input.workspace_path)
              branchCommits.set('ticket-1', sha)
              return {
                ok: true,
                value: {
                  output: success('execute', { commit: sha, worktree_head: sha }) as never,
                  usage: ZERO_USAGE,
                },
              }
            }
            if (input.package.ticket.id === parallelConflictPlan.tickets[1]!.ticket_id) {
              await mkdir(join(input.workspace_path, 'src'), { recursive: true })
              await writeFile(join(input.workspace_path, 'src', 'shared.txt'), 'FROM_P2\n')
              await git(input.workspace_path, 'add', 'src/shared.txt')
              await git(input.workspace_path, 'commit', '-m', 'part-2-commit')
              const sha = await head(input.workspace_path)
              branchCommits.set('ticket-2', sha)
              return {
                ok: true,
                value: {
                  output: success('execute', { commit: sha, worktree_head: sha }) as never,
                  usage: ZERO_USAGE,
                },
              }
            }
            // delta-repair-r1：确认上下文收到 integration_conflict 事实 JSON 与提示段
            const hasSection = input.context.sections.some((s) => s.id === 'integration_conflict')
            const factsSection = input.context.sections.find((s) => s.id === 'facts')
            if (hasSection && factsSection?.content.includes('"integration_conflict"')) {
              sawIntegrationConflictContext = true
            }
            if (repairMode === 'drop_side') {
              const sha = await commitFile(
                input.workspace_path,
                'src/shared.txt',
                'FROM_P1\nONLY_ONE\n',
              )
              return {
                ok: true,
                value: {
                  output: success('execute', { commit: sha, worktree_head: sha }) as never,
                  usage: ZERO_USAGE,
                },
              }
            }
            if (repairMode === 'merge_ours') {
              await git(
                input.workspace_path,
                'merge',
                '--no-edit',
                '-s',
                'ours',
                'refs/keel/conflict-inputs/ticket-2',
              )
              const sha = await head(input.workspace_path)
              return {
                ok: true,
                value: {
                  output: success('execute', { commit: sha, worktree_head: sha }) as never,
                  usage: ZERO_USAGE,
                },
              }
            }
            // proper：合并两侧并发提交并合并前移基线（若已注入 merge_sync），同时在 src/shared.txt 保留双方需求
            try {
              await git(
                input.workspace_path,
                'merge',
                '--no-edit',
                'refs/keel/conflict-inputs/ticket-2',
              )
            } catch {
              // 解决内容冲突：保留 FROM_P1 与 FROM_P2
            }
            if (driftedBase !== null) {
              await git(input.workspace_path, 'fetch', '--no-tags', seeded.repo, driftedBase).catch(
                () => undefined,
              )
              const baseMerged = await git(
                input.workspace_path,
                'merge-base',
                '--is-ancestor',
                driftedBase,
                'HEAD',
              )
                .then(() => true)
                .catch(() => false)
              if (!baseMerged) {
                await git(input.workspace_path, 'merge', '--no-edit', driftedBase)
              }
            }
            await mkdir(join(input.workspace_path, 'src'), { recursive: true })
            await writeFile(join(input.workspace_path, 'src', 'shared.txt'), 'FROM_P1\nFROM_P2\n')
            await git(input.workspace_path, 'add', 'src/shared.txt')
            if ((await git(input.workspace_path, 'status', '--porcelain')).trim() !== '') {
              await git(
                input.workspace_path,
                'commit',
                '--no-edit',
                '-m',
                'fix(integration): merge both sides cleanly',
              )
            }
            const sha = await head(input.workspace_path)
            return {
              ok: true,
              value: {
                output: success('execute', { commit: sha, worktree_head: sha }) as never,
                usage: ZERO_USAGE,
              },
            }
          }
          const current = await head(input.workspace_path)
          if (input.stage === 'verify') {
            const snap = extractStageObligationSnapshot(input.context)
            return {
              ok: true,
              value: {
                output: success('verify', {
                  worktree_head: current,
                  checks: [
                    {
                      command: 'node -e "check-both"',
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
                          status: 'satisfied',
                          basis: `verified obligation ${o.obligation_id}`,
                          check_commands: ['node -e "check-both"'],
                        })),
                      }
                    : {}),
                }) as never,
                usage: ZERO_USAGE,
              },
            }
          }
          if (input.stage === 'review') {
            if (
              injectDriftOnDeltaReview &&
              driftedBase === null &&
              input.package.ticket.id.includes('DELTA')
            ) {
              injectDriftOnDeltaReview = false
              driftedBase = await commitFile(
                seeded.repo,
                'src/upstream_546.txt',
                'upstream main advance\n',
              )
              const deltaRow = (
                await asRole('keel_control', (c) =>
                  c.query<{ id: string }>(
                    `SELECT ticket_task_id AS id FROM managed_workflow_node WHERE workflow_id=$1 AND node_key='delta-repair-r1' ORDER BY graph_version DESC LIMIT 1`,
                    [wfId],
                  ),
                )
              ).rows[0]
              if (deltaRow?.id) {
                await asOwner((c) =>
                  c.query(
                    `UPDATE managed_ticket_task
                     SET handoff = COALESCE(handoff, '{}'::jsonb) || jsonb_build_object('merge_sync', jsonb_build_object('base_sha', $2::text, 'synced_head_sha', $3::text, 'conflict', false))
                     WHERE id=$1`,
                    [deltaRow.id, driftedBase, current],
                  ),
                )
              }
            }
            const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
            if (!digest.ok) throw new Error(digest.error.detail)
            const snap = extractStageObligationSnapshot(input.context)
            return {
              ok: true,
              value: {
                output: success('review', {
                  review: { reviewed_commit: current, diff_digest: digest.value, findings: [] },
                  ...(snap.obligations.length > 0
                    ? {
                        obligation_verifications: snap.obligations.map((o) => ({
                          obligation_id: o.obligation_id,
                          status: 'satisfied',
                          basis: `reviewed obligation ${o.obligation_id}`,
                        })),
                      }
                    : {}),
                }) as never,
                usage: ZERO_USAGE,
              },
            }
          }
          const branch = await git(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
          return {
            ok: true,
            value: {
              output: success('land', {
                land: {
                  branch,
                  commit: current,
                  action_intent: {
                    kind: 'push_and_pr',
                    remote: 'origin',
                    pr_title: '546',
                    pr_body: '546',
                  },
                },
              }) as never,
              usage: ZERO_USAGE,
            },
          }
        },
      }
      return obligationVerifyingWorker(ticketWorker, 'git status --porcelain')
    }

    // 1. 先运行到 delta-repair-r1 自动生成并物化（无需人工 workflow-retry）
    const untilDeltaMat = await tickUntil(
      wfId,
      makeConflictWorker(),
      (r) => r.action === 'materialized' && r.nodeKey === 'delta-repair-r1',
      25,
    )
    expect(untilDeltaMat.at(-1)?.status).toBe('READY')
    expect(untilDeltaMat.some((r) => r.status === 'PAUSED')).toBe(false)

    const p1Sha = branchCommits.get('ticket-1')!
    const p2Sha = branchCommits.get('ticket-2')!
    expect(p1Sha).toMatch(/^[a-f0-9]{40}$/)
    expect(p2Sha).toMatch(/^[a-f0-9]{40}$/)

    // 校验重复物化 / 重启幂等：仅有一张 delta-repair-r1 且 integration_conflict 与双侧本地 ref 已就绪
    const projMat = await getManagedWorkflowProjection(wfId)
    if (!projMat.ok) throw new Error(projMat.error.detail)
    const deltaNode = projMat.value.nodes.find((n) => n.node_key === 'delta-repair-r1')!
    expect(deltaNode.ticket_task_id).toBeTruthy()
    expect(projMat.value.nodes.filter((n) => n.node_key.startsWith('delta-repair-'))).toHaveLength(
      1,
    )
    const deltaTask = await asRole('keel_control', (c) =>
      c.query<{ id: string; handoff: unknown; worktree_path: string }>(
        'SELECT id, handoff, worktree_path FROM managed_ticket_task WHERE id=$1',
        [deltaNode.ticket_task_id],
      ),
    )
    const parsedConflict = integrationConflictForTask(deltaTask.rows[0]!.handoff)
    expect(parsedConflict).not.toBeNull()
    expect(parsedConflict?.conflict_files).toEqual(['src/shared.txt'])
    expect(parsedConflict?.inputs.map((i) => `${i.node_key}:${i.commit_sha}`)).toEqual([
      `ticket-1:${p1Sha}`,
      `ticket-2:${p2Sha}`,
    ])
    expect(
      (
        await git(
          deltaTask.rows[0]!.worktree_path,
          'rev-parse',
          'refs/keel/conflict-inputs/ticket-1',
        )
      ).trim(),
    ).toBe(p1Sha)
    expect(
      (
        await git(
          deltaTask.rows[0]!.worktree_path,
          'rev-parse',
          'refs/keel/conflict-inputs/ticket-2',
        )
      ).trim(),
    ).toBe(p2Sha)
    // 再次物化同一工作流无新节点产生（持锁重入或二次物化均幂等）
    const rematToken = randomUUID()
    await asOwner((c) =>
      c.query(
        `UPDATE managed_workflow SET status='RUNNING', lease_token=$2, lease_until=now() + interval '5 minutes' WHERE id=$1`,
        [wfId, rematToken],
      ),
    )
    const wfRunningProj = await getManagedWorkflowProjection(wfId)
    if (!wfRunningProj.ok) throw new Error(wfRunningProj.error.detail)
    const remat = await materializeOneNode(
      {
        workflow: wfRunningProj.value.workflow,
        token: rematToken,
        attempt: 1,
      },
      JSON.parse(JSON.stringify(fixtureRoutePackage({ completionTarget: 'branch_ready' }))),
    )
    expect(remat).toEqual({ ok: true, value: null })
    await asOwner((c) =>
      c.query(
        `UPDATE managed_workflow SET status='READY', lease_token=NULL, lease_until=NULL WHERE id=$1`,
        [wfId],
      ),
    )

    // 2. 反例 A：丢弃一侧提交未合并 ticket-2 -> execute 阶段门禁直接拒绝
    repairMode = 'drop_side'
    await tickManagedTicket(makeConflictWorker(), deltaNode.ticket_task_id!)
    expect(sawIntegrationConflictContext).toBe(true)
    const afterDrop = await asRole('keel_control', (c) =>
      c.query<{ status: string; last_error: string | null }>(
        'SELECT status, last_error FROM managed_ticket_task WHERE id=$1',
        [deltaNode.ticket_task_id],
      ),
    )
    expect(afterDrop.rows[0]?.status).toBe('PAUSED')
    expect(afterDrop.rows[0]?.last_error).toContain('未合入并行依赖节点 ticket-2')

    // 重置工作区到 clean prefix 后测试反例 B（-s ours）：祖先满足但丢失 FROM_P2 -> verify 独立行为断言失败
    await git(deltaTask.rows[0]!.worktree_path, 'reset', '--hard', parsedConflict!.base_commit)
    const resumedForOurs = await resumeManagedTicket(
      deltaNode.ticket_task_id!,
      new Date().toISOString(),
    )
    if (!resumedForOurs.ok) throw new Error(resumedForOurs.error.detail)
    repairMode = 'merge_ours'
    await tickManagedTicket(makeConflictWorker(), deltaNode.ticket_task_id!)
    const verifyOursStages = await asRole('keel_control', (c) =>
      c.query<{
        status: string
        error: string | null
        evidence: { project_verification?: { local?: { id: string; exit_code: number }[] } } | null
      }>(
        `SELECT status, error, evidence FROM managed_ticket_stage
         WHERE task_id=$1 AND stage='verify' ORDER BY attempt DESC, started_at DESC LIMIT 1`,
        [deltaNode.ticket_task_id],
      ),
    )
    expect(
      verifyOursStages.rows[0]?.evidence?.project_verification?.local?.find(
        (c) => c.id === 'preserve-p2',
      )?.exit_code,
    ).toBe(1)

    // 3. 正确解决冲突并通过旧基线 verify -> 在同轮 review 前触发基线前移 -> 拒绝旧基线结果并重验后收敛 DONE
    await asOwner((c) =>
      c.query(`UPDATE managed_ticket_task SET max_attempts=16 WHERE id=$1`, [
        deltaNode.ticket_task_id,
      ]),
    )
    repairMode = 'proper'
    injectDriftOnDeltaReview = true
    await tickManagedTicket(makeConflictWorker(), deltaNode.ticket_task_id!)
    expect(driftedBase).toMatch(/^[a-f0-9]{40}$/)
    const afterStaleReview = await asRole('keel_control', (c) =>
      c.query<{ status: string; last_error: string | null }>(
        'SELECT status, last_error FROM managed_ticket_task WHERE id=$1',
        [deltaNode.ticket_task_id],
      ),
    )
    expect(afterStaleReview.rows[0]?.status).toBe('PAUSED')
    expect(afterStaleReview.rows[0]?.last_error).toContain('STALE_EVIDENCE')

    // 让 delta-repair-r1 通过正规恢复入口继续 execute（在已有冲突解基础上 merge 最新 B1）-> verify -> review -> root -> DONE
    await asOwner((c) =>
      c.query(`UPDATE managed_ticket_task SET max_attempts=16 WHERE id=$1`, [
        deltaNode.ticket_task_id,
      ]),
    )
    const resumedAfterDrift = await resumeManagedTicket(
      deltaNode.ticket_task_id!,
      new Date().toISOString(),
    )
    if (!resumedAfterDrift.ok) throw new Error(resumedAfterDrift.error.detail)
    await asOwner((c) =>
      c.query(`UPDATE managed_ticket_task SET current_stage='execute' WHERE id=$1`, [
        deltaNode.ticket_task_id,
      ]),
    )
    const converged = await tickUntil(wfId, makeConflictWorker(), (r) => r.status === 'DONE', 25)
    const endProj = await getManagedWorkflowProjection(wfId)
    if (!endProj.ok) throw new Error(endProj.error.detail)
    if (converged.at(-1)?.status !== 'DONE') {
      throw new Error(
        `#546 convergence failed: status=${endProj.value.workflow.status} last_error=${endProj.value.workflow.last_error} node=${JSON.stringify(endProj.value.nodes.map((n) => [n.node_key, n.status, n.last_error]))}`,
      )
    }
    expect(converged.at(-1)?.status).toBe('DONE')
    expect(endProj.value.nodes.find((n) => n.node_key === 'ticket-1')?.status).toBe('ARCHIVED')
    expect(endProj.value.nodes.find((n) => n.node_key === 'ticket-2')?.status).toBe('ARCHIVED')
    expect(endProj.value.nodes.find((n) => n.node_key === 'delta-repair-r1')?.status).toBe(
      'ARCHIVED',
    )

    const passedEventRow = (
      await asRole('keel_control', (c) =>
        c.query<{ payload: unknown }>(
          `SELECT payload FROM managed_workflow_event
           WHERE workflow_id=$1 AND type='ManagedWorkflowRootVerificationPassed'
           ORDER BY seq DESC LIMIT 1`,
          [wfId],
        ),
      )
    ).rows[0]
    expect(passedEventRow).toBeDefined()
    const report = passedEventRow?.payload as {
      baseline_commit?: string
      integrated_commit?: string
      input_commits?: { node_key: string; commit_sha: string }[]
    }
    expect(report.baseline_commit).toBe(endProj.value.workflow.baseline_commit)
    const reviewStageEv = await asRole('keel_control', (c) =>
      c.query<{
        evidence: { conflict_resolution_provenance?: { synced_base_commit?: string } } | null
      }>(
        `SELECT evidence FROM managed_ticket_stage
         WHERE task_id=$1 AND stage='review' AND status='SUCCEEDED'
         ORDER BY attempt DESC LIMIT 1`,
        [deltaNode.ticket_task_id],
      ),
    )
    expect(
      reviewStageEv.rows[0]?.evidence?.conflict_resolution_provenance?.synced_base_commit,
    ).toBe(driftedBase!)
    expect(report.input_commits).toEqual(
      expect.arrayContaining([
        { node_key: 'ticket-1', commit_sha: p1Sha },
        { node_key: 'ticket-2', commit_sha: p2Sha },
      ]),
    )
    const finalWorktree = endProj.value.nodes.find(
      (n) => n.node_key === 'delta-repair-r1',
    )?.worktree_path
    expect(finalWorktree).toBeTruthy()
    expect(await head(finalWorktree!)).toBe(report.integrated_commit)
  })

  it('#546 冲突保护矩阵：同指纹无进展切换处置、越界冲突拒绝、缺失对象分离以及取消收敛', async () => {
    // 1. 缺失对象 vs 内容冲突分离
    const tmpRepo = await mkdtemp(join(tmpdir(), 'keel-546-matrix-'))
    await run('git', ['init', '-b', 'main', tmpRepo])
    await git(tmpRepo, 'config', 'user.name', 'Keel Test')
    await git(tmpRepo, 'config', 'user.email', 'keel@example.test')
    const baseSha = await commitFile(tmpRepo, 'src/a.txt', 'base\n')
    const fakeMissingSha = 'f'.repeat(40)
    const missingRes = await probeAndIntegrateDependencyCommits(tmpRepo, [
      { key: 'p1', commit: baseSha, sourcePath: tmpRepo },
      { key: 'p2', commit: fakeMissingSha, sourcePath: tmpRepo },
    ])
    expect(missingRes.ok).toBe(false)
    if (!missingRes.ok) {
      expect(missingRes.error.kind).toBe('WORKSPACE_ERROR')
      expect(missingRes.error.detail).toContain('DEPENDENCY_OBJECT_MISSING')
    }
    await rm(tmpRepo, { recursive: true, force: true })

    // 2. 同指纹无进展切换处置（不再重复生成第 2 轮冲突修复）+ 越界冲突拒绝 + 取消收敛
    const plan = fixtureRoutePlan('M', 2)
    const parallelPlan: JstackRoutePlan = {
      ...plan,
      tickets: plan.tickets.map((t) => ({
        ...t,
        depends_on: [],
        scope_paths: ['src'],
        acceptance: [`实现 ${t.key}`],
      })),
    }
    const seeded = await seedWorkflow(parallelPlan, { completionTarget: 'branch_ready' })
    const p1SharedWorker = workerWith(async (input) => {
      if (input.stage === 'execute') {
        const isFirst = input.package.ticket.id === parallelPlan.tickets[0]!.ticket_id
        const commit = await commitFile(
          input.workspace_path,
          'src/shared.txt',
          isFirst ? 'SIDE_A\n' : 'SIDE_B\n',
        )
        return success('execute', { commit, worktree_head: commit })
      }
      const current = await head(input.workspace_path)
      if (input.stage === 'verify') {
        return success('verify', {
          worktree_head: current,
          checks: [
            {
              command: 'git status --porcelain',
              exit_code: 0,
              passed: true,
              output_digest: sha256Text('clean'),
              output_excerpt: 'clean',
            },
          ],
        })
      }
      if (input.stage === 'review') {
        const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
        if (!digest.ok) throw new Error(digest.error.detail)
        return success('review', {
          review: { reviewed_commit: current, diff_digest: digest.value, findings: [] },
        })
      }
      const branch = await git(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
      return success('land', {
        land: {
          branch,
          commit: current,
          action_intent: { kind: 'push_and_pr', remote: 'origin', pr_title: 'x', pr_body: 'x' },
        },
      })
    })
    // 运行到 delta-repair-r1 物化前停下或物化后测试取消 & 越界
    const matTrace = await tickUntil(
      seeded.workflowId,
      obligationVerifyingWorker(p1SharedWorker),
      (r) => r.action === 'materialized' && r.nodeKey === 'delta-repair-r1',
      25,
    )
    expect(matTrace.at(-1)?.status).toBe('READY')

    // 测试重复同一冲突指纹触发 INTEGRATION_CONFLICT_NO_PROGRESS 阻断（禁止反复派单空转）
    const projNow = await getManagedWorkflowProjection(seeded.workflowId)
    if (!projNow.ok) throw new Error(projNow.error.detail)
    const leaf1 = projNow.value.nodes.find((n) => n.node_key === 'ticket-1')!
    const leaf2 = projNow.value.nodes.find((n) => n.node_key === 'ticket-2')!
    const pkgObj = JSON.parse(
      JSON.stringify(fixtureRoutePackage({ completionTarget: 'branch_ready' })),
    )
    const leaseToken546 = randomUUID()
    const probeSecond = await asOwnerTx(async (c) => {
      const claimRes = await c.query(
        `UPDATE managed_workflow SET status='RUNNING', lease_token=$2, lease_until=now() + interval '5 minutes' WHERE id=$1 RETURNING *`,
        [seeded.workflowId, leaseToken546],
      )
      return claimRes.rows[0]
    })
    expect(probeSecond).toBeDefined()
    // 构造仅有相同冲突两叶且已生成过一次相同 fingerprint 的归档快照测试 no-progress 切换
    await asOwner(async (c) => {
      await c.query(
        `DELETE FROM managed_workflow_node WHERE workflow_id=$1 AND graph_version=$2 AND node_key='delta-repair-r1'`,
        [seeded.workflowId, projNow.value.workflow.current_graph_version],
      )
    })
    const latestWf = await getManagedWorkflowProjection(seeded.workflowId)
    if (!latestWf.ok) throw new Error(latestWf.error.detail)
    const noProgRoot = await reconcileWorkflowRootDelivery(
      { workflow: latestWf.value.workflow, token: leaseToken546, attempt: 1 },
      pkgObj,
    )
    expect(noProgRoot.ok).toBe(true)
    if (noProgRoot.ok) {
      expect(noProgRoot.value.kind).toBe('blocked')
      if (noProgRoot.value.kind === 'blocked') {
        expect(noProgRoot.value.code).toBe('INTEGRATION_CONFLICT_NO_PROGRESS')
      }
    }

    // 取消冲突修复工作流收敛到 CANCELLED
    const seededCancel = await seedWorkflow(parallelPlan, { completionTarget: 'branch_ready' })
    await tickUntil(
      seededCancel.workflowId,
      obligationVerifyingWorker(p1SharedWorker),
      (r) => r.action === 'materialized' && r.nodeKey === 'delta-repair-r1',
      25,
    )
    const cancelProj = await getManagedWorkflowProjection(seededCancel.workflowId)
    if (!cancelProj.ok) throw new Error(cancelProj.error.detail)
    const canceled = await cancelManagedWorkflow(
      seededCancel.workflowId,
      cancelProj.value.workflow.current_graph_version,
      'stop 546',
      new Date().toISOString(),
    )
    if (!canceled.ok) throw new Error(canceled.error.detail)
    expect(canceled.value.status).toBe('CANCELLED')

    // 3. 冲突越界拒绝：scope_paths 校验拦截非授权目录，且受保护路径拦截碰撞到受保护文件
    const oosScopeRes = validateConflictRepairScope(['outside/shared.txt'], ['src'], ['src'])
    expect(oosScopeRes.ok).toBe(false)
    if (!oosScopeRes.ok) {
      expect(oosScopeRes.error.kind).toBe('PERMISSION_DENIED')
      expect(oosScopeRes.error.detail).toContain('DEPENDENCY_CONFLICT_OUT_OF_SCOPE')
    }
    const seededOos = await seedWorkflow(parallelPlan, { completionTarget: 'branch_ready' })
    await tickUntil(
      seededOos.workflowId,
      obligationVerifyingWorker(p1SharedWorker),
      (r) => r.action === 'planned' && r.nodeKey === 'delta-repair-r1',
      25,
    )
    await asOwner((c) =>
      c.query('UPDATE repo SET protected_paths=$2::jsonb WHERE id=$1', [
        seededOos.repoId,
        JSON.stringify(['src/shared.txt']),
      ]),
    )
    const oosTick = await tickUntil(
      seededOos.workflowId,
      obligationVerifyingWorker(p1SharedWorker),
      (r) => r.status === 'PAUSED' || r.status === 'DONE',
      10,
    )
    expect(oosTick.at(-1)?.status).toBe('PAUSED')
    const oosProj = await getManagedWorkflowProjection(seededOos.workflowId)
    if (!oosProj.ok) throw new Error(oosProj.error.detail)
    expect(oosProj.value.workflow.status).toBe('PAUSED')
    expect(oosProj.value.workflow.last_error).toContain('DEPENDENCY_CONFLICT_OUT_OF_SCOPE')
    expect(leaf1.node_key).toBe('ticket-1')
    expect(leaf2.node_key).toBe('ticket-2')
  })

  it('#547 / #556 根验证结构化分类：同文案按暂障退避自动重观测、真实缺陷派修与撤销授权阻断分流', async () => {
    const SHARED_PROSE = 'external root verification service returned anomalous payload'
    const basePlan = fixtureRoutePlan('S', 1)
    const t0 = '2026-12-10T10:00:00.000Z'
    const tBeforeBackoff = '2026-12-10T10:00:03.000Z'
    const tAfterBackoff = '2026-12-10T10:00:06.000Z'

    // 路径 1：HARNESS_UNAVAILABLE（retryable transient）-> 退避暂停 -> 普通 non-inline serve 到期自动重观测收敛 DONE（0 额外修复票）
    const seededTransient = await seedWorkflow(basePlan, {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5471',
    })
    let transientHealthy = false
    const transientWorker: ManagedWorkflowWorker = {
      ...obligationVerifyingWorker(happyWorker()),
      verifyRootIntegration: async () =>
        transientHealthy ? ok(undefined) : err(makeError('HARNESS_UNAVAILABLE', SHARED_PROSE)),
    }
    const deferredTicks = await tickUntil(
      seededTransient.workflowId,
      transientWorker,
      (r) => r.status === 'PAUSED' && r.action === 'root_verify_backoff',
      20,
      { now: t0 },
    )
    expect(deferredTicks.at(-1)).toMatchObject({
      workflowId: seededTransient.workflowId,
      status: 'PAUSED',
      action: 'root_verify_backoff',
    })

    const projDeferred = await getManagedWorkflowProjection(seededTransient.workflowId)
    if (!projDeferred.ok) throw new Error(projDeferred.error.detail)
    expect(projDeferred.value.nodes).toHaveLength(1)
    expect(projDeferred.value.workflow.last_error).toContain('ROOT_VERIFY_TRANSIENT:')
    expect(projDeferred.value.rootVerification).toMatchObject({
      status: 'DEFERRED',
      failure_class: 'transient_infra',
      responsibility: 'service',
    })

    const inspectDeferred = await inspectWork(`workflow:${seededTransient.workflowId}`)
    expect(inspectDeferred.ok).toBe(true)
    if (
      inspectDeferred.ok &&
      'managed' in inspectDeferred.value &&
      inspectDeferred.value.kind === 'workflow' &&
      'root_verification' in inspectDeferred.value.managed.evidence
    ) {
      expect(inspectDeferred.value.managed.evidence.root_verification).toMatchObject({
        status: 'DEFERRED',
        failure_code: 'ROOT_VERIFY_TRANSIENT',
        failure_class: 'transient_infra',
        responsibility: 'service',
      })
      expect(inspectDeferred.value.managed.evidence.root_verification?.next_retry_at).toBeTruthy()
    } else {
      throw new Error('expected inspectWork workflow result with root_verification')
    }

    // 退避窗内普通 non-inline serve tick 返回 null（不提前重跑也不多开修复票）
    const beforeDue = await tickManagedWorkflow(transientWorker, undefined, {
      inlineTicket: false,
      now: tBeforeBackoff,
    })
    expect(beforeDue).toEqual(ok(null))

    // 暂障恢复且退避到期后，普通 non-inline serve tick 自动认领并重验通过 -> DONE
    transientHealthy = true
    const afterDue = await tickManagedWorkflow(transientWorker, undefined, {
      inlineTicket: false,
      now: tAfterBackoff,
    })
    expect(afterDue).toMatchObject({
      ok: true,
      value: { workflowId: seededTransient.workflowId, status: 'DONE' },
    })
    const projDoneTransient = await getManagedWorkflowProjection(seededTransient.workflowId)
    if (!projDoneTransient.ok) throw new Error(projDoneTransient.error.detail)
    expect(projDoneTransient.value.nodes).toHaveLength(1)

    // 路径 2：同错误文案 + STAGE_GATE_FAILED -> 真实代码缺陷派生 delta-repair-r1 -> DONE
    const seededDefect = await seedWorkflow(basePlan, {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5472',
    })
    let defectFixed = false
    let defectHookCalls = 0
    const defectWorker: ManagedWorkflowWorker = {
      ...obligationVerifyingWorker(happyWorker()),
      verifyRootIntegration: async () => {
        defectHookCalls += 1
        if (defectHookCalls === 1 || !defectFixed) {
          defectFixed = true
          return err(makeError('STAGE_GATE_FAILED', SHARED_PROSE))
        }
        return ok(undefined)
      },
    }
    const defectTrace = await tickUntil(
      seededDefect.workflowId,
      defectWorker,
      (r) => r.status === 'DONE',
      25,
      { now: t0 },
    )
    expect(defectTrace.at(-1)?.status).toBe('DONE')
    const projDefect = await getManagedWorkflowProjection(seededDefect.workflowId)
    if (!projDefect.ok) throw new Error(projDefect.error.detail)
    expect(projDefect.value.nodes.map((n) => n.node_key).sort()).toEqual([
      'delta-repair-r1',
      'ticket-1',
    ])
    expect(projDefect.value.rootVerification?.status).toBe('PASSED')

    // 路径 3：同错误文案 + 委托策略已撤销 -> 立即阻断 AUTH_BLOCKED（0 退避/0 修复票），重建策略后可 retry 收敛
    const seededRevoked = await seedWorkflow(basePlan, {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5473',
    })
    const initialPolicy = fixtureDeliveryPolicy(seededRevoked.repoId)
    expect(await recordDelegationPolicy(initialPolicy)).toMatchObject({ ok: true })
    expect(
      await revokeDelegationPolicy(initialPolicy.id, 'owner', 'revoke for 547 auth test', t0),
    ).toMatchObject({ ok: true })

    let allowAuthRetryPass = false
    const authBlockedWorker: ManagedWorkflowWorker = {
      ...obligationVerifyingWorker(happyWorker()),
      verifyRootIntegration: async () =>
        allowAuthRetryPass ? ok(undefined) : err(makeError('STAGE_GATE_FAILED', SHARED_PROSE)),
    }
    const authPausedTrace = await tickUntil(
      seededRevoked.workflowId,
      authBlockedWorker,
      (r) => r.status === 'PAUSED',
      20,
      { now: t0 },
    )
    expect(authPausedTrace.at(-1)?.status).toBe('PAUSED')
    const projAuthPaused = await getManagedWorkflowProjection(seededRevoked.workflowId)
    if (!projAuthPaused.ok) throw new Error(projAuthPaused.error.detail)
    expect(projAuthPaused.value.workflow.last_error).toContain('AUTH_BLOCKED:')
    expect(projAuthPaused.value.nodes).toHaveLength(1)
    expect(projAuthPaused.value.rootVerification).toMatchObject({
      status: 'FAILED',
      failure_code: 'AUTH_BLOCKED',
      failure_class: 'auth_blocked',
      responsibility: 'owner',
    })

    // 策略未恢复前禁止显式 retry
    expect(
      await retryManagedWorkflow(seededRevoked.workflowId, undefined, { now: tAfterBackoff }),
    ).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT' },
    })

    // 重新授权后显式 retry 仅重验根门并收敛 DONE
    const replacementPolicy: DelegationPolicyVersion = {
      ...fixtureDeliveryPolicy(seededRevoked.repoId),
      id: randomUUID(),
      policy_id: 'fixture-delivery-renewed',
      version: 1,
      valid_from: tAfterBackoff,
      approved_at: tAfterBackoff,
      created_at: tAfterBackoff,
    }
    expect(await recordDelegationPolicy(replacementPolicy)).toMatchObject({ ok: true })
    allowAuthRetryPass = true
    expect(
      await retryManagedWorkflow(seededRevoked.workflowId, undefined, { now: tAfterBackoff }),
    ).toMatchObject({
      ok: true,
      value: { workflowId: seededRevoked.workflowId, status: 'READY', retriedNodes: [] },
    })
    const authDoneTick = await tickManagedWorkflow(authBlockedWorker, undefined, {
      inlineTicket: false,
      now: tAfterBackoff,
    })
    expect(authDoneTick).toMatchObject({
      ok: true,
      value: { workflowId: seededRevoked.workflowId, status: 'DONE' },
    })
  })

  it('#547 真实缺陷第 4 次仍有进展继续派修 vs 重复无进展由天问切换策略与安全终止', async () => {
    const basePlan = fixtureRoutePlan('S', 1)
    const now = '2026-12-10T11:00:00.000Z'

    // 路径 A：high_autonomy 连续 4 次不同故障（每轮有新进展），第 5 次通过 -> 成功派生 delta-repair-r4 并收敛 DONE
    const seededProgress = await seedWorkflow(basePlan, {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5474',
    })
    await asOwner((c) =>
      c.query(`UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1`, [
        seededProgress.repoId,
      ]),
    )
    const haPolA = await publishHighAutonomyPolicy({
      projectId: seededProgress.repoId,
      owner: 'owner-547',
      now,
      maxAttempts: 40,
    })
    if (!haPolA.ok) throw new Error(haPolA.error.detail)

    let progressAttempt = 0
    const progressWorker: ManagedWorkflowWorker = {
      ...obligationVerifyingWorker(happyWorker()),
      verifyRootIntegration: async () => {
        progressAttempt += 1
        if (progressAttempt <= 4) {
          return err(
            makeError('STAGE_GATE_FAILED', `distinct regression defect phase-${progressAttempt}`),
          )
        }
        return ok(undefined)
      },
    }
    const progressTrace = await tickUntil(
      seededProgress.workflowId,
      progressWorker,
      (r) => r.status === 'DONE',
      60,
      { now },
    )
    const projProgress = await getManagedWorkflowProjection(seededProgress.workflowId)
    if (!projProgress.ok) throw new Error(projProgress.error.detail)
    if (progressTrace.at(-1)?.status !== 'DONE') {
      throw new Error(
        `progressTrace ended at ${progressTrace.at(-1)?.status} (${progressTrace.at(-1)?.action}): last_error=${projProgress.value.workflow.last_error} root=${JSON.stringify(projProgress.value.rootVerification)}`,
      )
    }
    expect(progressTrace.at(-1)?.status).toBe('DONE')
    expect(projProgress.value.nodes.map((n) => n.node_key).sort()).toEqual([
      'delta-repair-r1',
      'delta-repair-r2',
      'delta-repair-r3',
      'delta-repair-r4',
      'ticket-1',
    ])
    expect(projProgress.value.rootVerification?.status).toBe('PASSED')

    // 路径 B1：重复无进展直接收敛 ROOT_VERIFY_NO_PROGRESS -> 天问切换策略 guided_repair -> 指导 r2 收敛 DONE
    const seededNoProg = await seedWorkflow(basePlan, {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5475',
    })
    await asOwner((c) =>
      c.query(`UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1`, [seededNoProg.repoId]),
    )
    const haPolB = await publishHighAutonomyPolicy({
      projectId: seededNoProg.repoId,
      owner: 'owner-547',
      now,
      maxAttempts: 40,
    })
    if (!haPolB.ok) throw new Error(haPolB.error.detail)

    let guidedFixed = false
    let noProgVerifyCalls = 0
    let seenGuidancePrompt = false
    const guidedBase = obligationVerifyingWorker(happyWorker())
    const noProgWorker: ManagedWorkflowWorker = {
      ...guidedBase,
      run: async (input) => {
        if (input.package.ticket.id.includes('DELTA-2')) {
          seenGuidancePrompt =
            input.package.ticket.description?.includes('修正集成导出签名') === true
          guidedFixed = true
        }
        return guidedBase.run(input)
      },
      verifyRootIntegration: async () => {
        noProgVerifyCalls += 1
        if (guidedFixed) return ok(undefined)
        return err(makeError('STAGE_GATE_FAILED', 'persistent identical root defect'))
      },
    }
    const noProgTrace = await tickUntil(
      seededNoProg.workflowId,
      noProgWorker,
      (r) => r.status === 'PAUSED',
      25,
      { now },
    )
    expect(noProgTrace.at(-1)?.status).toBe('PAUSED')
    const projNoProg = await getManagedWorkflowProjection(seededNoProg.workflowId)
    if (!projNoProg.ok) throw new Error(projNoProg.error.detail)
    expect(noProgVerifyCalls).toBe(2)
    expect(projNoProg.value.workflow.last_error).toContain('ROOT_VERIFY_NO_PROGRESS:')
    expect(projNoProg.value.nodes.map((n) => n.node_key).sort()).toEqual([
      'delta-repair-r1',
      'ticket-1',
    ])
    expect(projNoProg.value.rootVerification).toMatchObject({
      status: 'FAILED',
      failure_code: 'ROOT_VERIFY_NO_PROGRESS',
      used_repair_rounds: 1,
      responsibility: 'tianwen_supervisor',
    })

    const decideGuided: NonNullable<
      Parameters<typeof tickTianwenSupervisor>[0]['decide']
    > = async () => ({
      ok: true,
      value: {
        usage: ZERO_USAGE,
        output: {
          recommendation: 'approve',
          operator_summary: '改用天问指导策略重新生成 delta repair 修复根本缺陷',
          rationale: '连续两次同一报错无新进展，切换 guided_repair 明确修复目标',
          basis_refs: [
            { kind: 'delegation_policy', id: haPolB.value.id, version: haPolB.value.version },
          ],
          assumptions: ['在限定 scope 内执行最小指导修复'],
          alternatives: ['直接失败退出'],
          unresolved_conflicts: [],
          missing_authority: [],
          validation_plan: '重新运行根集成验证',
          rollback_plan: '保留原已归档提交',
          supervision_plan: {
            fault_class: 'repeated_ci_failure',
            root_cause_code: 'root.verify.no_progress',
            diagnosis: 'r1 未消除同一根级断言失败，需要定向修复指令',
            recommended_action: 'rework',
            guidance: '修正集成导出签名后再触发根验证',
            expected_effect: '生成 delta-repair-r2 并通过根验证',
            rescue_budget: { max_rescue_attempts: 2, max_extra_stage_attempts: 1 },
            rollback_method: '保留 baseline_commit',
          },
        } satisfies TianwenDecision,
      },
    })
    const supGuided = await tickTianwenSupervisor(
      { decide: decideGuided },
      { repoId: seededNoProg.repoId },
    )
    expect(supGuided).toMatchObject({
      ok: true,
      value: {
        kind: 'rescued',
        workflowId: seededNoProg.workflowId,
        status: 'READY',
        action: 'root_strategy_guided_repair',
      },
    })
    const guidedDone = await tickUntil(
      seededNoProg.workflowId,
      noProgWorker,
      (r) => r.status === 'DONE',
      25,
      { now },
    )
    expect(guidedDone.at(-1)?.status).toBe('DONE')
    expect(seenGuidancePrompt).toBe(true)

    // 路径 B2：不可解故障由天问判定 reject/terminate_failed -> 干净收敛 FAILED（MW-035），绝不误报 DONE
    const seededUnrecoverable = await seedWorkflow(basePlan, {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5476',
    })
    await asOwner((c) =>
      c.query(`UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1`, [
        seededUnrecoverable.repoId,
      ]),
    )
    const haPolC = await publishHighAutonomyPolicy({
      projectId: seededUnrecoverable.repoId,
      owner: 'owner-547',
      now,
      maxAttempts: 40,
    })
    if (!haPolC.ok) throw new Error(haPolC.error.detail)
    const unrecWorker: ManagedWorkflowWorker = {
      ...obligationVerifyingWorker(happyWorker()),
      verifyRootIntegration: async () =>
        err(makeError('STAGE_GATE_FAILED', 'unsolvable external contract mismatch')),
    }
    await tickUntil(seededUnrecoverable.workflowId, unrecWorker, (r) => r.status === 'PAUSED', 25, {
      now,
    })
    const decideReject: NonNullable<
      Parameters<typeof tickTianwenSupervisor>[0]['decide']
    > = async () => ({
      ok: true,
      value: {
        usage: ZERO_USAGE,
        output: {
          recommendation: 'reject',
          operator_summary: '确认底层依赖契约不可解，干净终止',
          rationale: '无可行修复路径，终止避免空转消耗预算',
          basis_refs: [
            { kind: 'delegation_policy', id: haPolC.value.id, version: haPolC.value.version },
          ],
          assumptions: ['外部契约无法由本仓单方面满足'],
          alternatives: ['升级人工确认'],
          unresolved_conflicts: [],
          missing_authority: [],
          validation_plan: '终止并记录原因',
          rollback_plan: '无远端变更需回滚',
          supervision_plan: {
            fault_class: 'repeated_ci_failure',
            root_cause_code: 'root.verify.unresolvable',
            diagnosis: '重复无进展且无替代修复方向',
            recommended_action: 'terminate_failed',
            guidance: '安全终结为 FAILED',
            expected_effect: '收敛为终态 FAILED',
            rescue_budget: { max_rescue_attempts: 1, max_extra_stage_attempts: 0 },
            rollback_method: '保留现状',
          },
        } satisfies TianwenDecision,
      },
    })
    const supFailed = await tickTianwenSupervisor(
      { decide: decideReject },
      { repoId: seededUnrecoverable.repoId },
    )
    expect(supFailed).toMatchObject({
      ok: true,
      value: {
        kind: 'escalated',
        workflowId: seededUnrecoverable.workflowId,
        status: 'FAILED',
        action: 'root_strategy_terminate_failed',
      },
    })
    const projFailed = await getManagedWorkflowProjection(seededUnrecoverable.workflowId)
    if (!projFailed.ok) throw new Error(projFailed.error.detail)
    expect(projFailed.value.workflow.status).toBe('FAILED')
  }, 60_000)

  it('#594 根诊断冷却到期不饿死独立根，保留 #589/#593 决策基线', async () => {
    const now = '2026-12-10T11:00:00.000Z'
    const prepare = async (externalIssue: string) => {
      const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), {
        completionTarget: 'branch_ready',
        externalIssue,
      })
      await asOwner((c) =>
        c.query("UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1", [seeded.repoId]),
      )
      const policy = await publishHighAutonomyPolicy({
        projectId: seeded.repoId,
        owner: 'synthetic-owner',
        now,
        maxAttempts: 40,
      })
      if (!policy.ok) throw new Error(policy.error.detail)
      const base = obligationVerifyingWorker(happyWorker())
      let repaired = false
      const worker: ManagedWorkflowWorker = {
        ...base,
        async run(input) {
          if (input.package.ticket.id.includes('DELTA-2')) repaired = true
          return base.run(input)
        },
        verifyRootIntegration: async () =>
          repaired
            ? ok(undefined)
            : err(makeError('STAGE_GATE_FAILED', 'fixture identical root fault')),
      }
      await tickUntil(seeded.workflowId, worker, (r) => r.status === 'PAUSED', 25, { now })
      const p = await getManagedWorkflowProjection(seeded.workflowId)
      if (!p.ok) throw new Error(p.error.detail)
      expect(p.value.workflow.last_error).toContain('ROOT_VERIFY_NO_PROGRESS:')
      expect(p.value.nodes.every(({ status }) => status === 'ARCHIVED')).toBe(true)
      return { ...seeded, policy: policy.value, worker }
    }

    const older = await prepare('acme/widget#8201')
    const younger = await prepare('acme/widget#8202')
    const retime = async (id: string, when: string) =>
      asOwner((c) => c.query('UPDATE managed_workflow SET updated_at=$2 WHERE id=$1', [id, when]))
    await retime(older.workflowId, '2026-12-10T10:59:50.000Z')
    await retime(younger.workflowId, '2026-12-10T10:59:55.000Z')

    let tickTime = now
    const offered: string[] = []
    const decide: NonNullable<Parameters<typeof tickTianwenSupervisor>[0]['decide']> = async (
      input,
    ) => {
      const data = input.context.sections.find(({ id }) => id === 'root_verification_stall')
      const { workflow_id: id } = JSON.parse(data?.content ?? '{}') as { workflow_id?: string }
      if (!id) throw new Error('wrong root context')
      offered.push(id)
      if (id === older.workflowId) {
        // 诊断已经开始两分钟后才报错；截止应从故障确认时刻起算。
        tickTime = new Date(Date.parse(tickTime) + 120_000).toISOString()
        return {
          ok: false,
          error: makeError('HARNESS_UNAVAILABLE', 'synthetic failed diagnosis of first root'),
          usage: ZERO_USAGE,
        }
      }
      if (id !== younger.workflowId) throw new Error('unexpected eligible workflow')
      return {
        ok: true,
        value: {
          usage: ZERO_USAGE,
          output: {
            recommendation: 'approve',
            operator_summary: 'guided repair for an independent eligible root',
            rationale: 'same isolated retry conditions',
            basis_refs: [
              { kind: 'delegation_policy', id: younger.policy.id, version: younger.policy.version },
            ],
            assumptions: ['within existing project scope'],
            alternatives: ['wait'],
            unresolved_conflicts: [],
            missing_authority: [],
            validation_plan: 'new delta runs and independently verifies the root',
            rollback_plan: 'retain accepted previous objects',
            supervision_plan: {
              fault_class: 'repeated_ci_failure',
              root_cause_code: 'root.verify.synthetic.no_progress',
              diagnosis: 'synthetic correctable defect',
              recommended_action: 'rework',
              guidance: 'repair isolated root',
              expected_effect: 'generate delta and pass root gate',
              rescue_budget: { max_rescue_attempts: 2, max_extra_stage_attempts: 1 },
              rollback_method: 'retain baseline',
            },
          } satisfies TianwenDecision,
        },
      }
    }
    const fetchPause = (id: string) =>
      asOwner((c) =>
        c.query<{
          status: string
          updated_at: Date
          next_retry_at: string | null
          recent: string
        }>(
          `SELECT status,updated_at,to_jsonb(w)->>'next_retry_at' AS next_retry_at,
       (SELECT count(*) FROM managed_workflow_event e WHERE e.workflow_id=w.id)::text AS recent
       FROM managed_workflow w WHERE id=$1`,
          [id],
        ),
      )
    const readCooldown = () =>
      asOwner((c) =>
        c.query<{ next_retry_at: string; error_kind: string }>(
          `SELECT payload->>'next_retry_at' AS next_retry_at, payload->>'error_kind' AS error_kind
           FROM managed_workflow_event
           WHERE workflow_id=$1 AND type='ManagedWorkflowRootDiagnosisDeferred' ORDER BY seq ASC`,
          [older.workflowId],
        ),
      )
    const before = (await fetchPause(older.workflowId)).rows[0]
    expect(before).toBeDefined()
    const first = await tickTianwenSupervisor({ decide, now: () => tickTime })
    expect(first).toMatchObject({
      ok: true,
      value: {
        kind: 'cooldown',
        workflowId: older.workflowId,
        status: 'PAUSED',
        action: 'root_strategy_decide_failed',
      },
    })
    const due = '2026-12-10T11:02:15.000Z'
    expect((await readCooldown()).rows).toEqual([
      { next_retry_at: due, error_kind: 'HARNESS_UNAVAILABLE' },
    ])
    const cooled = (await fetchPause(older.workflowId)).rows[0]
    expect(cooled?.status).toBe('PAUSED')
    expect(cooled?.updated_at).toEqual(before?.updated_at)

    // 重开池并用同一事实库消费，断言不依赖服务内存或手改排序。
    await closePool()
    tickTime = new Date(Date.parse(due) - 1).toISOString()
    expect(
      await tickTianwenSupervisor({ decide, now: () => tickTime }, { repoId: older.repoId }),
    ).toEqual({ ok: true, value: null })
    expect(offered).toEqual([older.workflowId])
    expect((await readCooldown()).rowCount).toBe(1)

    // 无全局 tick 落在冷却期内，到期的老根也不能抢在一直等待的独立根前面。
    tickTime = due
    const independent = await tickTianwenSupervisor({ decide, now: () => tickTime })
    expect(independent).toMatchObject({
      ok: true,
      value: { kind: 'rescued', workflowId: younger.workflowId, status: 'READY' },
    })
    expect(offered).toEqual([older.workflowId, younger.workflowId])
    expect((await readCooldown()).rowCount).toBe(1)
    const done = await tickUntil(
      younger.workflowId,
      younger.worker,
      (r) => r.status === 'DONE',
      25,
      { now: tickTime },
    )
    expect(done.at(-1)?.status).toBe('DONE')
    console.log(
      JSON.stringify({
        fixture: 'root-diagnosis-durable-cooldown-isolated-v2',
        due,
        cooling_root_skipped_after_reconnect: true,
        earlier_root_cooldown_receipts: 1,
        sibling_done_on_first_global_tick_at_expiry: true,
      }),
    )
    // 对同一个实际归档根回放三个输出；每次在真实 PG 事务内观测，随后回滚至同一输入。
    await asOwner((c) =>
      c.query("UPDATE repo SET issue_writeback='comment' WHERE id=$1", [older.repoId]),
    )
    const frozen = (await fetchPause(older.workflowId)).rows[0]
    const rootChoice = {
      kind: 'business_tradeoff',
      question: '已发布的报表消费者要兼容原 CSV，还是统一迁移 JSON？',
      options: ['保留原 CSV 兼容', '协调下游后迁移 JSON'],
      why_owner_needed: '夹具明确保留该兼容承诺给所有者，项目没有已确认偏好',
    } as const
    const originalTransaction = db.asRole
    const resetArm = new Error('夹具还原精确归档根输入')
    let frozenContext: string | undefined
    const rootOutput = (
      mode:
        | 'technical-defer'
        | 'technical-reobserve'
        | 'technical-escalation'
        | 'owner-only-choice',
    ): TianwenDecision => ({
      recommendation: mode === 'technical-reobserve' ? 'approve' : 'defer',
      operator_summary: mode === 'owner-only-choice' ? rootChoice.question : '根验证暂未取得证据',
      rationale:
        mode === 'owner-only-choice'
          ? rootChoice.why_owner_needed
          : '不改变业务约束，只重读当前证据',
      basis_refs: [
        { kind: 'delegation_policy', id: older.policy.id, version: older.policy.version },
      ],
      assumptions: ['接受已归档子节点的范围与结果'],
      alternatives: mode === 'owner-only-choice' ? [...rootChoice.options] : ['重新验证现有证据'],
      unresolved_conflicts: [],
      missing_authority: mode === 'owner-only-choice' ? [rootChoice.why_owner_needed] : [],
      validation_plan: '保持归档图与当前授权，观察根门决策与实际通知',
      rollback_plan: '不进行任何远端写入',
      supervision_plan: {
        fault_class:
          mode === 'owner-only-choice' ? 'business_or_redline_stop' : 'repeated_ci_failure',
        root_cause_code: 'root.verify.synthetic.same_archived_input',
        diagnosis: '复用这一份归档图和根验证事实',
        recommended_action:
          mode === 'owner-only-choice' || mode === 'technical-escalation'
            ? 'escalate_human'
            : 'reobserve_checks',
        expected_effect: '仅当前证据允许重验，业务兼容选择必须由题目指定的所有者确认',
        rescue_budget: { max_rescue_attempts: 1, max_extra_stage_attempts: 0 },
        rollback_method: '保留原节点与根证据',
        ...(mode === 'owner-only-choice'
          ? { owner_escalation: { ...rootChoice, options: [...rootChoice.options] } }
          : {}),
      },
    })
    const conflictPause = 'INTEGRATION_CONFLICT_NO_PROGRESS: 隔离夹具已持久化的真实合流冲突'
    for (const mode of [
      'technical-defer',
      'technical-reobserve',
      'technical-escalation',
      'owner-only-choice',
      'persisted-conflict-mislabel',
      'stale-locked-cause',
    ] as const) {
      await expect(
        originalTransaction('keel_control', async (c) => {
          const inSameTransaction = <T>(
            role: db.KeelRole,
            work: (client: PoolClient) => Promise<T>,
          ) => {
            if (role !== 'keel_control') throw new Error('该成对根夹具只允许控制事务')
            return work(c)
          }
          const binding = vi.spyOn(db, 'asRole').mockImplementation(inSameTransaction)
          const replacePauseReason = () =>
            c.query('UPDATE managed_workflow SET last_error=$2 WHERE id=$1', [
              older.workflowId,
              conflictPause,
            ])
          try {
            const conflicting = mode === 'persisted-conflict-mislabel'
            if (conflicting) await replacePauseReason()
            const stale = mode === 'stale-locked-cause'
            const modelMode =
              mode === 'persisted-conflict-mislabel' || mode === 'stale-locked-cause'
                ? 'technical-escalation'
                : mode
            const tried = await reconcileStalledRootVerificationWithTianwen(
              {
                decide: async ({ context }) => {
                  const section = context.sections.find(
                    ({ id }) => id === 'root_verification_stall',
                  )
                  if (section === undefined) throw new Error('必须真正接收根验证上下文')
                  if (conflicting) {
                    expect(section.content).toContain('INTEGRATION_CONFLICT_NO_PROGRESS:')
                  } else {
                    frozenContext ??= section.content
                    expect(section.content).toBe(frozenContext)
                  }
                  if (stale) await replacePauseReason()
                  return { ok: true, value: { usage: ZERO_USAGE, output: rootOutput(modelMode) } }
                },
              },
              () => due,
              { repoId: older.repoId },
            )
            if (stale) {
              expect(tried).toBeNull()
              const locked = await c.query<{ status: string; last_error: string }>(
                'SELECT status,last_error FROM managed_workflow WHERE id=$1',
                [older.workflowId],
              )
              expect(locked.rows).toEqual([{ status: 'PAUSED', last_error: conflictPause }])
              console.info(
                JSON.stringify({
                  fixture: 'root-technical-reobserve-locked-cause-changed-v1',
                  result: tried,
                  persisted_status: locked.rows[0]?.status,
                }),
              )
              throw resetArm
            }
            const reobserve = !conflicting && mode !== 'owner-only-choice'
            expect(tried).toMatchObject({
              workflowId: older.workflowId,
              status: reobserve ? 'READY' : 'WAITING_HUMAN',
              action: reobserve ? 'root_strategy_reobserve' : 'root_strategy_escalate_human',
            })
            const create = vi.fn(async (_remote: string, _number: number, body: string) =>
              ok({ id: 8101, body, author: 'fixture-bot', createdAt: due }),
            )
            const drained = await drainIssueWriteback(
              {
                createIssueComment: create,
                closeIssue: async () => {
                  throw new Error('隔离根夹具不得关闭 Issue')
                },
                listIssueComments: async () => ok({ comments: [], truncated: false }),
                issueActor: async () => ok('fixture-bot'),
              },
              due,
              { workflowId: older.workflowId },
            )
            const facts = await c.query<{
              requests: number
              notices: number
              active_nodes: number
            }>(
              `SELECT
              (SELECT count(*)::int FROM managed_decision_request WHERE project_id=$1) AS requests,
              (SELECT count(*)::int FROM issue_delivery
               WHERE managed_workflow_id=$2 AND event_name='waiting_human') AS notices,
              (SELECT count(*)::int FROM managed_workflow_node
               WHERE workflow_id=$2 AND status<>'ARCHIVED') AS active_nodes`,
              [older.repoId, older.workflowId],
            )
            expect(facts.rows).toEqual([
              reobserve
                ? { requests: 0, notices: 0, active_nodes: 0 }
                : { requests: 1, notices: 1, active_nodes: 0 },
            ])
            expect(drained).toBe(reobserve ? 0 : 1)
            expect(create).toHaveBeenCalledTimes(reobserve ? 0 : 1)
            const claimed = await claimManagedWorkflow(due, older.workflowId)
            if (reobserve) {
              expect(claimed?.workflow).toMatchObject({ id: older.workflowId, status: 'RUNNING' })
            } else {
              expect(claimed).toBeNull()
            }
            expect(frozenContext).toBeDefined()
            console.info(
              JSON.stringify({
                fixture: conflicting
                  ? 'root-conflicting-persisted-cause-controls-model-mislabel-v1'
                  : 'same-archived-root-owner-choice-v1',
                condition: mode,
                input_context: conflicting ? null : sha256Text(frozenContext ?? ''),
                input_head: await head(older.repo),
                package_digest: claimed?.workflow.package_digest,
                policy_terms_digest: sha256CanonicalJson(older.policy.rules),
                fixed_clock: due,
                result: tried?.status,
                persisted_request_in_transaction: 0,
                fake_owner_notification_touches: 0,
                archived_graph_preserved: true,
                reclaimed_without_answer: true,
              }),
            )
          } finally {
            binding.mockRestore()
          }
          throw resetArm
        }),
      ).rejects.toBe(resetArm)
      expect((await fetchPause(older.workflowId)).rows[0]).toEqual(frozen)
    }

    const genuineOutreachCount = async () =>
      asOwner((c) =>
        c.query<{ ask_rows: number; writebacks: number }>(
          `SELECT
             (SELECT count(*)::int FROM managed_decision_request WHERE project_id=$1) AS ask_rows,
             (SELECT count(*)::int FROM issue_delivery
              WHERE managed_workflow_id=$2 AND event_name='waiting_human') AS writebacks`,
          [older.repoId, older.workflowId],
        ),
      )
    const beforeAsk = (await genuineOutreachCount()).rows[0]
    const deferred = await tickTianwenSupervisor(
      {
        now: () => due,
        decide: async () => ({
          ok: true,
          value: {
            usage: ZERO_USAGE,
            output: {
              recommendation: 'defer',
              operator_summary: 'defer a simulated technical problem',
              rationale: 'not a new business decision',
              basis_refs: [
                { kind: 'delegation_policy', id: older.policy.id, version: older.policy.version },
              ],
              assumptions: ['stay within the existing project scope'],
              alternatives: ['technical repair'],
              unresolved_conflicts: [],
              missing_authority: [],
              validation_plan: 'check whether a genuine actionable request exists',
              rollback_plan: 'no external write',
              supervision_plan: {
                fault_class: 'repeated_ci_failure',
                root_cause_code: 'root.verify.synthetic.technical_wait',
                diagnosis: 'simulated technical problem',
                recommended_action: 'escalate_human',
                guidance: 'wait rather than claim a successful root',
                expected_effect: 'preserve the settled child results',
                rescue_budget: { max_rescue_attempts: 1, max_extra_stage_attempts: 0 },
                rollback_method: 'retain accepted results',
              },
            } satisfies TianwenDecision,
          },
        }),
      },
      { repoId: older.repoId },
    )
    expect(deferred).toMatchObject({
      ok: true,
      value: {
        kind: 'rescued',
        workflowId: older.workflowId,
        status: 'READY',
        action: 'root_strategy_reobserve',
      },
    })
    expect((await genuineOutreachCount()).rows[0]).toEqual(beforeAsk)
    const current = await claimManagedWorkflow(due, older.workflowId)
    expect(current?.workflow).toMatchObject({ id: older.workflowId, status: 'RUNNING' })
    expect((await genuineOutreachCount()).rows[0]).toEqual(beforeAsk)
    console.log(
      JSON.stringify({
        fixture: 'root-mislabelled-technical-escalation-v2',
        requested_action: 'escalate_human',
        applied_action: deferred.ok ? deferred.value?.action : null,
        result: deferred.ok ? deferred.value?.status : null,
        new_decision_requests: 0,
        new_waiting_human_writebacks: 0,
        reclaimed_for_reverification: current?.workflow.status === 'RUNNING',
      }),
    )
  }, 50_000)

  async function seedStalledRootForDiagnosis(
    now: string,
    ownerDeadline?: string,
    externalIssue?: string,
  ) {
    const seeded = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
      ...(externalIssue === undefined ? {} : { externalIssue }),
    })
    await asOwner((c) =>
      c.query("UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1", [seeded.repoId]),
    )
    const policy = await publishHighAutonomyPolicy({
      projectId: seeded.repoId,
      owner: 'synthetic-owner',
      now,
      maxAttempts: 40,
    })
    if (!policy.ok) throw new Error(policy.error.detail)
    const worker: ManagedWorkflowWorker = {
      ...obligationVerifyingWorker(happyWorker()),
      verifyRootIntegration: async () =>
        err(makeError('STAGE_GATE_FAILED', 'synthetic unchanged root integration defect')),
    }
    if (ownerDeadline !== undefined) {
      const materialized = await tickUntil(
        seeded.workflowId,
        worker,
        (r) => r.action === 'materialized',
        12,
        { now },
      )
      expect(materialized.at(-1)?.action).toBe('materialized')
      const ticket = await nodeRow(seeded.workflowId, 'ticket-1')
      const configured = await asOwner((c) =>
        c.query(
          `UPDATE managed_ticket_task
           SET handoff=COALESCE(handoff,'{}'::jsonb) || jsonb_build_object('owner_hard_deadline_at',$2::text)
           WHERE id=$1 AND status='READY'`,
          [ticket.ticket_task_id, ownerDeadline],
        ),
      )
      expect(configured.rowCount).toBe(1)
    }
    const paused = await tickUntil(seeded.workflowId, worker, (r) => r.status === 'PAUSED', 25, {
      now,
    })
    expect(paused.at(-1)?.error).toContain('ROOT_VERIFY_NO_PROGRESS:')
    const projection = await getManagedWorkflowProjection(seeded.workflowId)
    if (!projection.ok) throw new Error(projection.error.detail)
    expect(projection.value.nodes.every(({ status }) => status === 'ARCHIVED')).toBe(true)
    if (ownerDeadline !== undefined) {
      const usage = await asRole('keel_control', (c) =>
        readRootWorkflowBudgetUsageInTx(c, { workflowId: seeded.workflowId, now }),
      )
      expect(usage.ownerHardDeadlineAt).toBe(ownerDeadline)
    }
    const decision = {
      recommendation: 'approve',
      operator_summary: '重读当前归档根验收证据',
      rationale: '在原有授权范围内读取当前验收结果',
      basis_refs: [
        { kind: 'delegation_policy', id: policy.value.id, version: policy.value.version },
      ],
      assumptions: ['不改变业务范围'],
      alternatives: ['保留当前暂停'],
      unresolved_conflicts: [],
      missing_authority: [],
      validation_plan: '重新读取根门证据',
      rollback_plan: '保留现有归档',
    } satisfies TianwenDecision
    return { ...seeded, worker, decision }
  }

  async function stalledRootFacts(workflowId: string) {
    const row = await asOwner((c) =>
      c.query<{
        status: string
        last_error: string
        graph: number
        updated_at: string
        pauses: number
        strategies: number
        cooldowns: number
        writebacks: number
      }>(
        `SELECT status, last_error, current_graph_version AS graph, updated_at::text,
          (SELECT count(*)::int FROM managed_workflow_event e WHERE e.workflow_id=w.id
             AND e.type='ManagedWorkflowStatusChanged' AND e.payload->>'to'='PAUSED') AS pauses,
          (SELECT count(*)::int FROM managed_workflow_event e WHERE e.workflow_id=w.id
             AND e.type='ManagedWorkflowRootStrategySwitched') AS strategies,
          (SELECT count(*)::int FROM managed_workflow_event e WHERE e.workflow_id=w.id
             AND e.type='ManagedWorkflowRootDiagnosisDeferred') AS cooldowns,
          (SELECT count(*)::int FROM issue_delivery i WHERE i.managed_workflow_id=w.id) AS writebacks
         FROM managed_workflow w WHERE id=$1`,
        [workflowId],
      ),
    )
    const facts = row.rows[0]
    if (facts === undefined) throw new Error('缺少根工作流事实')
    return facts
  }

  async function returnToSameRootPause(
    root: Awaited<ReturnType<typeof seedStalledRootForDiagnosis>>,
    before: Awaited<ReturnType<typeof stalledRootFacts>>,
    now: string,
  ) {
    expect(await retryManagedWorkflow(root.workflowId, undefined, { now })).toMatchObject({
      ok: true,
      value: { status: 'READY', retriedNodes: [] },
    })
    const repaused = await tickManagedWorkflow(root.worker, root.workflowId, { now })
    expect(repaused).toMatchObject({
      ok: true,
      value: { status: 'PAUSED', error: before.last_error },
    })
    // 真实重试与再次暂停已完成，只固定时钟字段，模拟两次状态提交具有同一 PG 时间戳。
    await asOwner((c) =>
      c.query('UPDATE managed_workflow SET updated_at=$2::timestamptz WHERE id=$1', [
        root.workflowId,
        before.updated_at,
      ]),
    )
    expect(await stalledRootFacts(root.workflowId)).toMatchObject({
      status: 'PAUSED',
      last_error: before.last_error,
      graph: before.graph,
      updated_at: before.updated_at,
      pauses: before.pauses + 1,
    })
  }

  it.each(['成功建议', '失败冷却'] as const)(
    '#594 同时钟再次暂停不消费旧根诊断：%s',
    async (outcome) => {
      const now = new Date().toISOString()
      const root = await seedStalledRootForDiagnosis(now)
      const before = await stalledRootFacts(root.workflowId)
      const decide = vi.fn<NonNullable<Parameters<typeof tickTianwenSupervisor>[0]['decide']>>(
        async ({ context }) => {
          expect(context.sections.map(({ id }) => id)).toContain('root_verification_stall')
          await returnToSameRootPause(root, before, now)
          return outcome === '成功建议'
            ? { ok: true, value: { output: root.decision, usage: ZERO_USAGE } }
            : {
                ok: false,
                error: makeError('HARNESS_UNAVAILABLE', 'synthetic old root diagnosis failed'),
                usage: ZERO_USAGE,
              }
        },
      )
      const scope = { repoId: root.repoId }
      expect(await tickTianwenSupervisor({ decide, now: () => now }, scope)).toEqual(ok(null))
      expect(decide).toHaveBeenCalledTimes(1)
      expect(await stalledRootFacts(root.workflowId)).toMatchObject({
        status: 'PAUSED',
        pauses: before.pauses + 1,
        strategies: before.strategies,
        cooldowns: before.cooldowns,
      })
      expect(
        await tickTianwenSupervisor(
          {
            now: () => now,
            decide: async () => ({ ok: true, value: { output: root.decision, usage: ZERO_USAGE } }),
          },
          scope,
        ),
      ).toMatchObject({
        ok: true,
        value: { status: 'READY', action: 'root_strategy_reobserve' },
      })
      expect((await stalledRootFacts(root.workflowId)).strategies).toBe(before.strategies + 1)
    },
  )

  it('#594 同时钟再次暂停不继承前次根诊断冷却', async () => {
    const now = new Date().toISOString()
    const root = await seedStalledRootForDiagnosis(now)
    const before = await stalledRootFacts(root.workflowId)
    const scope = { repoId: root.repoId }
    expect(
      await tickTianwenSupervisor(
        {
          now: () => now,
          decide: async () => ({
            ok: false,
            error: makeError('HARNESS_UNAVAILABLE', 'synthetic failure from the first pause'),
            usage: ZERO_USAGE,
          }),
        },
        scope,
      ),
    ).toMatchObject({ ok: true, value: { status: 'PAUSED', kind: 'cooldown' } })
    expect((await stalledRootFacts(root.workflowId)).cooldowns).toBe(before.cooldowns + 1)
    await returnToSameRootPause(root, before, now)
    expect(
      await tickTianwenSupervisor(
        {
          now: () => now,
          decide: async () => ({ ok: true, value: { output: root.decision, usage: ZERO_USAGE } }),
        },
        scope,
      ),
    ).toMatchObject({
      ok: true,
      value: { status: 'READY', action: 'root_strategy_reobserve' },
    })
    expect(await stalledRootFacts(root.workflowId)).toMatchObject({
      pauses: before.pauses + 1,
      strategies: before.strategies + 1,
      cooldowns: before.cooldowns + 1,
    })
  })

  it.each([-1, 0])('#594 根诊断接纳使用最新所有者截止时间（差值 %i ms）', async (offset) => {
    const dispatchAt = new Date().toISOString()
    const deadline = new Date(Date.parse(dispatchAt) + 5 * 60_000).toISOString()
    const root = await seedStalledRootForDiagnosis(dispatchAt, deadline)
    const before = await stalledRootFacts(root.workflowId)
    let now = dispatchAt
    const returnAt = new Date(Date.parse(deadline) + offset).toISOString()
    const decide = vi.fn<NonNullable<Parameters<typeof tickTianwenSupervisor>[0]['decide']>>(
      async ({ context }) => {
        expect(context.sections.map(({ id }) => id)).toContain('root_verification_stall')
        now = returnAt
        return { ok: true, value: { output: root.decision, usage: ZERO_USAGE } }
      },
    )
    const result = await tickTianwenSupervisor({ decide, now: () => now }, { repoId: root.repoId })
    expect(decide).toHaveBeenCalledTimes(1)
    const after = await stalledRootFacts(root.workflowId)
    if (offset === 0) {
      expect(result).toEqual(ok(null))
      expect(after).toEqual(before)
      expect(
        await tickTianwenSupervisor({ decide, now: () => now }, { repoId: root.repoId }),
      ).toEqual(ok(null))
      expect(decide).toHaveBeenCalledTimes(1)
    } else {
      expect(result).toMatchObject({
        ok: true,
        value: { status: 'READY', action: 'root_strategy_reobserve' },
      })
      expect(after).toMatchObject({ strategies: before.strategies + 1, status: 'READY' })
      expect(new Date(after.updated_at).toISOString()).toBe(returnAt)
    }
  })

  it('#547 全归档暂停单显式与无人恢复、并发重试幂等、外部动作零重复及安全护栏', async () => {
    const now = '2026-12-10T12:00:00.000Z'

    // 路径 A：pr_ready 全归档且已执行 1 次 push_and_pr 外部动作，显式并发 retry 不重复执行外部动作并检验所有护栏
    const seededPr = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'pr_ready',
      externalIssue: 'acme/widget#5477',
    })
    const baseDeliveryPol = fixtureDeliveryPolicy(seededPr.repoId)
    expect(await recordDelegationPolicy(baseDeliveryPol)).toMatchObject({
      ok: true,
    })
    const prStageWorker = obligationVerifyingWorker(
      workerWith(async (input) => {
        const result = await happyWorker().run(input)
        if (!result.ok) throw new Error(result.error.detail)
        const output = { ...result.value.output } as Record<string, unknown>
        delete output.requested_action
        return output
      }),
    )
    await tickUntil(seededPr.workflowId, prStageWorker, (r) => r.status === 'WAITING_GATEWAY', 20, {
      now,
    })
    const prNode = await nodeRow(seededPr.workflowId, 'ticket-1')
    const prWorktree = join(seededPr.worktreeRoot, `${seededPr.workflowId.slice(0, 8)}-ticket-1`)
    const prHead = await head(prWorktree)
    const prBranch = await git(prWorktree, 'branch', '--show-current')
    const prUrl = 'https://example.test/pull/5477'
    let prCreateCount = 0
    const actionRes = await runActionGatewayOnce({
      push: new GitCliPushGateway(),
      pullRequests: {
        async createPullRequest() {
          prCreateCount += 1
          return ok({ number: 5477, url: prUrl, created: true })
        },
      },
    })
    expect(actionRes).toMatchObject({ ok: true, value: { status: 'SUCCEEDED' } })
    expect(prCreateCount).toBe(1)

    await runCheckGatewayOnce({
      checks: {
        async observeRequiredChecks(input) {
          return ok({
            ...input,
            repo: 'acme/widget',
            prUrl,
            prState: 'open',
            headBranch: prBranch,
            baseBranch: 'main',
            headSha: prHead,
            checks: [
              {
                name: 'test',
                source: 'check_run',
                conclusion: 'success',
                externalId: 'ok-5477',
                detailsUrl: null,
              },
            ],
          })
        },
      },
    })

    let failPrRoot = true
    const prPullRequests: NonNullable<ManagedWorkflowWorker['pullRequests']> = {
      async getPullRequest(input) {
        return ok({
          number: input.number,
          url: prUrl,
          state: 'open',
          merged: false,
          mergedAt: null,
          mergeSha: null,
          closedAt: null,
          headBranch: prBranch,
          baseBranch: 'main',
          headSha: prHead,
        })
      },
    }
    const prFullWorker: ManagedWorkflowWorker = {
      ...prStageWorker,
      pullRequests: prPullRequests,
      verifyRootIntegration: async () =>
        failPrRoot
          ? err(makeError('HARNESS_UNAVAILABLE', 'initial transient pr check outage'))
          : ok(undefined),
    }

    // 推动 ticket-1 真实经过 land/archive 并因暂态根门故障停入 PAUSED，随后验证手动暂停/安全拦截/超预算护栏
    const archivedPrTick = await tickManagedWorkflow(prFullWorker, seededPr.workflowId, { now })
    expect(archivedPrTick).toMatchObject({
      ok: true,
      value: { workflowId: seededPr.workflowId, status: 'PAUSED', action: 'root_verify_backoff' },
    })
    await asOwner((c) =>
      c.query(
        `UPDATE managed_workflow SET status='PAUSED', lease_token=NULL, lease_until=NULL, last_error='MANUALLY_PAUSED: operator hold' WHERE id=$1`,
        [seededPr.workflowId],
      ),
    )
    // 护栏 1：手动暂停禁止 retry
    expect(await retryManagedWorkflow(seededPr.workflowId, undefined, { now })).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT' },
    })

    // 护栏 2：TEST_WEAKENING_DETECTED 等安全拦截禁止 retry
    await asOwner((c) =>
      c.query(
        `UPDATE managed_workflow SET last_error='TEST_WEAKENING_DETECTED: assertions removed' WHERE id=$1`,
        [seededPr.workflowId],
      ),
    )
    expect(await retryManagedWorkflow(seededPr.workflowId, undefined, { now })).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT' },
    })

    // 护栏 3：超出所有者真实 max_attempts 硬预算禁止 retry（必须包含 root execution attempt 规则并高于已用 attempts）
    expect(
      await revokeDelegationPolicy(baseDeliveryPol.id, 'owner', 'replace with capped', now),
    ).toMatchObject({ ok: true })
    const budgetCapPolicy: DelegationPolicyVersion = {
      ...baseDeliveryPol,
      id: randomUUID(),
      policy_id: 'cap-547',
      version: 2,
      valid_from: now,
      approved_at: now,
      created_at: now,
      rules: [
        {
          id: 'cap-root-exec',
          decision_kinds: ['recovery', 'budget', 'approval'],
          actions: ['*'],
          resource_selectors: ['*'],
          environments: ['local', 'test', 'production'],
          reversibility: 'reversible',
          impact_limits: {
            environments: ['local', 'test', 'production'],
            reversibilities: ['reversible'],
            max_affected_resources: 8,
          },
          budget_limits: { max_attempts: 1 },
          required_evidence: [],
          required_checks: [],
          mode: 'delegated',
        },
      ],
    }
    expect(await recordDelegationPolicy(budgetCapPolicy)).toMatchObject({ ok: true })
    await asOwner((c) =>
      c.query(
        `UPDATE managed_workflow SET last_error='ROOT_DELTA_REPAIR_LIMIT: capped' WHERE id=$1`,
        [seededPr.workflowId],
      ),
    )
    expect(await retryManagedWorkflow(seededPr.workflowId, undefined, { now })).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT' },
    })

    // 放宽预算后并发显式 retry：仅一个成功重置根门（retriedNodes: []），另一个返回 CONFLICT，外部动作零重复
    const liftedPolicy: DelegationPolicyVersion = {
      ...budgetCapPolicy,
      id: randomUUID(),
      policy_id: 'cap-547',
      version: 3,
      supersedes_id: budgetCapPolicy.id,
      rules: [{ ...budgetCapPolicy.rules[0]!, budget_limits: { max_attempts: 20 } }],
    }
    expect(await recordDelegationPolicy(liftedPolicy)).toMatchObject({ ok: true })

    const [r1, r2] = await Promise.all([
      retryManagedWorkflow(seededPr.workflowId, undefined, { now }),
      retryManagedWorkflow(seededPr.workflowId, undefined, { now }),
    ])
    const successes = [r1, r2].filter((r) => r.ok)
    const conflicts = [r1, r2].filter((r) => !r.ok)
    expect(successes).toHaveLength(1)
    expect(conflicts).toHaveLength(1)
    expect(successes[0]).toMatchObject({
      ok: true,
      value: { workflowId: seededPr.workflowId, status: 'READY', retriedNodes: [] },
    })

    failPrRoot = false
    const prPassWorker: ManagedWorkflowWorker = {
      ...prFullWorker,
      verifyRootIntegration: async () => ok(undefined),
    }
    const prDoneTick = await tickManagedWorkflow(prPassWorker, undefined, {
      inlineTicket: false,
      now,
    })
    expect(prDoneTick).toMatchObject({
      ok: true,
      value: { workflowId: seededPr.workflowId, status: 'DONE' },
    })
    const outboxCount = await asRole('keel_control', async (c) => {
      const r = await c.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM managed_action_outbox o
         JOIN managed_action_intent i ON i.id=o.action_intent_id
         WHERE i.task_id=$1`,
        [prNode.ticket_task_id],
      )
      return r.rows[0]?.cnt ?? 0
    })
    expect(outboxCount).toBe(1)
    expect(prCreateCount).toBe(1)

    // 路径 B：切到 high_autonomy 后，全归档滞留单（ROOT_DELTA_REPAIR_LIMIT）由天问 Step A2 自动唤醒并收敛 DONE
    const seededHighAuto = await seedWorkflow(fixtureRoutePlan('S', 1), {
      completionTarget: 'branch_ready',
      externalIssue: 'acme/widget#5478',
    })
    let repairFailCount = 0
    const repairWorker: ManagedWorkflowWorker = {
      ...obligationVerifyingWorker(happyWorker()),
      verifyRootIntegration: async () => {
        repairFailCount += 1
        return repairFailCount <= 4
          ? err(makeError('STAGE_GATE_FAILED', `distinct defect ${repairFailCount}`))
          : ok(undefined)
      },
    }
    const pausedRoot = await tickUntil(
      seededHighAuto.workflowId,
      repairWorker,
      (r) => r.status === 'PAUSED',
      50,
      { now },
    )
    expect(pausedRoot.at(-1)?.status).toBe('PAUSED')
    await asOwner(async (c) => {
      await c.query("UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1", [
        seededHighAuto.repoId,
      ])
      await c.query(
        `UPDATE managed_workflow
         SET last_error='ROOT_DELTA_REPAIR_LIMIT: 已达根集成最小返工上限（3/3）'
         WHERE id=$1`,
        [seededHighAuto.workflowId],
      )
    })

    const autoResumed = await tickTianwenSupervisor({}, { repoId: seededHighAuto.repoId })
    expect(autoResumed).toMatchObject({
      ok: true,
      value: {
        kind: 'deterministic_recovery',
        workflowId: seededHighAuto.workflowId,
        action: 'root_gate_auto_resumed',
        status: 'READY',
      },
    })
    const resumedDone = await tickManagedWorkflow(repairWorker, undefined, {
      inlineTicket: false,
      now,
    })
    expect(resumedDone).toMatchObject({
      ok: true,
      value: { workflowId: seededHighAuto.workflowId, status: 'DONE' },
    })
  }, 60_000)

  it('#593 全归档根级真实业务升级绑定根 DecisionRequest、单次触达、无答禁绕开且答后重验或取消', async () => {
    const now = '2026-12-11T10:00:00.000Z'
    const root1 = await seedStalledRootForDiagnosis(now, undefined, 'acme/root-esc#5931')
    await asOwner((c) =>
      c.query("UPDATE repo SET issue_writeback='comment' WHERE id=$1", [root1.repoId]),
    )

    const ownerEscalationDecision: TianwenDecision = {
      ...root1.decision,
      recommendation: 'defer',
      operator_summary: '根交付前需由所有者确认报表兼容格式',
      rationale: '当前没有项目授权默认值，必须由所有者二选一',
      alternatives: ['保留 CSV 兼容层', '全量切换 JSON 输出'],
      missing_authority: ['未授权变更既有报表消费契约'],
      supervision_plan: {
        fault_class: 'business_or_redline_stop',
        root_cause_code: 'root.verify.owner_contract_choice',
        diagnosis: '全归档根验证命中真实外部契约选择',
        recommended_action: 'escalate_human',
        expected_effect: '绑定根 DecisionRequest 并等待所有者明确选择',
        rescue_budget: { max_rescue_attempts: 1, max_extra_stage_attempts: 0 },
        rollback_method: '保留当前归档提交',
        owner_escalation: {
          kind: 'business_tradeoff',
          question: '全归档根交付保留 CSV 兼容还是切换 JSON？',
          options: ['保留 CSV 兼容', '全量切换 JSON'],
          why_owner_needed: '跨下游契约破坏需所有者确认',
        },
      },
    }

    const escalated = await tickTianwenSupervisor(
      {
        now: () => now,
        decide: async () => ({
          ok: true,
          value: { output: ownerEscalationDecision, usage: ZERO_USAGE },
        }),
      },
      { repoId: root1.repoId },
    )
    expect(escalated).toMatchObject({
      ok: true,
      value: { workflowId: root1.workflowId, action: 'root_strategy_escalate_human' },
    })

    const afterEscalation = await asOwner(async (c) => ({
      wf: (
        await c.query<{ status: string }>('SELECT status FROM managed_workflow WHERE id=$1', [
          root1.workflowId,
        ])
      ).rows[0],
      reqs: (
        await c.query<{
          id: string
          revision: number
          status: string
          managed_ticket_task_id: string | null
          node_id: string | null
          question: string
        }>(
          'SELECT id, revision, status, managed_ticket_task_id, node_id, question FROM managed_decision_request WHERE project_id=$1 ORDER BY created_at',
          [root1.repoId],
        )
      ).rows,
    }))
    expect(afterEscalation.wf?.status).toBe('WAITING_HUMAN')
    expect(afterEscalation.reqs).toEqual([
      expect.objectContaining({
        revision: 1,
        status: 'WAITING_HUMAN',
        managed_ticket_task_id: null,
        node_id: `root:${root1.workflowId}`,
        question: '全归档根交付保留 CSV 兼容还是切换 JSON？',
      }),
    ])
    const firstRootReq = afterEscalation.reqs[0]
    if (firstRootReq === undefined) throw new Error('missing root decision request')
    const req1Id = firstRootReq.id

    const ownerComments: string[] = []
    const issueGw = {
      createIssueComment: async (_remote: string, _num: number, body: string) => {
        ownerComments.push(body)
        return ok({ id: ownerComments.length + 100, body, author: 'keel-bot', createdAt: now })
      },
      closeIssue: async () => ok(undefined),
      listIssueComments: async () => ok({ comments: [], truncated: false }),
      issueActor: async () => ok('keel-bot'),
    }
    expect(
      await drainIssueWriteback(issueGw, now, { workflowId: root1.workflowId }),
    ).toBeGreaterThanOrEqual(1)
    expect(await drainIssueWriteback(issueGw, now, { workflowId: root1.workflowId })).toBe(0)
    const rootWaitingComments = ownerComments.filter((body) => body.includes(req1Id))
    expect(rootWaitingComments).toHaveLength(1)
    expect(rootWaitingComments[0]).toContain('全归档根交付保留 CSV 兼容还是切换 JSON？')

    // 未答复前，worklfow 调度的 tick 严禁重新认领或绕开 root_verify
    let blockedVerifyCalls = 0
    const verifyRootHook = async () => {
      blockedVerifyCalls += 1
      return ok(undefined)
    }
    const blockedPassWorker: ManagedWorkflowWorker = {
      ...root1.worker,
      verifyRootIntegration: verifyRootHook,
    }
    const blockedTick = await tickManagedWorkflow(blockedPassWorker, root1.workflowId, {
      inlineTicket: false,
      now,
    })
    expect(blockedTick).toEqual(ok(null))
    expect(blockedVerifyCalls).toBe(0)

    // 直接调用 reconcileWorkflowRootDelivery (含 deferPassedSettlement: true) 也不得绕过未决根决策
    const syntheticClaimWf = (
      await asOwner((c) =>
        c.query('SELECT * FROM managed_workflow WHERE id=$1', [root1.workflowId]),
      )
    ).rows[0]
    if (syntheticClaimWf === undefined) throw new Error('missing workflow row for direct claim')
    const directReconcile = await reconcileWorkflowRootDelivery(
      { workflow: syntheticClaimWf as never, token: randomUUID(), attempt: 1 },
      fixtureRoutePackage({ completionTarget: 'branch_ready' }),
      {
        deferPassedSettlement: true,
        verifyRootIntegration: verifyRootHook,
        now,
      },
    )
    expect(directReconcile).toEqual(
      ok({
        kind: 'blocked',
        code: 'ROOT_DECISION_PENDING',
        detail: expect.stringContaining('根级人工决策尚未答复'),
      }),
    )
    expect(blockedVerifyCalls).toBe(0)

    // 错误 revision 必败 NOT_FOUND
    const wrongRev = await answerManagedTicketDecision(req1Id, 99, 'option-1', now)
    expect(wrongRev).toMatchObject({ ok: false, error: { kind: 'NOT_FOUND' } })

    // 正确 revision 答复 option-1 恢复 READY，随后重新执行 verifyRootIntegration 并归档 DONE
    const answered = await answerManagedTicketDecision(req1Id, 1, 'option-1', now)
    expect(answered.ok).toBe(true)
    const resumedWf = await asOwner((c) =>
      c.query<{ status: string }>('SELECT status FROM managed_workflow WHERE id=$1', [
        root1.workflowId,
      ]),
    )
    expect(resumedWf.rows[0]?.status).toBe('READY')

    const doneSeq = await tickUntil(
      root1.workflowId,
      blockedPassWorker,
      (r) => r.status === 'DONE',
      10,
      { now },
    )
    expect(doneSeq.at(-1)?.status).toBe('DONE')
    expect(blockedVerifyCalls).toBe(1)

    // 负向对照：第二个全归档根的 owner_escalation.options 自带「停止/取消」选项 -> 自动归类 stop_and_wait，答复 option-2 直接 CANCELLED
    const root2 = await seedStalledRootForDiagnosis(now)
    const root2Decision: TianwenDecision = {
      ...ownerEscalationDecision,
      basis_refs: root2.decision.basis_refs,
      supervision_plan: {
        fault_class: 'business_or_redline_stop',
        root_cause_code: 'root.verify.owner_contract_choice',
        diagnosis: '全归档根验证命中真实外部契约选择',
        recommended_action: 'escalate_human',
        expected_effect: '绑定根 DecisionRequest 并等待所有者明确选择',
        rescue_budget: { max_rescue_attempts: 1, max_extra_stage_attempts: 0 },
        rollback_method: '保留当前归档提交',
        owner_escalation: {
          kind: 'business_tradeoff',
          question: '全归档根交付保留 CSV 兼容还是取消本次交付？',
          options: ['继续验证根交付', '停止并取消本次交付'],
          why_owner_needed: '跨下游契约破坏需所有者确认',
        },
      },
    }
    const esc2 = await tickTianwenSupervisor(
      {
        now: () => now,
        decide: async () => ({
          ok: true,
          value: {
            output: root2Decision,
            usage: ZERO_USAGE,
          },
        }),
      },
      { repoId: root2.repoId },
    )
    expect(esc2.ok).toBe(true)
    const req2 = await asOwner((c) =>
      c.query<{ id: string }>(
        "SELECT id FROM managed_decision_request WHERE project_id=$1 AND managed_ticket_task_id IS NULL AND status='WAITING_HUMAN'",
        [root2.repoId],
      ),
    )
    expect(req2.rows).toHaveLength(1)
    const secondRootReq = req2.rows[0]
    if (secondRootReq === undefined) throw new Error('missing second root decision request')
    const stopped = await answerManagedTicketDecision(secondRootReq.id, 1, 'option-2', now)
    expect(stopped.ok).toBe(true)
    const cancelledWf = await asOwner((c) =>
      c.query<{ status: string }>('SELECT status FROM managed_workflow WHERE id=$1', [
        root2.workflowId,
      ]),
    )
    expect(cancelledWf.rows[0]?.status).toBe('CANCELLED')
  }, 60_000)

  it('#594 全归档根诊断覆盖冲突与暂障前缀、策略切换上限 FAILED 与预算撤销跳过不阻断兄弟根', async () => {
    const now = '2026-12-12T10:00:00.000Z'
    const conflictRoot = await seedStalledRootForDiagnosis(now, undefined, 'acme/root-mat#5941')
    const infraRoot = await seedStalledRootForDiagnosis(now, undefined, 'acme/root-mat#5942')
    const exhaustedRoot = await seedStalledRootForDiagnosis(now, undefined, 'acme/root-mat#5943')
    const siblingRoot = await seedStalledRootForDiagnosis(now, undefined, 'acme/root-mat#5944')

    const conflictPolId = await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_workflow SET last_error='INTEGRATION_CONFLICT_NO_PROGRESS: sync conflict', updated_at='2026-12-12T09:50:00.000Z' WHERE id=$1`,
        [conflictRoot.workflowId],
      )
      await c.query(
        `UPDATE managed_workflow SET last_error='ROOT_VERIFY_INFRA_EXHAUSTED: transient exhausted', updated_at='2026-12-12T09:51:00.000Z' WHERE id=$1`,
        [infraRoot.workflowId],
      )
      await c.query(
        `UPDATE managed_workflow SET last_error='ROOT_VERIFY_NO_PROGRESS: strategy max hit', updated_at='2026-12-12T09:52:00.000Z' WHERE id=$1`,
        [exhaustedRoot.workflowId],
      )
      await c.query(
        `UPDATE managed_workflow SET updated_at='2026-12-12T09:55:00.000Z' WHERE id=$1`,
        [siblingRoot.workflowId],
      )
      for (let i = 0; i < 4; i += 1) {
        await c.query(
          `INSERT INTO managed_workflow_event(workflow_id, type, payload, occurred_at)
           VALUES($1, 'ManagedWorkflowRootStrategySwitched', '{"action":"reobserve_checks"}'::jsonb, $2)`,
          [exhaustedRoot.workflowId, now],
        )
      }
      const [conflictPol] = (
        await c.query<{ id: string }>(
          'SELECT id FROM managed_delegation_policy WHERE project_id=$1 AND revoked_at IS NULL LIMIT 1',
          [conflictRoot.repoId],
        )
      ).rows
      return conflictPol?.id ?? null
    })
    if (conflictPolId !== null) {
      await revokeDelegationPolicy(conflictPolId, 'owner-test', 'revoked root conflict', now)
    }

    // 1. 被撤权的 conflictRoot 跳过，infraRoot 冷却失败写持久退避事件
    let failedFirst = true
    const seenIds: string[] = []
    const res1 = await tickTianwenSupervisor({
      now: () => now,
      decide: async ({ context }) => {
        const sec = context.sections.find(({ id }) => id === 'root_verification_stall')
        const parsed = JSON.parse(sec?.content ?? '{}') as { workflow_id?: string }
        if (parsed.workflow_id) seenIds.push(parsed.workflow_id)
        if (failedFirst) {
          failedFirst = false
          return {
            ok: false,
            error: makeError('HARNESS_UNAVAILABLE', 'transient diagnosis failure on infraRoot'),
            usage: ZERO_USAGE,
          }
        }
        return { ok: true, value: { output: siblingRoot.decision, usage: ZERO_USAGE } }
      },
    })
    expect(res1).toMatchObject({
      ok: true,
      value: { kind: 'cooldown', workflowId: infraRoot.workflowId, status: 'PAUSED' },
    })
    expect(seenIds).not.toContain(conflictRoot.workflowId)

    // 2. 达到 MAX_ROOT_STRATEGY_SWITCHES (4) 的 exhaustedRoot 按预期终结为 FAILED (ROOT_VERIFY_STALLED_EXHAUSTED)
    const res2 = await tickTianwenSupervisor({
      now: () => now,
      decide: async () => ({
        ok: true,
        value: { output: siblingRoot.decision, usage: ZERO_USAGE },
      }),
    })
    expect(res2).toMatchObject({
      ok: true,
      value: {
        kind: 'escalated',
        workflowId: exhaustedRoot.workflowId,
        status: 'FAILED',
        action: 'root_strategy_exhausted',
      },
    })

    // 3. infraRoot 在冷却期内且 exhaustedRoot 已 FAILED，独立健康 siblingRoot 在下次扫描直接被救回 READY
    const res3 = await tickTianwenSupervisor({
      now: () => now,
      decide: async ({ context }) => {
        const sec = context.sections.find(({ id }) => id === 'root_verification_stall')
        const parsed = JSON.parse(sec?.content ?? '{}') as { workflow_id?: string }
        expect(parsed.workflow_id).toBe(siblingRoot.workflowId)
        return { ok: true, value: { output: siblingRoot.decision, usage: ZERO_USAGE } }
      },
    })
    expect(res3).toMatchObject({
      ok: true,
      value: { kind: 'rescued', workflowId: siblingRoot.workflowId, status: 'READY' },
    })
  }, 60_000)

  it('#593 根级停止与标准取消共享终态、锁序、归档与幂等', async () => {
    const now = '2026-12-11T10:00:00.000Z'
    const cases = [
      { action: 'owner-stop', issue: 'fixtures/root-stop#6171' },
      { action: 'normal-cancel', issue: 'fixtures/root-stop#6172' },
    ] as const
    const databaseUrl = process.env.KEEL_DATABASE_URL
    const baseUrl = process.env.KEEL_TEST_BASE_DATABASE_URL
    const poolId = process.env.VITEST_POOL_ID
    const runPid = process.env[RUN_PID_ENV]
    if (
      databaseUrl === undefined ||
      baseUrl === undefined ||
      poolId === undefined ||
      runPid === undefined ||
      databaseUrl !== workerDatabaseUrl(baseUrl, poolId, runPid)
    ) {
      throw new Error('CLI fixture 必须使用本次 Vitest worker 的隔离数据库')
    }
    async function invokeCli(args: readonly string[]): Promise<unknown> {
      const executed = await run(
        'node',
        ['--import', 'tsx', 'src/cli/index.ts', 'managed', ...args],
        {
          cwd: process.cwd(),
          timeout: 30_000,
          encoding: 'utf8',
          env: {
            HOME: process.env.HOME ?? '',
            KEEL_HOME: process.env.KEEL_HOME ?? '',
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            TMPDIR: tmpdir(),
            KEEL_DATABASE_URL: databaseUrl,
            ...(process.env.USER === undefined ? {} : { USER: process.env.USER }),
            ...(process.env.PGUSER === undefined ? {} : { PGUSER: process.env.PGUSER }),
          },
        },
      )
      expect(executed.stderr).toBe('')
      return JSON.parse(executed.stdout)
    }
    async function facts(workflowId: string) {
      const row = await asOwner((c) =>
        c.query<{
          status: string
          graph: number
          lease_cleared: boolean
          active_claims: number
          released_claims: number
          pending_notices: number
          cancelled_outbox: number
          normal_cancel_event: number
          archived: number
          archived_claims: number
          archive_evidence: string[][]
        }>(
          `SELECT status, current_graph_version AS graph, lease_token IS NULL AS lease_cleared,
           (SELECT count(*)::int FROM managed_issue_claim q WHERE q.owner_id=w.id
              AND q.owner_kind='managed_workflow' AND q.status='ACTIVE') AS active_claims,
           (SELECT count(*)::int FROM managed_issue_claim q WHERE q.owner_id=w.id
              AND q.owner_kind='managed_workflow' AND q.status='RELEASED') AS released_claims,
           (SELECT count(*)::int FROM issue_delivery d WHERE d.managed_workflow_id=w.id
              AND d.event_name='waiting_human' AND d.delivered_at IS NULL) AS pending_notices,
           (SELECT count(*)::int FROM issue_delivery d WHERE d.managed_workflow_id=w.id
              AND d.event_name='cancelled') AS cancelled_outbox,
           (SELECT count(*)::int FROM managed_workflow_event e WHERE e.workflow_id=w.id
              AND e.type='ManagedWorkflowCancelled') AS normal_cancel_event,
           (SELECT count(*)::int FROM managed_workflow_node n WHERE n.workflow_id=w.id
              AND n.graph_version=w.current_graph_version AND n.status='ARCHIVED') AS archived,
           (SELECT count(*)::int FROM managed_issue_claim q
              JOIN managed_workflow_node n ON n.id=q.owner_id
              WHERE q.owner_kind='managed_node' AND q.status='ACTIVE'
              AND n.workflow_id=w.id AND n.graph_version=w.current_graph_version
              AND n.status='ARCHIVED') AS archived_claims,
           (SELECT COALESCE(jsonb_agg(jsonb_build_array(e.node_id,e.evidence_digest) ORDER BY e.id),'[]')
              FROM managed_workflow_evidence e WHERE e.workflow_id=w.id
              AND e.stage='archive' AND e.status='VALID') AS archive_evidence
           FROM managed_workflow w WHERE w.id=$1`,
          [workflowId],
        ),
      )
      if (row.rows[0] === undefined) throw new Error('missing fixture workflow')
      return row.rows[0]
    }
    for (const pick of cases) {
      const root = await seedStalledRootForDiagnosis(now, undefined, pick.issue)
      const archive = await getManagedWorkflowProjection(root.workflowId)
      if (!archive.ok) throw new Error(archive.error.detail)
      const archivedNode = archive.value.nodes.find((node) => node.status === 'ARCHIVED')
      if (archivedNode === undefined) throw new Error('missing archived fixture')
      await asOwner((c) =>
        c.query("UPDATE repo SET issue_writeback='comment' WHERE id=$1", [root.repoId]),
      )
      const archivedClaim = await asRole('keel_control', (c) =>
        claimIssue(c, {
          repo_id: root.repoId,
          issue_ref:
            pick.action === 'owner-stop' ? 'fixtures/root-stop#6181' : 'fixtures/root-stop#6182',
          owner_kind: 'managed_node',
          owner_id: archivedNode.id,
        }),
      )
      expect(archivedClaim).toEqual(ok(true))
      const response: TianwenDecision = {
        ...root.decision,
        recommendation: 'defer',
        operator_summary: '需要本地夹具所有者决定是否继续验收',
        rationale: '当前没有业务约定的默认答案',
        alternatives: ['继续验证根交付', '停止并取消本次交付'],
        missing_authority: ['不能替所有者停止或继续本次交付'],
        supervision_plan: {
          fault_class: 'business_or_redline_stop',
          root_cause_code: 'root.verify.owner_contract_choice',
          diagnosis: '全归档根验证命中真实外部契约选择',
          recommended_action: 'escalate_human',
          expected_effect: '等待当前根决策的明确选择',
          rescue_budget: { max_rescue_attempts: 1, max_extra_stage_attempts: 0 },
          rollback_method: '保留当前归档提交',
          owner_escalation: {
            kind: 'business_tradeoff',
            question: '继续验证根交付还是取消本次交付？',
            options: ['继续验证根交付', '停止并取消本次交付'],
            why_owner_needed: '需要所有者选择是否继续本次交付',
          },
        },
      }
      const escalated = await tickTianwenSupervisor(
        {
          now: () => now,
          decide: async () => ({ ok: true, value: { output: response, usage: ZERO_USAGE } }),
        },
        { repoId: root.repoId },
      )
      expect(escalated).toMatchObject({
        ok: true,
        value: { workflowId: root.workflowId, status: 'WAITING_HUMAN' },
      })
      const before = await facts(root.workflowId)
      expect(before).toMatchObject({
        status: 'WAITING_HUMAN',
        active_claims: 1,
        released_claims: 0,
        pending_notices: 1,
        cancelled_outbox: 0,
        normal_cancel_event: 0,
        archived_claims: 1,
      })
      expect(before.archived).toBeGreaterThan(0)
      expect(before.archive_evidence.length).toBeGreaterThan(0)
      const cancelArgs = [
        'workflow-cancel',
        '--workflow',
        root.workflowId,
        '--graph-version',
        String(before.graph),
        '--reason',
        'fixture owner explicitly stops this delivery',
      ]
      if (pick.action === 'owner-stop') {
        const selected = await asOwner((c) =>
          c.query<{ id: string; revision: number }>(
            `SELECT id, revision FROM managed_decision_request
              WHERE project_id=$1 AND managed_ticket_task_id IS NULL
              AND node_id=$2 AND status='WAITING_HUMAN'`,
            [root.repoId, `root:${root.workflowId}`],
          ),
        )
        expect(selected.rowCount).toBe(1)
        const request = selected.rows[0]
        if (request === undefined) throw new Error('missing root request')
        const answerArgs = [
          'ticket-answer',
          request.id,
          '--revision',
          String(request.revision),
          '--option',
          'option-2',
        ]
        const blocker = await getPool().connect()
        let answer: Promise<unknown> | undefined
        try {
          await blocker.query('BEGIN')
          await blocker.query('SELECT id FROM managed_workflow WHERE id=$1 FOR UPDATE', [
            root.workflowId,
          ])
          answer = invokeCli(answerArgs)
          // 等待观察期间即登记 rejection handler，随后仍由下面的断言接收原结果。
          void answer.catch(() => {})
          await expect
            .poll(
              async () => {
                await blocker.query('SELECT pg_stat_clear_snapshot()')
                return (
                  await blocker.query(
                    `SELECT pid FROM pg_stat_activity
                 WHERE datname=current_database() AND pg_backend_pid()=ANY(pg_blocking_pids(pid))
                   AND query LIKE '%FROM managed_workflow WHERE id=%FOR UPDATE%'`,
                  )
                ).rowCount
              },
              { timeout: 15_000 },
            )
            .toBe(1)
          await expect(
            asOwnerTx((c) =>
              c.query(
                'SELECT id FROM managed_decision_request WHERE id=$1 AND revision=$2 FOR UPDATE NOWAIT',
                [request.id, request.revision],
              ),
            ),
          ).rejects.toMatchObject({ code: '55P03' })
          await expect(invokeCli(cancelArgs)).rejects.toMatchObject({
            code: 1,
            stderr: expect.stringContaining('流程正在被其他控制操作推进'),
          })
          expect(await facts(root.workflowId)).toEqual(before)
        } finally {
          try {
            await blocker.query('ROLLBACK')
          } finally {
            blocker.release()
          }
        }
        if (answer === undefined) throw new Error('missing owner CLI process')
        expect(await answer).toMatchObject({
          taskStatus: 'CANCELLED',
          resolution: { answer_option_id: 'option-2' },
        })
        await expect(invokeCli(answerArgs)).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining('不可人工答复'),
        })
      } else {
        expect(await invokeCli(cancelArgs)).toMatchObject({ status: 'CANCELLED' })
      }
      expect(await tickManagedWorkflow(root.worker, root.workflowId, { now })).toEqual(ok(null))
      const settled = await facts(root.workflowId)
      // 普通入口对自己或根决策已完成的取消都只返回原回执，不重复释放或回写。
      expect(await invokeCli(cancelArgs)).toMatchObject({
        status: 'CANCELLED',
        cancelledTaskIds: [],
        releasedClaimIds: [expect.any(String)],
        blockedOutboxIds: [],
      })
      const after = await facts(root.workflowId)
      expect(after).toEqual(settled)
      expect(after).toMatchObject({
        status: 'CANCELLED',
        lease_cleared: true,
        archived: before.archived,
        archived_claims: before.archived_claims,
        archive_evidence: before.archive_evidence,
        active_claims: 0,
        released_claims: 1,
        cancelled_outbox: 1,
        normal_cancel_event: 1,
        pending_notices: pick.action === 'owner-stop' ? 0 : before.pending_notices,
      })
      console.log(
        JSON.stringify({
          fixture: pick.action,
          before: { ...before, archive_evidence: before.archive_evidence.length },
          after: { ...after, archive_evidence: after.archive_evidence.length },
          next_tick: 'none',
          dedup: 'unchanged',
          locked_order:
            pick.action === 'owner-stop'
              ? 'decision-held-before-workflow; ordinary NOWAIT'
              : 'standard',
        }),
      )
    }
  }, 70_000)
})
