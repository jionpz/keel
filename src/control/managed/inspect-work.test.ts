import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ManagedTicketTask, ManagedWorkflow } from '../../contracts/managed.js'
import { asOwner, closePool } from '../../fact/db.js'
import { inspectPullRequest } from '../../fact/inspect-pull-request.js'
import { inspectWork } from './inspect-work.js'

vi.mock('../../fact/inspect-pull-request.js', () => ({ inspectPullRequest: vi.fn() }))

const BASELINE = 'a'.repeat(40)
const OTHER_SHA = 'b'.repeat(40)
const DIGEST = 'd'.repeat(64)
const NOW = '2026-10-01T12:00:00.000Z'
const REMOTE = 'https://github.com/Acme/Widget.git'
const PR = 'https://github.com/Acme/Widget/pull/42'

async function seedRepo(remote = REMOTE, contract: object | null = null): Promise<string> {
  const id = randomUUID()
  await asOwner((c) =>
    c.query(
      "INSERT INTO repo(id,provider,remote_url,default_branch,verification_contract) VALUES($1,'github',$2,'main',$3)",
      [id, remote, contract],
    ),
  )
  return id
}

async function seedTicket(
  repoId: string,
  status: ManagedTicketTask['status'] = 'READY',
  target: ManagedTicketTask['completion_target'] = 'branch_ready',
): Promise<string> {
  const id = randomUUID()
  await asOwner((c) =>
    c.query(
      `INSERT INTO managed_ticket_task(id,repo_id,package_digest,ticket_id,ticket_title,baseline_commit,
       worktree_path,current_stage,status,completion_target,updated_at)
     VALUES($1,$2,$3,$1::uuid::text,'fixture',$4,'/tmp/internal-fixture','land',$5,$6,$7)`,
      [id, repoId, DIGEST, BASELINE, status, target, NOW],
    ),
  )
  return id
}

async function seedWorkflow(
  repoId: string,
  externalIssue: string,
  status: ManagedWorkflow['status'] = 'DONE',
): Promise<string> {
  const id = randomUUID()
  await asOwner(async (c) => {
    await c.query(
      `INSERT INTO managed_workflow(id,repo_id,package_digest,repo_config_digest,baseline_commit,
         worktree_root,request,scope_paths,external_issue,completion_target,status,current_graph_version,updated_at)
       VALUES($1,$2,$3,$3,$4,'/tmp/internal-fixture','fixture','["*"]',$5,'merged',$6,2,$7)`,
      [id, repoId, DIGEST, BASELINE, externalIssue, status, NOW],
    )
    await c.query(
      `INSERT INTO managed_workflow_graph(workflow_id,version,plan_digest,plan,status)
       VALUES($1,1,$2,'{}','SUPERSEDED'),($1,2,$2,'{}','COMMITTED')`,
      [id, DIGEST],
    )
  })
  return id
}

async function seedNode(
  workflow: string,
  graph: number,
  task: string,
  issue: string,
  status: string,
) {
  await asOwner((c) =>
    c.query(
      `INSERT INTO managed_workflow_node(id,workflow_id,graph_version,node_key,ticket_id,external_issue,
       ticket_title,ticket_size,depends_on,scope_paths,acceptance,ticket_task_id,status)
     VALUES($1,$2,$3,'node',$4::uuid::text,$5,'fixture','XS','[]','[]','[]',$4,$6)`,
      [randomUUID(), workflow, graph, task, issue, status],
    ),
  )
}

async function seedCheckTarget(
  repo: string,
  task: string,
  options: {
    readonly head?: string
    readonly number?: number
    readonly status?: 'READY' | 'PENDING'
    readonly created?: string
  } = {},
) {
  const policy = randomUUID()
  const action = randomUUID()
  const permit = randomUUID()
  const target = randomUUID()
  const number = options.number ?? 42
  const head = options.head ?? BASELINE
  await asOwner(async (c) => {
    await c.query(
      `INSERT INTO managed_delegation_policy(id,policy_id,version,project_id,approved_by_owner,approved_at,valid_from,rules)
       VALUES($1,$1::uuid::text,1,$2,'owner',$3,$3,'[{}]')`,
      [policy, repo, NOW],
    )
    await c.query(
      `INSERT INTO managed_action_intent(id,task_id,project_id,repo_id,action,remote_url,base_branch,
         head_branch,head_sha,diff_digest,environment,reversibility,affected_resources,pr_title,pr_body,idempotency_key)
       VALUES($1,$2,$3,$3,'push_and_pr',$4,'main','ai/fixture',$5,$6,'test','reversible','["branch"]',
         'fixture','fixture',$1::uuid::text)`,
      [action, task, repo, REMOTE, head, DIGEST],
    )
    await c.query(
      `INSERT INTO managed_execution_permit(id,action_intent_id,project_id,repo_id,action,authorization_kind,
         authorization_id,authorization_version,authorization_rule_id,authorization_digest,expected_sha,diff_digest,
         target_digest,required_checks,environment,idempotency_key,issued_at,expires_at)
       VALUES($1,$2,$3,$3,'push_and_pr','delegation_policy',$4,1,'fixture',$5,$6,$5,$5,
         '["bound-check"]','test',$1::uuid::text,$7,$7::timestamptz+interval '1 hour')`,
      [permit, action, repo, policy, DIGEST, head, NOW],
    )
    await c.query(
      `INSERT INTO managed_check_target(id,action_intent_id,permit_id,task_id,project_id,repo_id,remote_url,
         base_branch,head_branch,head_sha,diff_digest,authorization_id,authorization_version,pr_number,
         pr_url,required_checks,status,deadline_at,created_at,last_observed_at,evidence_digest)
       VALUES($1,$2,$3,$4,$5,$5,$6,'main','ai/fixture',$7,$8,$9,1,$10,$11,'["bound-check"]',$12,
         $13::timestamptz+interval '1 hour',$13,
         CASE WHEN $12='READY' THEN $13::timestamptz END,
         CASE WHEN $12='READY' THEN $8 END)`,
      [
        target,
        action,
        permit,
        task,
        repo,
        REMOTE,
        head,
        DIGEST,
        policy,
        number,
        `https://github.com/ACME/Widget/pull/${number}`,
        options.status ?? 'READY',
        options.created ?? NOW,
      ],
    )
  })
  return target
}

function observePr(headSha = BASELINE, disposition: 'OPEN' | 'CLOSED' = 'OPEN') {
  vi.mocked(inspectPullRequest).mockResolvedValue({
    ok: true,
    value: {
      number: 42,
      disposition,
      headSha,
      checks: { 'bound-check': { status: 'success', check_run: '123' } },
    },
  })
}

beforeEach(async () => {
  vi.resetAllMocks()
  await asOwner(async (c) => {
    await c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE')
    await c.query(`INSERT INTO managed_package(digest,body) VALUES($1,'{}')`, [DIGEST])
  })
})
afterAll(closePool)

describe('inspectWork 持久工作项', () => {
  it('保留父 Issue、历史子 Issue 和当前图，仓库隔离且按 GitHub 大小写语义匹配', async () => {
    const repo = await seedRepo()
    const unrelated = await seedRepo('https://github.com/Other/Widget.git')
    const workflow = await seedWorkflow(repo, 'ACME/Widget#42')
    await seedWorkflow(unrelated, 'acme/widget#42')
    const historical = await seedTicket(repo, 'FAILED', 'merged')
    await seedNode(workflow, 1, historical, 'acme/WIDGET#17', 'FAILED')
    const current = await seedTicket(repo, 'DONE', 'merged')
    await seedNode(workflow, 2, current, '#18', 'ARCHIVED')

    const root = await inspectWork('https://GITHUB.COM/acme/widget/issues/42')
    expect(root).toEqual({
      version: 1,
      ok: true,
      value: {
        kind: 'issue',
        ref: 'https://github.com/Acme/Widget/issues/42',
        managed: {
          ref: `workflow:${workflow}`,
          completion_target: 'merged',
          raw_status: 'DONE',
          lifecycle: 'DONE',
          responsibility: 'none',
          next_step: expect.any(String),
          evidence: { updated_at: NOW, graph_version: 2, nodes: { ARCHIVED: 1 } },
        },
      },
    })
    expect(await inspectWork('https://github.com/ACME/Widget/issues/17')).toMatchObject({
      ok: true,
      value: {
        managed: {
          ref: `ticket:${historical}`,
          lifecycle: 'FAILED',
          evidence: { node: { graph_version: 1 } },
        },
      },
    })
    expect(await inspectWork('https://github.com/Acme/Widget/issues/18')).toMatchObject({
      ok: true,
      value: { managed: { ref: `ticket:${current}`, lifecycle: 'DONE' } },
    })
    expect(await inspectWork(`ticket:${workflow}`)).toMatchObject({
      ok: false,
      error: { reason: 'not_found' },
    })
    expect(inspectPullRequest).not.toHaveBeenCalled()
  })

  it('有界列出所有 Issue 映射类型并保留歧义', async () => {
    const repo = await seedRepo()
    const first = await seedWorkflow(repo, 'Acme/widget#42')
    const other = await seedWorkflow(repo, 'https://github.com:443/ACME/Widget/issues/42/')
    const task = await seedTicket(repo)
    await seedNode(first, 1, task, '#42', 'FAILED')
    expect(await inspectWork('https://github.com/acme/widget/issues/42')).toMatchObject({
      ok: false,
      error: {
        reason: 'ambiguous_ref',
        retryable: false,
        candidates: [`workflow:${first}`, `workflow:${other}`, `ticket:${task}`].sort(),
      },
    })
    for (let i = 0; i < 7; i++) await seedWorkflow(repo, 'acme/widget#42')
    expect(await inspectWork('https://github.com/acme/widget/issues/42')).toMatchObject({
      ok: false,
      error: { reason: 'ambiguous_ref', candidates: { length: 8 }, candidates_truncated: true },
    })
  })

  it('待决任务只展示当前请求版本和有界脱敏的选项', async () => {
    const repo = await seedRepo()
    const task = await seedTicket(repo, 'WAITING_HUMAN', 'merged')
    const workflow = await seedWorkflow(repo, 'acme/widget#42', 'WAITING_HUMAN')
    await seedNode(workflow, 2, task, '#18', 'WAITING_HUMAN')
    const decision = randomUUID()
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO managed_decision_request(id,revision,idempotency_key,project_id,repo_id,managed_ticket_task_id,
           decision_key,kind,question,options,impact,action_category,input_digest,status)
         VALUES($1,1,'fixture-r1',$2,$2,$3,'merge.redline','approval','old revision',$4,'{}','merge_pr.redline',$5,'SUPERSEDED'),
               ($1,2,'fixture-r2',$2,$2,$3,'merge.redline','approval',$6,$4,'{}','merge_pr.redline',$5,'WAITING_HUMAN')`,
        [
          decision,
          repo,
          task,
          JSON.stringify([
            { id: 'approve', text: 'Approve' },
            { id: 'reject', text: 'Reject' },
          ]),
          DIGEST,
          `Confirm redline fixture password=not-a-real-secret ${'detail '.repeat(50)}`,
        ],
      )
      await c.query(
        'UPDATE managed_ticket_task SET pending_decision_id=$1,pending_decision_revision=2 WHERE id=$2',
        [decision, task],
      )
    })
    for (const ref of [`ticket:${task.toUpperCase()}`, `workflow:${workflow}`]) {
      const result = await inspectWork(ref)
      expect(result).toMatchObject({
        ok: true,
        value: {
          managed: {
            lifecycle: 'NEEDS_OWNER',
            responsibility: 'owner',
            owner_decisions: [
              {
                ticket: `ticket:${task}`,
                request_id: decision,
                revision: 2,
                action_category: 'merge_pr.redline',
                excerpt: expect.stringMatching(/^Confirm.*password=\*\*\*.*…$/),
                options: [
                  { id: 'approve', text: 'Approve' },
                  { id: 'reject', text: 'Reject' },
                ],
              },
            ],
          },
        },
      })
      expect(JSON.stringify(result)).not.toMatch(
        /old revision|not-a-real-secret|fixture-r2|lease|internal-fixture/,
      )
    }
  })

  it('区分等待合并和归档，用正在冷却的 READY 投影等待', async () => {
    const repo = await seedRepo()
    const prReady = await seedTicket(repo, 'PR_READY', 'merged')
    const merged = await seedTicket(repo, 'MERGED', 'merged')
    const cooling = await seedTicket(repo)
    await asOwner((c) =>
      c.query(`UPDATE managed_ticket_task SET handoff=$1 WHERE id=$2`, [
        { infra_backoff: { retry_after: '2099-01-01T00:00:00Z' } },
        cooling,
      ]),
    )
    expect(await inspectWork(`ticket:${prReady}`)).toMatchObject({
      ok: true,
      value: {
        managed: {
          raw_status: 'PR_READY',
          lifecycle: 'WAITING',
          responsibility: 'delivery_gateway',
        },
      },
    })
    expect(await inspectWork(`ticket:${merged}`)).toMatchObject({
      ok: true,
      value: {
        managed: { raw_status: 'MERGED', lifecycle: 'WAITING', responsibility: 'delivery_gateway' },
      },
    })
    expect(await inspectWork(`ticket:${cooling}`)).toMatchObject({
      ok: true,
      value: {
        managed: {
          raw_status: 'READY',
          lifecycle: 'WAITING',
          responsibility: 'task_agent',
          next_step: expect.stringContaining('2099-01-01T00:00:00.000Z'),
          evidence: { liveness: { liveness_state: 'valid_wait', anomaly: null } },
        },
      },
    })
  })
})

describe('inspectWork PR 快照与 local binding', () => {
  it('通过仓库契约读取无 ticket 的 PR 并只传远端检查名称', async () => {
    const repoId = await seedRepo(REMOTE, {
      version: '1',
      checks: [
        { id: 'local-check', kind: 'local', argv: ['pnpm', 'test'] },
        { id: 'bound-check', kind: 'remote', name: 'bound-check' },
      ],
    })
    observePr()
    expect(await inspectWork(PR)).toMatchObject({
      ok: true,
      value: {
        kind: 'pr',
        managed: null,
        binding: 'unmanaged',
        required_checks_source: 'repo',
        pr: { disposition: 'OPEN', headSha: BASELINE },
      },
    })
    expect(inspectPullRequest).toHaveBeenCalledExactlyOnceWith({
      repoId,
      remoteUrl: REMOTE,
      number: 42,
      requiredChecks: ['bound-check'],
    })
  })

  it('同一 ticket 的多个 target 可消歧，过期的本地 PR_READY 保留为 raw_state', async () => {
    const repoId = await seedRepo(REMOTE, {
      version: '1',
      checks: [{ id: 'repo-check', kind: 'remote', name: 'repo-default' }],
    })
    const task = await seedTicket(repoId, 'PR_READY', 'pr_ready')
    await seedCheckTarget(repoId, task, { head: OTHER_SHA, created: '2026-10-01T11:00:00.000Z' })
    const target = await seedCheckTarget(repoId, task)
    observePr(OTHER_SHA)
    expect(await inspectWork(PR)).toMatchObject({
      ok: true,
      value: {
        binding: 'head_mismatch',
        required_checks_source: 'target',
        managed: {
          ref: `ticket:${task}`,
          raw_status: 'PR_READY',
          lifecycle: 'WAITING',
          evidence: { check_target: { id: target, head_sha: BASELINE, status: 'READY' } },
        },
        pr: { disposition: 'OPEN', headSha: OTHER_SHA },
      },
    })
    expect(inspectPullRequest).toHaveBeenCalledExactlyOnceWith({
      repoId,
      remoteUrl: REMOTE,
      number: 42,
      requiredChecks: ['bound-check'],
    })
    expect(await inspectWork(`ticket:${task}`)).toMatchObject({
      ok: true,
      value: {
        managed: {
          evidence: {
            check_target: {
              pr_ref: 'https://github.com/ACME/Widget/pull/42',
              evidence_digest: DIGEST,
              observed_at: NOW,
            },
          },
        },
      },
    })
    observePr()
    expect(await inspectWork(PR)).toMatchObject({
      ok: true,
      value: { binding: 'same_head', managed: { raw_status: 'PR_READY', lifecycle: 'DONE' } },
    })
    observePr(BASELINE, 'CLOSED')
    expect(await inspectWork(PR)).toMatchObject({
      ok: true,
      value: {
        binding: 'same_head',
        managed: { raw_status: 'PR_READY', lifecycle: 'WAITING' },
        pr: { disposition: 'CLOSED' },
      },
    })
  })

  it('保留同 ticket 旧 PR，读取远端时标记历史绑定', async () => {
    const repo = await seedRepo()
    const task = await seedTicket(repo, 'PR_READY', 'pr_ready')
    const oldTarget = await seedCheckTarget(repo, task)
    await seedCheckTarget(repo, task, {
      head: OTHER_SHA,
      number: 43,
      created: '2026-10-02T12:00:00.000Z',
    })
    observePr()
    expect(await inspectWork(PR)).toMatchObject({
      ok: true,
      value: {
        binding: 'historical',
        managed: { lifecycle: 'WAITING', evidence: { check_target: { id: oldTarget } } },
      },
    })
  })

  it('不同 ticket 绑定同一 PR 返回 typed 候选，停止远端查询', async () => {
    const repo = await seedRepo()
    const first = await seedTicket(repo)
    const second = await seedTicket(repo)
    await seedCheckTarget(repo, first)
    await seedCheckTarget(repo, second)
    expect(await inspectWork(PR)).toMatchObject({
      ok: false,
      error: {
        reason: 'ambiguous_ref',
        retryable: false,
        candidates: [`ticket:${first}`, `ticket:${second}`].sort(),
      },
    })
    expect(inspectPullRequest).not.toHaveBeenCalled()
  })

  it('#511 对带需求账本与根验证事件的工作流展示逐项义务与 root_verification 证据', async () => {
    const repo = await seedRepo()
    const workflow = await seedWorkflow(repo, 'acme/widget#511', 'DONE')
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO managed_workflow_event(workflow_id,type,payload)
         VALUES($1,'ManagedWorkflowObligationLedgerUpdated',$2::jsonb)`,
        [
          workflow,
          JSON.stringify({
            ledger_revision: 2,
            source_revision: 2,
            source_kind: 'intake',
            completion_target: 'merged',
            obligations: [
              {
                obligation_id: 'obl-511a',
                text: '导出 CSV 幂等',
                text_digest: '1'.repeat(64),
                origin: 'acceptance_section',
                status: 'ACTIVE',
                source_kind: 'intake',
                source_revision: 1,
                source_ref: {
                  source_revision: 1,
                  source_kind: 'intake',
                  source_digest: '2'.repeat(64),
                  section_heading: '验收标准',
                  line_start: 1,
                  line_end: 1,
                  char_start: 0,
                  char_end: 10,
                },
                min_valid_ledger_revision: 1,
                assigned_node_keys: ['main'],
                assigned_node_ids: ['00000000-0000-4000-8000-000000000001'],
                satisfied_by: null,
              },
            ],
            non_goals: [],
            reason: 'test',
            updated_at: NOW,
          }),
        ],
      )
      await c.query(
        `INSERT INTO managed_workflow_event(workflow_id,type,payload)
         VALUES($1,'ManagedWorkflowRootVerificationPassed',$2::jsonb)`,
        [
          workflow,
          JSON.stringify({
            status: 'PASSED',
            graph_version: 2,
            ledger_revision: 2,
            completion_target: 'merged',
            integrated_commit: BASELINE,
            reused_single_node: true,
            items: [],
            verified_at: NOW,
          }),
        ],
      )
    })
    const res = await inspectWork(`workflow:${workflow}`)
    expect(res).toMatchObject({
      ok: true,
      value: {
        kind: 'workflow',
        managed: {
          evidence: {
            graph_version: 2,
            obligations: {
              ledger_revision: 2,
              active: 1,
              uncovered: 0,
              stale: 0,
            },
            root_verification: {
              status: 'PASSED',
              integrated_commit: BASELINE,
              reused_single_node: true,
            },
          },
        },
      },
    })
  })

  it('#512 inspectWork 为非终态与暂停工作流/工单展示下一步与最后进展（过滤纯心跳）', async () => {
    const repo = await seedRepo()
    const workflow = await seedWorkflow(repo, 'acme/widget#512', 'READY')
    const task = await seedTicket(repo, 'READY', 'merged')
    await seedNode(workflow, 2, task, '#512-1', 'PR_READY')
    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_ticket_task SET created_at='2026-10-01T11:00:00.000Z' WHERE id=$1`,
        [task],
      )
      await c.query(
        `INSERT INTO managed_workflow_event(workflow_id,type,payload,occurred_at)
         VALUES($1,'ManagedWorkflowGraphCommitted','{}'::jsonb,'2026-10-01T11:55:00.000Z')`,
        [workflow],
      )
      await c.query(
        `INSERT INTO managed_ticket_event(task_id,type,payload,occurred_at)
         VALUES($1,'ManagedTicketStageCompleted','{"stage":"land"}'::jsonb,'2026-10-01T11:58:00.000Z'),
               ($1,'ManagedTicketProgress','{"kind":"heartbeat"}'::jsonb,'2026-10-01T11:59:30.000Z')`,
        [task],
      )
    })

    const wfRes = await inspectWork(`workflow:${workflow}`)
    expect(wfRes).toMatchObject({
      ok: true,
      value: {
        kind: 'workflow',
        managed: {
          next_step: expect.stringContaining('归档'),
          evidence: {
            last_progress: {
              at: '2026-10-01T11:58:00.000Z',
              event: 'ManagedTicketStageCompleted',
              node_key: 'node',
            },
          },
        },
      },
    })

    const tkRes = await inspectWork(`ticket:${task}`)
    expect(tkRes).toMatchObject({
      ok: true,
      value: {
        kind: 'ticket',
        managed: {
          next_step: expect.any(String),
          evidence: {
            liveness: {
              last_progress_at: '2026-10-01T11:58:00.000Z',
              next_eligible_action: 'claim_stage',
              owner: 'ticket_worker',
            },
          },
        },
      },
    })
  })
})
