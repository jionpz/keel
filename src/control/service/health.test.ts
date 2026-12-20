import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { asOwner, closePool } from '../../fact/db.js'
import { acquireResidentLock } from '../../fact/resident-lock.js'
import { sha256CanonicalJson } from '../../shared/canonical-json.js'
import {
  assertServiceSchema,
  REQUIRED_SERVICE_COMPONENTS,
  readServiceStatus,
  recordServiceHealth,
} from './health.js'

const NOW = '2026-11-11T00:00:00.000Z'
const LATER = '2026-11-11T00:01:00.000Z'
const HASH = 'a'.repeat(64)

async function clean(): Promise<void> {
  await asOwner(async (c) => {
    await c.query('DELETE FROM worker_health')
    await c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE')
  })
}

async function recordRequired(
  now = NOW,
  status: 'RUNNING' | 'DEGRADED' = 'RUNNING',
  skip?: (typeof REQUIRED_SERVICE_COMPONENTS)[number],
): Promise<void> {
  for (const component of REQUIRED_SERVICE_COMPONENTS) {
    if (component === skip) continue
    await recordServiceHealth({
      component,
      status,
      now,
      instanceId: randomUUID(),
      pid: 4242,
      checkpoint: { component },
      startedAt: NOW,
    })
  }
}

async function seedQueues(): Promise<void> {
  const repoId = randomUUID()
  const ticketId = randomUUID()
  const workflowId = randomUUID()
  const intentId = randomUUID()
  const outboxId = randomUUID()
  const packageDigest = sha256CanonicalJson({})

  await asOwner(async (c) => {
    await c.query(
      `INSERT INTO repo(id,provider,remote_url,default_branch)
       VALUES($1,'local',$2,'main')`,
      [repoId, `file:///tmp/health-${repoId}`],
    )
    await c.query('INSERT INTO managed_package(digest,body) VALUES($1,$2::jsonb)', [
      packageDigest,
      '{}',
    ])
    await c.query(
      `INSERT INTO managed_ticket_task(
        id,repo_id,package_digest,ticket_id,ticket_title,baseline_commit,
        worktree_path,current_stage,status
      ) VALUES($1,$2,$3,'health-ticket','health ticket',$4,'/tmp/health-worktree',
               'execute','WAITING_HUMAN')`,
      [ticketId, repoId, packageDigest, 'a'.repeat(40)],
    )
    await c.query(
      `INSERT INTO managed_workflow(
        id,repo_id,package_digest,repo_config_digest,baseline_commit,worktree_root,
        request,scope_paths,completion_target,status
      ) VALUES($1,$2,$3,$4,$5,'/tmp/health-root','health workflow','["README.md"]'::jsonb,
               'branch_ready','READY')`,
      [workflowId, repoId, packageDigest, HASH, 'b'.repeat(40)],
    )
    await c.query(
      `INSERT INTO managed_action_intent(
        id,task_id,project_id,repo_id,action,remote_url,base_branch,head_branch,
        head_sha,diff_digest,environment,reversibility,affected_resources,
        pr_title,pr_body,idempotency_key
      ) VALUES($1,$2,$3,$3,'push_and_pr','file:///tmp/health.git','main','ai/health',
               $4,$5,'local','reversible','["health"]'::jsonb,'health','health',$6)`,
      [intentId, ticketId, repoId, 'c'.repeat(40), HASH, `intent-${intentId}`],
    )
    await c.query(
      `INSERT INTO managed_action_outbox(id,action_intent_id,status)
       VALUES($1,$2,'PENDING')`,
      [outboxId, intentId],
    )
    await c.query(
      `INSERT INTO managed_decision_request(
        id,revision,idempotency_key,project_id,repo_id,managed_ticket_task_id,
        decision_key,kind,question,options,impact,action_category,input_digest,status
      ) VALUES($1,1,$2,$3,$3,$4,'health.decision','clarification','health?',
               '[{"id":"yes","text":"yes"},{"id":"no","text":"no"}]'::jsonb,
               '{}'::jsonb,'read_only',$5,'OPEN')`,
      [randomUUID(), `decision-${ticketId}`, repoId, ticketId, HASH],
    )
  })
}

beforeEach(clean)
afterAll(closePool)

describe('service health', () => {
  it('接管后旧实例的迟到心跳与失锁记录不能覆盖新实例', async () => {
    const previous = await acquireResidentLock('keel-service')
    if (!previous?.backendPid) throw new Error('未取得前一实例测试锁')
    const old = {
      component: 'service' as const,
      instanceId: randomUUID(),
      now: NOW,
      lockBackendPid: previous.backendPid,
    }
    try {
      await recordServiceHealth({ ...old, status: 'RUNNING' })
    } finally {
      await previous.release()
    }
    const replacement = await acquireResidentLock('keel-service')
    if (!replacement?.backendPid) throw new Error('接班实例未取得测试锁')
    const owner = randomUUID()
    try {
      await recordServiceHealth({
        ...old,
        instanceId: owner,
        lockBackendPid: replacement.backendPid,
        status: 'RUNNING',
      })
      await recordServiceHealth({ ...old, status: 'STOPPED' })
      await recordServiceHealth({ ...old, status: 'BLOCKED', reasonCode: 'RESIDENT_LOCK_LOST' })
      const row = await asOwner((c) =>
        c.query("SELECT status,instance_id FROM worker_health WHERE name='service'"),
      )
      expect(row.rows).toEqual([{ status: 'RUNNING', instance_id: owner }])
    } finally {
      await replacement.release()
    }
  })

  it('必需角色齐全时返回 healthy，且健康查询不改变队列表和心跳', async () => {
    await recordRequired()
    const before = await asOwner((c) =>
      c.query<{ count: number }>('SELECT count(*)::int AS count FROM worker_health'),
    )
    const status = await readServiceStatus({ now: NOW, staleAfterMs: 30_000 })
    const after = await asOwner((c) =>
      c.query<{ count: number }>('SELECT count(*)::int AS count FROM worker_health'),
    )

    expect(status.state).toBe('healthy')
    expect(status.ok).toBe(true)
    expect(status.missing_components).toEqual([])
    expect(status.components).toHaveLength(REQUIRED_SERVICE_COMPONENTS.length)
    expect(after.rows[0]?.count).toBe(before.rows[0]?.count)
    expect(status.pending).toEqual({
      decisions: 0,
      tickets: 0,
      workflows: 0,
      outbox: 0,
    })
  })

  it('缺失和 DEGRADED 角色都让状态变为 unhealthy，并暴露原因码', async () => {
    await recordRequired(NOW, 'RUNNING', 'checks')
    await recordServiceHealth({
      component: 'outbox',
      status: 'DEGRADED',
      now: NOW,
      reasonCode: 'AUTH_FAILED',
      detail: 'credential missing',
    })

    const status = await readServiceStatus({ now: NOW, staleAfterMs: 30_000 })
    expect(status.state).toBe('unhealthy')
    expect(status.ok).toBe(false)
    expect(status.missing_components).toEqual(['checks'])
    expect(
      status.components.find((component) => component.name === 'outbox')?.effective_status,
    ).toBe('DEGRADED')
    expect(status.components.find((component) => component.name === 'outbox')?.reason_code).toBe(
      'AUTH_FAILED',
    )
  })

  it('心跳超过阈值返回 STALE，而不是把失联说成健康', async () => {
    await recordRequired(NOW)
    const status = await readServiceStatus({ now: LATER, staleAfterMs: 5_000 })
    expect(status.state).toBe('unhealthy')
    expect(
      status.components.filter((component) => component.effective_status === 'STALE').length,
    ).toBe(REQUIRED_SERVICE_COMPONENTS.length)
  })

  it('显式关闭的 ingress 旧 STOPPED 行不会拖累必需角色健康', async () => {
    await recordRequired()
    await recordServiceHealth({
      component: 'ingress',
      status: 'STOPPED',
      now: NOW,
      checkpoint: {},
    })
    const status = await readServiceStatus({ now: NOW, staleAfterMs: 30_000 })
    expect(status.state).toBe('healthy')
    expect(status.components.some((component) => component.name === 'ingress')).toBe(true)
  })

  it('统计待决 decision、ticket、workflow 与 outbox 积压', async () => {
    await recordRequired()
    await seedQueues()

    const status = await readServiceStatus({ now: NOW, staleAfterMs: 30_000 })
    expect(status.pending.decisions).toBe(1)
    expect(status.pending.tickets).toBe(1)
    expect(status.pending.workflows).toBe(1)
    expect(status.pending.outbox).toBe(1)
    expect(status.queues.tickets.WAITING_HUMAN).toBe(1)
    expect(status.recovery.awaiting_human).toBe(1)
    expect(status.recovery.awaiting_tianwen).toBe(0)
    expect(status.recovery.uncertain_actions).toBe(0)
    expect(status.state).toBe('healthy')
  })

  it('启动 schema 检查在 JT-06 迁移缺失时失败，且不写数据', async () => {
    await expect(assertServiceSchema()).resolves.toBeUndefined()
    const rows = await asOwner((c) =>
      c.query<{ count: number }>('SELECT count(*)::int AS count FROM worker_health'),
    )
    expect(rows.rows[0]?.count).toBe(0)
  })

  it.each(['FAILED', 'BLOCKED', 'UNCERTAIN'])(
    '结案不删除历史 %s 动作，未知远端效果仍告警',
    async (status) => {
      await recordRequired()
      await seedQueues()
      await asOwner(async (c) => {
        // 插入已存在的历史事实，而非绕过状态转移触发器重写正在运行的动作。
        await c.query('DELETE FROM managed_action_outbox')
        await c.query(
          `INSERT INTO managed_action_outbox(id,action_intent_id,status)
        SELECT $1,id,$2 FROM managed_action_intent`,
          [randomUUID(), status],
        )
      })
      expect((await readServiceStatus({ now: NOW })).state).toBe('degraded')
      await asOwner((c) => c.query("UPDATE managed_ticket_task SET status='CANCELLED'"))
      const settled = await readServiceStatus({ now: NOW })
      expect(settled.queues.outbox[status]).toBe(1)
      expect(settled.dead_letter.outbox).toBe(0)
      expect(settled.recovery.blocked_actions).toBe(0)
      expect(settled.pending.outbox).toBe(Number(status === 'UNCERTAIN'))
      expect(settled.state).toBe(status === 'UNCERTAIN' ? 'degraded' : 'healthy')
    },
  )

  it('已取消工作流下的历史 FAILED ticket 不计入活跃 dead_letter，未取消时仍标记 degraded', async () => {
    await recordRequired()
    const repoId = randomUUID()
    const packageDigest = sha256CanonicalJson({})
    const cancelledWorkflowId = randomUUID()
    const cancelledTicketId = randomUUID()
    const cancelledNodeId = randomUUID()
    const activeTicketId = randomUUID()

    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo(id,provider,remote_url,default_branch)
         VALUES($1,'local',$2,'main')`,
        [repoId, `file:///tmp/health-cancelled-${repoId}`],
      )
      await c.query('INSERT INTO managed_package(digest,body) VALUES($1,$2::jsonb)', [
        packageDigest,
        '{}',
      ])
      await c.query(
        `INSERT INTO managed_workflow(
           id,repo_id,package_digest,repo_config_digest,baseline_commit,worktree_root,
           request,scope_paths,completion_target,status,current_graph_version
         ) VALUES($1,$2,$3,$4,$5,'/tmp/health-cancelled-wf','cancelled wf','["README.md"]'::jsonb,
                  'pr_ready','CANCELLED',1)`,
        [cancelledWorkflowId, repoId, packageDigest, HASH, 'c'.repeat(40)],
      )
      await c.query(
        `INSERT INTO managed_workflow_graph(workflow_id,version,plan_digest,plan)
         VALUES($1,1,$2,'{}'::jsonb)`,
        [cancelledWorkflowId, HASH],
      )
      await c.query(
        `INSERT INTO managed_ticket_task(
           id,repo_id,package_digest,ticket_id,ticket_title,baseline_commit,
           worktree_path,current_stage,status
         ) VALUES($1,$2,$3,'cancelled-failed-ticket','cancelled failed ticket',$4,
                  '/tmp/health-cancelled-wt','execute','FAILED')`,
        [cancelledTicketId, repoId, packageDigest, 'd'.repeat(40)],
      )
      await c.query(
        `INSERT INTO managed_workflow_node(
           id,workflow_id,graph_version,node_key,ticket_id,ticket_title,
           ticket_size,depends_on,scope_paths,acceptance,status,ticket_task_id
         ) VALUES($1,$2,1,'n1','cancelled-failed-ticket','cancelled failed ticket',
                  'S','[]'::jsonb,'["README.md"]'::jsonb,'["ok"]'::jsonb,'CANCELLED',$3)`,
        [cancelledNodeId, cancelledWorkflowId, cancelledTicketId],
      )
      const intent = randomUUID()
      await c.query(
        `INSERT INTO managed_action_intent(id,task_id,project_id,repo_id,action,remote_url,base_branch,head_branch,head_sha,diff_digest,environment,reversibility,affected_resources,pr_title,pr_body,idempotency_key)
        VALUES($1,$2,$3,$3,'push_and_pr','file:///tmp/example','main','ai/test',$4,$5,'local','reversible','["branch"]','test','test',$6)`,
        [intent, cancelledTicketId, repoId, 'a'.repeat(40), HASH, randomUUID()],
      )
      await c.query(
        "INSERT INTO managed_action_outbox(id,action_intent_id,status) VALUES($1,$2,'BLOCKED')",
        [randomUUID(), intent],
      )
    })

    const cleanStatus = await readServiceStatus({ now: NOW, staleAfterMs: 30_000 })
    expect(cleanStatus.queues.tickets.FAILED).toBe(1)
    expect(cleanStatus.queues.outbox.BLOCKED).toBe(1)
    expect(cleanStatus.recovery.blocked_actions).toBe(0)
    expect(cleanStatus.dead_letter.tickets).toBe(0)
    expect(cleanStatus.state).toBe('healthy')
    expect(cleanStatus.ok).toBe(true)

    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO managed_ticket_task(
           id,repo_id,package_digest,ticket_id,ticket_title,baseline_commit,
           worktree_path,current_stage,status
         ) VALUES($1,$2,$3,'active-failed-ticket','active failed ticket',$4,
                  '/tmp/health-active-wt','execute','FAILED')`,
        [activeTicketId, repoId, packageDigest, 'e'.repeat(40)],
      )
    })

    const degradedStatus = await readServiceStatus({ now: NOW, staleAfterMs: 30_000 })
    expect(degradedStatus.queues.tickets.FAILED).toBe(2)
    expect(degradedStatus.dead_letter.tickets).toBe(1)
    expect(degradedStatus.state).toBe('degraded')
  })

  it('单次 UNION ALL 批量健康统计准确暴露活跃未读全需求工作流数（spec_sync_incomplete）', async () => {
    await recordRequired()
    await seedQueues()
    const repoId = (await asOwner((c) => c.query<{ id: string }>('SELECT id FROM repo LIMIT 1')))
      .rows[0]?.id as string
    const pkgDigest = sha256CanonicalJson({})

    await asOwner(async (c) => {
      // 1 条活跃 incomplete（应计入）+ 1 条活跃 failed（应计入）+ 1 条终态 DONE incomplete（不应计入）
      await c.query(
        `INSERT INTO managed_workflow (
           id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
           request, scope_paths, completion_target, status, spec_sync_status
         ) VALUES
           (gen_random_uuid(), $1, $2, $3, $4, '/tmp/h-inc', 'inc', '["*"]'::jsonb, 'merged', 'RUNNING', 'incomplete'),
           (gen_random_uuid(), $1, $2, $3, $4, '/tmp/h-fail', 'fail', '["*"]'::jsonb, 'merged', 'READY', 'failed'),
           (gen_random_uuid(), $1, $2, $3, $4, '/tmp/h-done', 'done', '["*"]'::jsonb, 'merged', 'DONE', 'incomplete')`,
        [repoId, pkgDigest, HASH, 'f'.repeat(40)],
      )
    })

    const status = await readServiceStatus({ now: NOW, staleAfterMs: 30_000 })
    expect(status.recovery.spec_sync_incomplete).toBe(2)
    expect(status.queues.workflows.RUNNING).toBe(1)
    expect(status.queues.workflows.DONE).toBe(1)
  })
})
