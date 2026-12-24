import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { fixtureTicketPackage } from '../../test-support/ticket-test-utils.js'
import { answerManagedTicketDecision, openDecisionRequestForTicket } from './decision-store.js'
import { buildCleanOwnerEscalationSpec } from './supervisor-handoff.js'
import { resumeManagedTicket } from './ticket-control.js'
import { createManagedTicketTask } from './ticket-runtime.js'
import { findParallelActiveScopeConflictsInTx } from './ticket-scope.js'
import { retryManagedWorkflow } from './workflow-runtime.js'

const NOW = '2026-12-23T12:00:00.000Z'
const tempDirs: string[] = []

async function seedRepoAndTask(opts: {
  readonly ticketId?: string
  readonly status?: string
  readonly attempts?: number
  readonly maxAttempts?: number
  readonly scopePaths?: readonly string[]
}) {
  const dir = mkdtempSync(join(tmpdir(), 'keel-pr6-'))
  tempDirs.push(dir)
  const repoDir = join(dir, 'repo')
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Keel Test',
    GIT_AUTHOR_EMAIL: 'keel@example.com',
    GIT_COMMITTER_NAME: 'Keel Test',
    GIT_COMMITTER_EMAIL: 'keel@example.com',
  }
  execFileSync('git', ['init', '-b', 'main', repoDir], { env: gitEnv })
  writeFileSync(join(repoDir, 'README.md'), 'init\n', 'utf8')
  execFileSync('git', ['-C', repoDir, 'add', '-A'], { env: gitEnv })
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'chore: init'], { env: gitEnv })
  execFileSync('git', ['-C', repoDir, 'checkout', '-b', 'ai/pr6-test'], { env: gitEnv })
  const repoId = randomUUID()
  const pkgPath = join(dir, 'ticket.json')
  writeFileSync(
    pkgPath,
    JSON.stringify(
      fixtureTicketPackage({
        ticketId: opts.ticketId ?? 'TRD-1',
        ...(opts.scopePaths === undefined ? {} : { scopePaths: opts.scopePaths }),
      }),
    ),
  )
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(id, provider, remote_url, default_branch, local_path, autonomy_preset)
       VALUES($1, 'github', $2, 'main', $3, 'high_autonomy')`,
      [repoId, `https://github.com/acme/${repoId.slice(0, 8)}.git`, repoDir],
    ),
  )
  const created = await createManagedTicketTask(repoId, pkgPath, repoDir)
  if (!created.ok) throw new Error(created.error.detail)
  const taskId = created.value
  if (opts.status !== undefined || opts.attempts !== undefined || opts.maxAttempts !== undefined) {
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET status=COALESCE($2, status),
             attempts=COALESCE($3, attempts),
             max_attempts=COALESCE($4, max_attempts)
         WHERE id=$1`,
        [taskId, opts.status ?? null, opts.attempts ?? null, opts.maxAttempts ?? null],
      ),
    )
  }
  return { repoId, taskId, dir: repoDir }
}

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

afterAll(closePool)

describe('PR 6: 类型化恢复决策契约、PROCESSING 接管与作用域/预算护栏', () => {
  it('buildCleanOwnerEscalationSpec 保留类型化 action_kind 并确保至少包含一项非停机选项（#686-2 / #686-5）', () => {
    const spec = buildCleanOwnerEscalationSpec({
      currentActionCategory: 'supervisor_recovery',
      currentQuestion: 'PR checks 观测耗尽',
      ownerEscalation: {
        kind: 'authorization_or_budget',
        question: '请选择后续恢复方式',
        options: ['重新观测当前 PR checks', '取消并停止当前任务'],
        why_owner_needed: '需要所有者确认恢复动作',
      },
    })
    expect(spec.optionSpecs[0]?.action_kind).toBe('reobserve_checks')
    expect(spec.optionSpecs[1]?.action_kind).toBe('stop_and_wait')

    const onlyStop = buildCleanOwnerEscalationSpec({
      currentActionCategory: 'supervisor_recovery',
      currentQuestion: '卡住',
      ownerEscalation: {
        kind: 'authorization_or_budget',
        question: '如何处理？',
        options: ['取消当前任务', '停止并等待人工处理'],
        why_owner_needed: '预算需要确认',
      },
    })
    expect(onlyStop.optionSpecs.some((s) => s.control_effect !== 'stop_and_wait')).toBe(true)
    expect(onlyStop.optionSpecs.some((s) => s.action_kind === 'resume_default')).toBe(true)
  })

  it('answerManagedTicketDecision 支持按 action_kind（extend_attempts）分发并允许人工接管无活跃租约的 PROCESSING 请求（#686-2 / #686-24-B）', async () => {
    const seeded = await seedRepoAndTask({ status: 'PAUSED', attempts: 4, maxAttempts: 4 })
    const opened = await openDecisionRequestForTicket(
      {
        task_id: seeded.taskId,
        repo_id: seeded.repoId,
        stage: 'execute',
        attempt: 4,
        decision_key: 'budget.extend',
        kind: 'budget',
        question: '尝试已耗尽，是否继续？',
        options: ['扩充 3 次尝试并继续', '停止并等待人工处理'],
        option_specs: [
          {
            text: '扩充 3 次尝试并继续',
            control_effect: 'approve_once',
            action_kind: 'extend_attempts',
            action_payload: { extra_attempts: 3 },
          },
          {
            text: '停止并等待人工处理',
            control_effect: 'stop_and_wait',
            action_kind: 'stop_and_wait',
          },
        ],
        action_category: 'budget.retry',
        impact: {
          environment: 'local',
          reversibility: 'reversible',
          affected_resources: ['src/index.ts'],
        },
        workflow_digest: 'a'.repeat(64),
        initial_status: 'PROCESSING',
      },
      NOW,
    )
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    // 绑定活跃租约时拒绝无强制接管
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET pending_decision_id=$2,
             pending_decision_revision=$3,
             lease_token=$4,
             lease_until='2026-12-23T13:00:00.000Z'
         WHERE id=$1`,
        [seeded.taskId, opened.value.id, opened.value.revision, randomUUID()],
      ),
    )
    const blocked = await answerManagedTicketDecision(
      opened.value.id,
      opened.value.revision,
      'option-1',
      NOW,
    )
    expect(blocked.ok).toBe(false)

    // 无活跃租约（租约已释放）时允许人工接管并按 extend_attempts 放宽 max_attempts
    await asOwner((c) =>
      c.query(`UPDATE managed_ticket_task SET lease_token=NULL, lease_until=NULL WHERE id=$1`, [
        seeded.taskId,
      ]),
    )
    const answered = await answerManagedTicketDecision(
      opened.value.id,
      opened.value.revision,
      'option-1',
      NOW,
    )
    expect(answered.ok).toBe(true)
    if (!answered.ok) return
    expect(answered.value.taskStatus).toBe('READY')
    const after = (
      await asOwner((c) =>
        c.query<{ status: string; max_attempts: number }>(
          `SELECT status, max_attempts FROM managed_ticket_task WHERE id=$1`,
          [seeded.taskId],
        ),
      )
    ).rows[0]
    expect(after?.status).toBe('READY')
    expect(after?.max_attempts).toBeGreaterThanOrEqual(7)
  })

  it('findParallelActiveScopeConflictsInTx 仅把 READY/RUNNING 视为活跃并行写冲突（#686-16）', async () => {
    const base = await seedRepoAndTask({ ticketId: 'S-MAIN', status: 'PAUSED' })
    const pausedSibling = randomUUID()
    const runningSibling = randomUUID()
    const pkgDigest = (
      await asOwner((c) =>
        c.query<{ package_digest: string }>(
          `SELECT package_digest FROM managed_ticket_task WHERE id=$1`,
          [base.taskId],
        ),
      )
    ).rows[0]?.package_digest
    if (!pkgDigest) throw new Error('missing package digest')
    const wfId = randomUUID()
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO managed_workflow(
           id, repo_id, package_digest, repo_config_digest, baseline_commit, baseline_source,
           worktree_root, request, scope_paths, completion_target, status
         ) VALUES($1,$2,$3,$4,'abcdef1','local',$5,'req','["src/shared"]'::jsonb,'pr_ready','RUNNING')`,
        [wfId, base.repoId, pkgDigest, 'c'.repeat(64), base.dir],
      )
      await c.query(
        `INSERT INTO managed_workflow_graph(workflow_id, version, plan_digest, plan)
         VALUES($1, 1, $2, '{}'::jsonb)`,
        [wfId, 'd'.repeat(64)],
      )
      await c.query(`UPDATE managed_workflow SET current_graph_version=1 WHERE id=$1`, [wfId])
      for (const [id, nodeKey, ticketId, status] of [
        [pausedSibling, 's-paused', 'S-PAUSED', 'PAUSED'],
        [runningSibling, 's-run', 'S-RUN', 'RUNNING'],
      ] as const) {
        await c.query(
          `INSERT INTO managed_ticket_task(
             id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
             worktree_path, current_stage, status, completion_target
           ) VALUES($1,$2,$3,$4,$4,'abcdef1',$5,'execute',$6,'pr_ready')`,
          [id, base.repoId, pkgDigest, ticketId, base.dir, status],
        )
        await c.query(
          `INSERT INTO managed_workflow_node(
             id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
             depends_on, scope_paths, acceptance, status, ticket_task_id
           ) VALUES($1,$2,1,$3,$4,$4,'S','[]'::jsonb,'["src/shared"]'::jsonb,'[]'::jsonb,'RUNNING',$5)`,
          [randomUUID(), wfId, nodeKey, ticketId, id],
        )
      }
    })
    const conflicts = await asRole('keel_control', (c) =>
      findParallelActiveScopeConflictsInTx(c, base.repoId, base.taskId, ['src/shared/a.ts']),
    )
    expect(conflicts.map((c) => c.taskId)).toEqual([runningSibling])
  })

  it('resumeManagedTicket 支持显式 --extend-attempts 放宽尝试预算（#686-6 / #686-21）', async () => {
    const seeded = await seedRepoAndTask({ status: 'PAUSED', attempts: 3, maxAttempts: 3 })
    const resumed = await resumeManagedTicket(seeded.taskId, NOW, { extendAttempts: 3 })
    expect(resumed.ok).toBe(true)
    const after = (
      await asOwner((c) =>
        c.query<{ status: string; max_attempts: number }>(
          `SELECT status, max_attempts FROM managed_ticket_task WHERE id=$1`,
          [seeded.taskId],
        ),
      )
    ).rows[0]
    expect(after?.status).toBe('READY')
    expect(after?.max_attempts).toBe(6)
  })

  it('answerManagedTicketDecision 真实执行 reverify / switch_diagnostic_profile（#686-4 / #686-5 / #686-23）', async () => {
    const seeded = await seedRepoAndTask({ status: 'PAUSED' })
    const req1 = await openDecisionRequestForTicket(
      {
        task_id: seeded.taskId,
        repo_id: seeded.repoId,
        stage: 'execute',
        attempt: 1,
        decision_key: 'rec.typed.reverify',
        kind: 'recovery',
        question: '请选择恢复方式',
        options: ['切换诊断模型重试', '重新验证当前提交', '停止并等待人工处理'],
        option_specs: [
          {
            text: '切换诊断模型重试',
            control_effect: 'approve_once',
            action_kind: 'switch_diagnostic_profile',
            action_payload: { profile: 'opus-diag' },
          },
          {
            text: '重新验证当前提交',
            control_effect: 'approve_once',
            action_kind: 'reverify',
          },
          {
            text: '停止并等待人工处理',
            control_effect: 'stop_and_wait',
            action_kind: 'stop_and_wait',
          },
        ],
        action_category: 'recovery.typed',
        impact: {
          environment: 'local',
          reversibility: 'reversible',
          affected_resources: ['src/index.ts'],
        },
        workflow_digest: 'a'.repeat(64),
        initial_status: 'WAITING_HUMAN',
      },
      NOW,
    )
    expect(req1.ok).toBe(true)
    if (!req1.ok) return
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='WAITING_HUMAN', pending_decision_id=$2, pending_decision_revision=$3 WHERE id=$1`,
        [seeded.taskId, req1.value.id, req1.value.revision],
      ),
    )
    const ansProfile = await answerManagedTicketDecision(
      req1.value.id,
      req1.value.revision,
      'option-1',
      NOW,
    )
    expect(ansProfile.ok).toBe(true)
    const afterProfile = (
      await asOwner((c) =>
        c.query<{ status: string; handoff: Record<string, unknown> }>(
          `SELECT status, handoff FROM managed_ticket_task WHERE id=$1`,
          [seeded.taskId],
        ),
      )
    ).rows[0]
    expect(afterProfile?.status).toBe('READY')
    expect(afterProfile?.handoff?.diagnostic_profile_override).toBe('opus-diag')

    const req2 = await openDecisionRequestForTicket(
      {
        task_id: seeded.taskId,
        repo_id: seeded.repoId,
        stage: 'execute',
        attempt: 2,
        decision_key: 'rec.typed.reverify2',
        kind: 'recovery',
        question: '请选择恢复方式',
        options: ['重新验证当前提交', '停止并等待人工处理'],
        option_specs: [
          {
            text: '重新验证当前提交',
            control_effect: 'approve_once',
            action_kind: 'reverify',
          },
          {
            text: '停止并等待人工处理',
            control_effect: 'stop_and_wait',
            action_kind: 'stop_and_wait',
          },
        ],
        action_category: 'recovery.typed',
        impact: {
          environment: 'local',
          reversibility: 'reversible',
          affected_resources: ['src/index.ts'],
        },
        workflow_digest: 'a'.repeat(64),
        initial_status: 'WAITING_HUMAN',
      },
      NOW,
    )
    expect(req2.ok).toBe(true)
    if (!req2.ok) return
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='WAITING_HUMAN', current_stage='execute', pending_decision_id=$2, pending_decision_revision=$3 WHERE id=$1`,
        [seeded.taskId, req2.value.id, req2.value.revision],
      ),
    )
    const ansReverify = await answerManagedTicketDecision(
      req2.value.id,
      req2.value.revision,
      'option-1',
      NOW,
    )
    expect(ansReverify.ok).toBe(true)
    const afterReverify = (
      await asOwner((c) =>
        c.query<{ status: string; current_stage: string }>(
          `SELECT status, current_stage FROM managed_ticket_task WHERE id=$1`,
          [seeded.taskId],
        ),
      )
    ).rows[0]
    expect(afterReverify?.status).toBe('READY')
    expect(afterReverify?.current_stage).toBe('verify')
  })

  it('retryManagedWorkflow 支持 extendAttempts 在无 FAILED 节点时恢复 PAUSED 工作流（#686-6）', async () => {
    const base = await seedRepoAndTask({ ticketId: 'WF-EXT', status: 'PAUSED' })
    const pkgDigest = (
      await asOwner((c) =>
        c.query<{ package_digest: string }>(
          `SELECT package_digest FROM managed_ticket_task WHERE id=$1`,
          [base.taskId],
        ),
      )
    ).rows[0]?.package_digest
    if (!pkgDigest) throw new Error('missing package digest')
    const wfId = randomUUID()
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO managed_workflow(
           id, repo_id, package_digest, repo_config_digest, baseline_commit, baseline_source,
           worktree_root, request, scope_paths, completion_target, status, attempts, max_attempts
         ) VALUES($1,$2,$3,$4,'abcdef1','local',$5,'req','["src"]'::jsonb,'pr_ready','PAUSED',5,5)`,
        [wfId, base.repoId, pkgDigest, 'c'.repeat(64), base.dir],
      )
      await c.query(
        `INSERT INTO managed_workflow_graph(workflow_id, version, plan_digest, plan)
         VALUES($1, 1, $2, '{}'::jsonb)`,
        [wfId, 'd'.repeat(64)],
      )
      await c.query(`UPDATE managed_workflow SET current_graph_version=1 WHERE id=$1`, [wfId])
      await c.query(
        `INSERT INTO managed_workflow_node(
           id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
           depends_on, scope_paths, acceptance, status, ticket_task_id
         ) VALUES($1,$2,1,'n1','WF-EXT','WF-EXT','S','[]'::jsonb,'["src"]'::jsonb,'[]'::jsonb,'RUNNING',$3)`,
        [randomUUID(), wfId, base.taskId],
      )
    })
    const res = await retryManagedWorkflow(wfId, undefined, { now: NOW, extendAttempts: 3 })
    expect(res.ok).toBe(true)
    const wf = (
      await asOwner((c) =>
        c.query<{ status: string; max_attempts: number }>(
          `SELECT status, max_attempts FROM managed_workflow WHERE id=$1`,
          [wfId],
        ),
      )
    ).rows[0]
    expect(wf?.status).toBe('READY')
    expect(wf?.max_attempts).toBe(8)
  })
})
