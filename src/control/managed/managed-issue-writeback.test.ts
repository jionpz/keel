import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { err, makeError, ok } from '../../contracts/errors.js'
import type { IssueComment, IssueGateway } from '../../contracts/issue-gateway.js'
import { ZERO_USAGE } from '../../contracts/types.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import type { DelegationPolicyVersion } from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { drainIssueWriteback, enqueueManagedWorkflowWriteback } from '../issue-writeback.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { runCheckGatewayOnce } from './check-gateway.js'
import {
  escalateDecisionRequestInTx,
  openDecisionRequestForTicket,
  recordDelegationPolicy,
  resolveTianwenProposalInTx,
  submitTianwenProposal,
} from './decision-store.js'
import type { ManagedTicketWorker } from './ticket-runtime.js'
import { diffDigest } from './ticket-workspace.js'
import { cancelManagedWorkflow } from './workflow-control.js'
import {
  commitManagedWorkflowPlan,
  createManagedWorkflow,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 30_000 })

const run = promisify(execFile)
const PAST = '2025-01-01T00:00:00Z'
const NOW = '2026-12-04T09:00:00Z'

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

async function head(cwd: string): Promise<string> {
  return git(cwd, 'rev-parse', 'HEAD')
}

async function commitFile(cwd: string, path: string, body: string): Promise<string> {
  await mkdir(dirname(join(cwd, path)), { recursive: true })
  await writeFile(join(cwd, path), body)
  await git(cwd, 'add', path)
  await git(cwd, 'commit', '-m', `update ${path}`)
  return head(cwd)
}

function makeGateway() {
  const comments: IssueComment[] = []
  const create = vi.fn(async (_remote: string, _number: number, body: string) => {
    const comment: IssueComment = {
      id: Math.max(100, ...comments.map((item) => item.id)) + 1,
      body,
      author: 'keel-bot',
      createdAt: NOW,
    }
    comments.push(comment)
    return ok(comment)
  })
  const close = vi.fn(async () => ok(undefined))
  const listed = vi.fn(async () => ok({ comments: [...comments], truncated: false }))
  const api: IssueGateway = {
    createIssueComment: create,
    closeIssue: close,
    listIssueComments: listed,
    issueActor: async () => ok('keel-bot'),
  }
  return { api, comments, create, close, listed }
}

describe('managed workflow GitHub issue 回写（T4 / #217）', () => {
  const tempRoots: string[] = []

  beforeEach(async () => {
    await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
  })

  afterEach(async () => {
    for (const root of tempRoots.splice(0)) {
      await rm(root, { recursive: true, force: true })
    }
  })

  afterAll(closePool)

  async function seedWorkflow(
    writeback: 'off' | 'comment' | 'comment_and_close',
    options: {
      readonly externalIssue?: string | null
      readonly completionTarget?: 'branch_ready' | 'pr_ready' | 'merged'
      readonly commitPlan?: boolean
    } = {},
  ) {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'keel-managed-wb-')))
    tempRoots.push(base)
    const origin = join(base, 'origin.git')
    const repo = join(base, 'repo')
    const worktreeRoot = join(base, 'worktrees')

    await run('git', ['init', '--bare', '-b', 'main', origin])
    await run('git', ['clone', origin, repo])
    await git(repo, 'config', 'user.name', 'Keel Test')
    await git(repo, 'config', 'user.email', 'keel@example.test')
    await git(repo, 'config', 'commit.gpgsign', 'false')
    await commitFile(repo, 'src/README.md', '# fixture\n')
    await git(repo, 'push', 'origin', 'main')

    const repoId = randomUUID()
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(id, provider, remote_url, default_branch, local_path, issue_writeback)
         VALUES($1, 'github', 'https://github.com/acme/widget.git', 'main', $2, $3)`,
        [repoId, repo, writeback],
      ),
    )

    const packagePath = join(base, 'route-package.json')
    await writeFile(
      packagePath,
      JSON.stringify(
        fixtureRoutePackage({ completionTarget: options.completionTarget ?? 'pr_ready' }),
      ),
    )

    const externalIssue =
      options.externalIssue === undefined ? 'acme/widget#42' : options.externalIssue
    const created = await createManagedWorkflow(repoId, packagePath, 'deliver managed feature', {
      scopePaths: ['src'],
      worktreeRoot,
      ...(externalIssue === null ? {} : { externalIssue }),
    })
    if (!created.ok) throw new Error(created.error.detail)
    const workflowId = created.value

    if (options.commitPlan) {
      const committed = await commitManagedWorkflowPlan(workflowId, fixtureRoutePlan('S', 1))
      if (!committed.ok) throw new Error(committed.error.detail)
    }

    return { base, origin, repo, worktreeRoot, repoId, workflowId, packagePath }
  }

  it("issue_writeback = 'off' 时不入队、不发送", async () => {
    const seeded = await seedWorkflow('off')
    const gw = makeGateway()
    const idleWorker: ManagedTicketWorker = {
      harness: 'pi',
      toolInventory: ['read'],
      run: async () => ({ ok: true, value: { output: {} as never, usage: ZERO_USAGE } }),
    }

    await tickManagedWorkflow(idleWorker, seeded.workflowId)
    await cancelManagedWorkflow(seeded.workflowId, 0, 'stop while off', NOW)

    const queued = await asRole('keel_control', (c) =>
      c.query('SELECT id FROM issue_delivery WHERE managed_workflow_id=$1', [seeded.workflowId]),
    )
    expect(queued.rowCount).toBe(0)
    expect(await drainIssueWriteback(gw.api, NOW, { workflowId: seeded.workflowId })).toBe(0)
    expect(gw.listed).not.toHaveBeenCalled()
    expect(gw.create).not.toHaveBeenCalled()
    expect(gw.close).not.toHaveBeenCalled()
  })

  it('全部 7 类事件节点入队、正文准确、标记与幂等去重有效，且 comment_and_close 不误关 issue', async () => {
    const seeded = await seedWorkflow('comment_and_close', {
      completionTarget: 'pr_ready',
      commitPlan: true,
    })
    const gw = makeGateway()

    const stageWorker: ManagedTicketWorker = {
      harness: 'pi',
      toolInventory: [
        'read',
        'grep',
        'find',
        'ls',
        'edit',
        'write',
        'bash',
        'Agent',
        'web_search',
        'fetch_content',
      ],
      run: async (input) => {
        if (input.stage === 'execute') {
          const sha = await commitFile(input.workspace_path, 'src/impl.ts', 'export const ok = 1\n')
          return {
            ok: true,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: 'exec done',
                commit: sha,
                worktree_head: sha,
              } as never,
              usage: ZERO_USAGE,
            },
          }
        }
        const sha = await head(input.workspace_path)
        if (input.stage === 'verify') {
          return {
            ok: true,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'verify done',
                worktree_head: sha,
                checks: [
                  {
                    command: 'test',
                    exit_code: 0,
                    passed: true,
                    output_digest: sha256Text('ok'),
                    output_excerpt: 'ok',
                  },
                ],
              } as never,
              usage: ZERO_USAGE,
            },
          }
        }
        if (input.stage === 'review') {
          const digest = await diffDigest(input.workspace_path, input.baseline_commit, sha)
          if (!digest.ok) throw new Error(digest.error.detail)
          return {
            ok: true,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'review',
                status: 'completed',
                summary: 'review done',
                review: {
                  reviewed_commit: sha,
                  diff_digest: digest.value,
                  findings: [],
                },
              } as never,
              usage: ZERO_USAGE,
            },
          }
        }
        const branch = await git(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
        return {
          ok: true,
          value: {
            output: {
              schema_version: '1.0',
              stage: 'land',
              status: 'completed',
              summary: 'land done',
              land: {
                branch,
                commit: sha,
                action_intent: {
                  kind: 'push_and_pr',
                  remote: 'origin',
                  pr_title: 'feat: managed writeback fixture',
                  pr_body: 'fixture body',
                },
              },
            } as never,
            usage: ZERO_USAGE,
          },
        }
      },
    }

    // 1) accepted 已在 createManagedWorkflow 入队；推进到 WAITING_GATEWAY（pr_opened）
    let reachedGateway = false
    const tickLog: unknown[] = []
    for (let i = 0; i < 20; i++) {
      const t = await tickManagedWorkflow(stageWorker, seeded.workflowId)
      tickLog.push(t.ok ? t.value : t.error)
      if (!t.ok) throw new Error(t.error.detail)
      if (t.value === null) break
      if (t.value.status === 'WAITING_GATEWAY') {
        reachedGateway = true
        break
      }
    }
    expect({ reachedGateway, tickLog }).toMatchObject({ reachedGateway: true })
    const [nodeRow] = (
      await asRole('keel_control', (c) =>
        c.query<{ ticket_task_id: string }>(
          'SELECT ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1',
          [seeded.workflowId],
        ),
      )
    ).rows
    const taskId = nodeRow?.ticket_task_id ?? ''
    expect(taskId).not.toBe('')

    // 在 action-gateway 执行期间插入一个 PROCESSING -> WAITING_HUMAN 决策验证（先不触发，升级后才触发）
    const processingReq = await openDecisionRequestForTicket(
      {
        task_id: taskId,
        repo_id: seeded.repoId,
        stage: 'land',
        attempt: 1,
        decision_key: 'need-human-check',
        kind: 'clarification',
        question: '请确认是否继续合并分支？',
        options: ['批准合并', '停止等待'],
        action_category: 'code_edit',
        impact: {
          environment: 'local',
          reversibility: 'reversible',
          affected_resources: ['src/impl.ts'],
        },
        workflow_digest: sha256Text('pkg'),
        initial_status: 'PROCESSING',
      },
      NOW,
    )
    expect(processingReq.ok).toBe(true)
    if (!processingReq.ok) return
    const beforeEscalation = await asRole('keel_control', (c) =>
      c.query("SELECT id FROM issue_delivery WHERE event_name='waiting_human'"),
    )
    expect(beforeEscalation.rowCount).toBe(0)

    await asRole('keel_control', (c) =>
      escalateDecisionRequestInTx(
        c,
        processingReq.value.id,
        processingReq.value.revision,
        '涉及受保护范围，需要人工拍板',
        NOW,
      ),
    )
    await asRole('keel_control', (c) =>
      c.query("UPDATE managed_decision_request SET status='CANCELLED', updated_at=$2 WHERE id=$1", [
        processingReq.value.id,
        NOW,
      ]),
    )

    // 再测试天问提案落为 WAITING_HUMAN（通过 acceptProposalInTx）
    const req2 = await openDecisionRequestForTicket(
      {
        task_id: taskId,
        repo_id: seeded.repoId,
        stage: 'land',
        attempt: 2,
        decision_key: 'tianwen-escalate-check',
        kind: 'clarification',
        question: '如何处理并发缓存策略？',
        options: ['保持内存锁', '改用数据库锁'],
        action_category: 'code_edit',
        impact: {
          environment: 'local',
          reversibility: 'reversible',
          affected_resources: ['src/impl.ts'],
        },
        workflow_digest: sha256Text('pkg'),
        initial_status: 'PROCESSING',
      },
      NOW,
    )
    if (!req2.ok) throw new Error(req2.error.detail)
    const proposal = await submitTianwenProposal(
      req2.value.id,
      req2.value.revision,
      {
        schema_version: '1.0',
        request_id: req2.value.id,
        request_revision: req2.value.revision,
        input_digest: req2.value.input_digest,
        recommendation: 'answer',
        answer_option_id: req2.value.options[0]?.id ?? 'option-1',
        rationale: '缺少委托策略授权，建议人工确认',
        claimed_evidence_grade: 'E0',
        basis_refs: [],
        observed_fact_refs: [],
        assumptions: [],
        alternatives: [],
        unresolved_conflicts: [],
        missing_authority: [],
      },
      NOW,
    )
    if (!proposal.ok) throw new Error(proposal.error.detail)
    const resolvedReq2 = await asRole('keel_control', (c) =>
      resolveTianwenProposalInTx(
        c,
        req2.value.id,
        req2.value.revision,
        proposal.value,
        randomUUID(),
        NOW,
      ),
    )
    expect(resolvedReq2).toMatchObject({ ok: true, value: { disposition: 'owner_required' } })
    await asRole('keel_control', (c) =>
      c.query("UPDATE managed_decision_request SET status='CANCELLED', updated_at=$2 WHERE id=$1", [
        req2.value.id,
        NOW,
      ]),
    )

    // 2) 配置委托策略使 action-gateway 真正创建 PR -> 触发 pr_opened；随后 check-gateway 触发 checks_passed
    const policy: DelegationPolicyVersion = {
      schema_version: '1.0',
      id: randomUUID(),
      policy_id: 'fixture-delivery',
      version: 1,
      project_id: seeded.repoId,
      approved_by_owner: 'owner',
      approved_at: PAST,
      valid_from: PAST,
      created_at: PAST,
      rules: [
        {
          id: 'push-pr',
          decision_kinds: ['approval'],
          actions: ['push_and_pr'],
          resource_selectors: ['*'],
          environments: ['production'],
          reversibility: 'reversible',
          impact_limits: {
            environments: ['production'],
            reversibilities: ['reversible'],
            max_affected_resources: 8,
          },
          budget_limits: {},
          required_evidence: [],
          required_checks: ['test'],
          mode: 'delegated',
        },
      ],
    }
    expect(await recordDelegationPolicy(policy)).toMatchObject({ ok: true })
    const worktree = join(seeded.worktreeRoot, `${seeded.workflowId.slice(0, 8)}-ticket-1`)
    const sha = await head(worktree)
    const branch = await git(worktree, 'branch', '--show-current')
    const prUrl = 'https://github.com/acme/widget/pull/99'

    expect(
      await runActionGatewayOnce({
        push: {
          async push(input) {
            return ok({ headSha: input.headSha, created: true })
          },
          async inspect() {
            return ok({ state: 'present' as const, headSha: sha })
          },
        },
        pullRequests: {
          async createPullRequest() {
            return ok({ number: 99, url: prUrl, created: true })
          },
        },
      }),
    ).toMatchObject({ ok: true, value: { status: 'SUCCEEDED' } })

    expect(
      await runCheckGatewayOnce({
        checks: {
          async observeRequiredChecks(input) {
            return ok({
              ...input,
              repo: 'acme/widget',
              prUrl,
              prState: 'open',
              headBranch: branch,
              baseBranch: 'main',
              headSha: sha,
              checks: [
                {
                  name: 'test',
                  source: 'check_run',
                  conclusion: 'success',
                  externalId: 'ok',
                  detailsUrl: null,
                  completedAt: NOW,
                },
              ],
            })
          },
        },
      }),
    ).toMatchObject({ ok: true, value: { status: 'READY' } })

    // 3) paused、failed、cancelled 与重复入队幂等校验
    await asRole('keel_control', async (c) => {
      const pausedInput = {
        workflowId: seeded.workflowId,
        event: 'paused' as const,
        state: 'PAUSED' as const,
        now: NOW,
        attempt: 1,
        action: 'ticketed',
        reason: '人工介入暂停',
      }
      await enqueueManagedWorkflowWriteback(c, pausedInput)
      await enqueueManagedWorkflowWriteback(c, pausedInput)
      await enqueueManagedWorkflowWriteback(c, {
        workflowId: seeded.workflowId,
        event: 'failed',
        state: 'FAILED',
        now: NOW,
        reason: '预算已耗尽',
      })
      await enqueueManagedWorkflowWriteback(c, {
        workflowId: seeded.workflowId,
        event: 'cancelled',
        state: 'CANCELLED',
        now: NOW,
        reason: '源 issue 已关闭',
      })
    })

    const countBefore = (
      await asRole('keel_control', (c) =>
        c.query('SELECT id FROM issue_delivery WHERE managed_workflow_id=$1', [seeded.workflowId]),
      )
    ).rowCount
    expect(countBefore).toBe(8) // accepted + 2*waiting_human + pr_opened + checks_passed + paused + failed + cancelled

    const delivered = await drainIssueWriteback(gw.api, NOW, { workflowId: seeded.workflowId })
    expect(delivered).toBe(8)
    expect(gw.close).not.toHaveBeenCalled()
    expect(gw.create).toHaveBeenCalledTimes(8)
    expect(await drainIssueWriteback(gw.api, NOW, { workflowId: seeded.workflowId })).toBe(0)

    const bodies = gw.create.mock.calls.map((call) => call[2])
    expect(bodies[0]).toContain(
      `<!-- keel:v1 event=accepted workflow=${seeded.workflowId} state=ROUTING -->`,
    )
    expect(bodies[1]).toContain('请确认是否继续合并分支？')
    expect(bodies[1]).toContain('1. 批准合并')
    expect(bodies[1]).toContain('2. 停止等待')
    expect(bodies[1]).toContain(
      `event=waiting_human workflow=${seeded.workflowId} state=WAITING_HUMAN`,
    )
    expect(bodies[2]).toContain('如何处理并发缓存策略？')
    expect(bodies[3]).toContain(prUrl)
    expect(bodies[3]).toContain(
      `event=pr_opened workflow=${seeded.workflowId} state=WAITING_GATEWAY`,
    )
    expect(bodies[4]).toContain(sha.slice(0, 7))
    expect(bodies[4]).toContain(`event=checks_passed workflow=${seeded.workflowId} state=PR_READY`)
    expect(bodies[5]).toContain('人工介入暂停')
    expect(bodies[5]).toContain(`event=paused workflow=${seeded.workflowId} state=PAUSED`)
    expect(bodies[6]).toContain('预算已耗尽')
    expect(bodies[6]).toContain(`event=failed workflow=${seeded.workflowId} state=FAILED`)
    expect(bodies[7]).toContain('源 issue 已关闭')
    expect(bodies[7]).toContain(`event=cancelled workflow=${seeded.workflowId} state=CANCELLED`)
  })

  it('真实控制面接线集成（create -> tick -> cancel），自动入队并精准投递到 issue 编号', async () => {
    const seeded = await seedWorkflow('comment')
    const gw = makeGateway()
    const noPlanWorker: ManagedTicketWorker = {
      harness: 'pi',
      toolInventory: ['read'],
      run: async () => ({ ok: true, value: { output: {} as never, usage: ZERO_USAGE } }),
    }

    const paused = await tickManagedWorkflow(noPlanWorker, seeded.workflowId)
    expect(paused).toMatchObject({ ok: true, value: { status: 'PAUSED' } })
    const cancelled = await cancelManagedWorkflow(seeded.workflowId, 0, '用户主动关闭 issue', NOW)
    expect(cancelled).toMatchObject({ ok: true, value: { status: 'CANCELLED' } })

    expect(await drainIssueWriteback(gw.api, NOW, { workflowId: seeded.workflowId })).toBe(3)
    expect(gw.create.mock.calls.map((call) => call[1])).toEqual([42, 42, 42])
    expect(
      gw.create.mock.calls.map(
        (call) =>
          /<!-- keel:v1 event=(\w+) workflow=([\w-]+) state=([A-Z_]+) -->$/.exec(call[2])?.[1],
      ),
    ).toEqual(['accepted', 'paused', 'cancelled'])
  })

  it('失败重试不破坏状态转移，保留错误审计；远端防重恢复；开关改回 off 停止发送', async () => {
    const seeded = await seedWorkflow('comment')
    const gw = makeGateway()

    gw.listed.mockResolvedValueOnce(err(makeError('HARNESS_UNAVAILABLE', 'GitHub API HTTP 503')))
    expect(await drainIssueWriteback(gw.api, NOW, { workflowId: seeded.workflowId })).toBe(0)

    const workflowRow = await asRole('keel_control', (c) =>
      c.query<{ status: string }>('SELECT status FROM managed_workflow WHERE id=$1', [
        seeded.workflowId,
      ]),
    )
    expect(workflowRow.rows[0]?.status).toBe('ROUTING')

    const failedEvents = await asRole('keel_control', (c) =>
      c.query<{ type: string; payload: Record<string, unknown> }>(
        `SELECT type, payload FROM managed_workflow_event
         WHERE workflow_id=$1 AND type='ManagedWorkflowWritebackFailed'`,
        [seeded.workflowId],
      ),
    )
    expect(failedEvents.rowCount).toBe(1)
    expect(failedEvents.rows[0]?.payload).toMatchObject({
      kind: 'IssueWriteback',
      event_name: 'accepted',
      error_kind: 'HARNESS_UNAVAILABLE',
      http_status: '503',
    })

    const attemptsAfterFail = await asRole('keel_control', (c) =>
      c.query<{ attempts: number }>(
        'SELECT attempts FROM issue_delivery WHERE managed_workflow_id=$1',
        [seeded.workflowId],
      ),
    )
    expect(attemptsAfterFail.rows[0]?.attempts).toBe(1)

    // 下一轮恢复投递
    expect(await drainIssueWriteback(gw.api, NOW, { workflowId: seeded.workflowId })).toBe(1)
    const appliedEvents = await asRole('keel_control', (c) =>
      c.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM managed_workflow_event
         WHERE workflow_id=$1 AND type='ManagedWorkflowWritebackApplied'`,
        [seeded.workflowId],
      ),
    )
    expect(appliedEvents.rowCount).toBe(1)
    expect(typeof appliedEvents.rows[0]?.payload.comment_id).toBe('number')

    // 模拟本地丢失回执，通过远端评论里的 <!-- keel:delivery=... --> 恢复而不重复创建
    await asOwner((c) =>
      c.query(
        'UPDATE issue_delivery SET delivered_at=NULL, comment_id=NULL WHERE managed_workflow_id=$1',
        [seeded.workflowId],
      ),
    )
    expect(await drainIssueWriteback(gw.api, NOW, { workflowId: seeded.workflowId })).toBe(1)
    expect(gw.create).toHaveBeenCalledTimes(1)

    // 中途将开关切回 off 后，新增入队不再发生外网查询与发送
    await cancelManagedWorkflow(seeded.workflowId, 0, 'cancelled before off', NOW)
    await asOwner((c) =>
      c.query("UPDATE repo SET issue_writeback='off' WHERE id=$1", [seeded.repoId]),
    )
    const listedBeforeOff = gw.listed.mock.calls.length
    expect(await drainIssueWriteback(gw.api, NOW, { workflowId: seeded.workflowId })).toBe(0)
    expect(gw.listed).toHaveBeenCalledTimes(listedBeforeOff)
    expect(gw.create).toHaveBeenCalledTimes(1)
  })

  it('数据库 managed_workflow_id NOT NULL 拒绝无归属投递写入', async () => {
    const seeded = await seedWorkflow('comment')

    await expect(
      asRole('keel_control', (c) =>
        c.query(
          `INSERT INTO issue_delivery(managed_workflow_id, repo_id, remote_url, issue_number, event_name, dedupe_key, body, created_at)
           VALUES(NULL, $1, 'https://github.com/acme/widget.git', 42, 'accepted', 'null-workflow', 'body', $2)`,
          [seeded.repoId, NOW],
        ),
      ),
    ).rejects.toMatchObject({ code: '23502' })
  })

  it('#545 多节点与子单 PR 正文保留独立 Closes，merged 回写仅在 DONE 且账本最新时才允许关闭原单', async () => {
    const seeded = await seedWorkflow('comment_and_close', { completionTarget: 'merged' })
    // 插入一张先合并的积压 merged 队列项，但在工作流仍 ROUTING / 后续账本修订尚未重验时投递前必须被抑制
    await asRole('keel_control', (c) =>
      enqueueManagedWorkflowWriteback(c, {
        workflowId: seeded.workflowId,
        event: 'merged',
        state: 'DONE',
        now: NOW,
        pullRequest: { number: 801, url: 'https://github.com/acme/widget/pull/801' },
        mergeSha: 'a'.repeat(40),
      }),
    )
    const gw = makeGateway()
    expect(await drainIssueWriteback(gw.api, NOW, { workflowId: seeded.workflowId })).toBe(1) // accepted 投递 1 条 + 积压 merged 被抑制
    expect(gw.close).not.toHaveBeenCalled()
    expect(gw.create).toHaveBeenCalledTimes(1)

    // 假设历史 PASSED 是 ledger_revision=1，但收到受信补充后账本升到 ledger_revision=2 且尚未重验：旧 merged 仍须被抑制
    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_workflow SET status='DONE', current_graph_version=1 WHERE id=$1`,
        [seeded.workflowId],
      )
      await c.query(
        `INSERT INTO managed_workflow_event(workflow_id,type,payload)
         VALUES ($1,'ManagedWorkflowRootVerificationPassed',$2::jsonb),
                ($1,'ManagedWorkflowObligationLedgerUpdated',$3::jsonb)`,
        [
          seeded.workflowId,
          JSON.stringify({ status: 'PASSED', graph_version: 1, ledger_revision: 1 }),
          JSON.stringify({ ledger_revision: 2 }),
        ],
      )
    })
    await asRole('keel_control', (c) =>
      enqueueManagedWorkflowWriteback(c, {
        workflowId: seeded.workflowId,
        event: 'merged',
        state: 'DONE',
        now: NOW,
        pullRequest: { number: 802, url: 'https://github.com/acme/widget/pull/802' },
        mergeSha: 'b'.repeat(40),
      }),
    )
    expect(await drainIssueWriteback(gw.api, NOW, { workflowId: seeded.workflowId })).toBe(0)
    expect(gw.close).not.toHaveBeenCalled()
    expect(gw.create).toHaveBeenCalledTimes(1)

    // pr_ready 即使工作流 DONE 且手动误入队 merged，投递阶段也不允许触发 completed 关单
    const seededPr = await seedWorkflow('comment_and_close', {
      completionTarget: 'pr_ready',
      externalIssue: 'acme/widget#43',
    })
    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_workflow SET status='DONE', current_graph_version=1 WHERE id=$1`,
        [seededPr.workflowId],
      )
      await c.query(
        `INSERT INTO managed_workflow_event(workflow_id,type,payload)
         VALUES ($1,'ManagedWorkflowRootVerificationPassed',$2::jsonb)`,
        [
          seededPr.workflowId,
          JSON.stringify({ status: 'PASSED', graph_version: 1, ledger_revision: 1 }),
        ],
      )
    })
    await asRole('keel_control', (c) =>
      enqueueManagedWorkflowWriteback(c, {
        workflowId: seededPr.workflowId,
        event: 'merged',
        state: 'DONE',
        now: NOW,
        pullRequest: { number: 803, url: 'https://github.com/acme/widget/pull/803' },
        mergeSha: 'c'.repeat(40),
      }),
    )
    expect(await drainIssueWriteback(gw.api, NOW, { workflowId: seededPr.workflowId })).toBe(1) // accepted 发送，merged 被抑制
    expect(gw.close).not.toHaveBeenCalled()
  })
})
