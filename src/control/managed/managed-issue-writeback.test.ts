import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { PoolClient } from 'pg'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { err, makeError, ok } from '../../contracts/errors.js'
import type { IssueComment, IssueGateway } from '../../contracts/issue-gateway.js'
import { ZERO_USAGE } from '../../contracts/types.js'
import * as db from '../../fact/db.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import type { DelegationPolicyVersion } from '../../generated/managed.js'
import { sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import {
  fixtureReviewEvidence,
  fixtureRoutePackage,
  fixtureRoutePlan,
} from '../../test-support/route-test-utils.js'
import { drainIssueWriteback, enqueueManagedWorkflowWriteback } from '../issue-writeback.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { evaluateAutonomyProductionReadiness } from './autonomy-evaluation.js'
import { runCheckGatewayOnce } from './check-gateway.js'
import {
  answerManagedTicketDecision,
  escalateDecisionRequestInTx,
  openDecisionRequestForTicket,
  recordDelegationPolicy,
  resolveDecisionRequestByHumanInTx,
  resolveTianwenProposalInTx,
  submitTianwenProposal,
  supersedeDecisionRequestForReevalInTx,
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
      readonly request?: string
      readonly externalIssue?: string | null
      readonly completionTarget?: 'branch_ready' | 'pr_ready' | 'merged'
      readonly commitPlan?: boolean
      readonly fixedGitDate?: string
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
    if (options.fixedGitDate === undefined) {
      await commitFile(repo, 'src/README.md', '# fixture\n')
    } else {
      await mkdir(join(repo, 'src'))
      await writeFile(join(repo, 'src/README.md'), '# fixture\n')
      await git(repo, 'add', 'src/README.md')
      await run('git', ['-C', repo, 'commit', '-m', 'update src/README.md'], {
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_AUTHOR_DATE: options.fixedGitDate,
          GIT_COMMITTER_DATE: options.fixedGitDate,
        },
      })
    }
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
    const created = await createManagedWorkflow(
      repoId,
      packagePath,
      options.request ?? 'deliver managed feature',
      {
        scopePaths: ['src'],
        worktreeRoot,
        ...(externalIssue === null ? {} : { externalIssue }),
      },
    )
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
                obligation_verifications: fixtureReviewEvidence(input.context),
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
    expect(reachedGateway, JSON.stringify(tickLog)).toBe(true)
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

    const enqueued = (
      await asRole('keel_control', (c) =>
        c.query<{ event_name: string; body: string }>(
          'SELECT event_name,body FROM issue_delivery WHERE managed_workflow_id=$1 ORDER BY id',
          [seeded.workflowId],
        ),
      )
    ).rows
    expect(enqueued.map(({ event_name }) => event_name)).toEqual([
      'accepted',
      'waiting_human',
      'waiting_human',
      'pr_opened',
      'checks_passed',
      'paused',
      'failed',
      'cancelled',
    ])
    expect(enqueued[1]?.body).toContain('请确认是否继续合并分支？')
    expect(enqueued[1]?.body).toContain('1. 批准合并')
    expect(enqueued[1]?.body).toContain('2. 停止等待')
    expect(enqueued[1]?.body).toContain(
      `event=waiting_human workflow=${seeded.workflowId} state=WAITING_HUMAN`,
    )
    expect(enqueued[2]?.body).toContain('如何处理并发缓存策略？')

    // 两个请求都在实际投递前被明确取消；仍需保留入队与抑制审计，不能把它们按 2 次触达计数。
    const delivered = await drainIssueWriteback(gw.api, NOW, { workflowId: seeded.workflowId })
    expect(delivered).toBe(6)
    expect(gw.close).not.toHaveBeenCalled()
    expect(gw.create).toHaveBeenCalledTimes(6)
    expect(await drainIssueWriteback(gw.api, NOW, { workflowId: seeded.workflowId })).toBe(0)

    const suppressed = (
      await asRole('keel_control', (c) =>
        c.query<{ request_id: string; reason: string }>(
          `SELECT payload->>'request_id' AS request_id,payload->>'suppression_reason' AS reason
         FROM managed_workflow_event
         WHERE workflow_id=$1 AND type='ManagedWorkflowWritebackApplied'
           AND payload->>'suppressed_waiting_notice'='true' ORDER BY seq`,
          [seeded.workflowId],
        ),
      )
    ).rows
    expect(suppressed).toEqual([
      { request_id: processingReq.value.id, reason: 'resolved_or_superseded' },
      { request_id: req2.value.id, reason: 'resolved_or_superseded' },
    ])

    const bodies = gw.create.mock.calls.map((call) => call[2])
    expect(bodies[0]).toContain(
      `<!-- keel:v1 event=accepted workflow=${seeded.workflowId} state=ROUTING -->`,
    )
    expect(bodies[1]).toContain(prUrl)
    expect(bodies[1]).toContain(
      `event=pr_opened workflow=${seeded.workflowId} state=WAITING_GATEWAY`,
    )
    expect(bodies[2]).toContain(sha.slice(0, 7))
    expect(bodies[2]).toContain(`event=checks_passed workflow=${seeded.workflowId} state=PR_READY`)
    expect(bodies[3]).toContain('人工介入暂停')
    expect(bodies[3]).toContain(`event=paused workflow=${seeded.workflowId} state=PAUSED`)
    expect(bodies[4]).toContain('预算已耗尽')
    expect(bodies[4]).toContain(`event=failed workflow=${seeded.workflowId} state=FAILED`)
    expect(bodies[5]).toContain('源 issue 已关闭')
    expect(bodies[5]).toContain(`event=cancelled workflow=${seeded.workflowId} state=CANCELLED`)
  })

  it('真实控制面接线集成（create -> tick -> cancel），自动入队并精准投递到 issue 编号', async () => {
    const seeded = await seedWorkflow('comment', { request: '[Epic] deliver managed feature' })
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

  let revisionPairIdentity: string | undefined
  it.each([
    '逻辑最新对照',
    '当前精确修订',
    '投递前已答',
    '判重期间已答',
    '仅内部处理中',
    '正好到期',
    '判重期间到期',
    '判重后仍有效',
    '旧修订丢回执',
  ] as const)('#593：真实换版后区分旧通知与当前修订（%s）', async (state) => {
    const seeded = await seedWorkflow('comment', { commitPlan: true, fixedGitDate: NOW })
    const baseCommit = await head(seeded.repo)
    const gateway = makeGateway()
    await drainIssueWriteback(gateway.api, NOW, { workflowId: seeded.workflowId })
    const taskId = randomUUID()
    const oldQuestion = '旧修订：样例报表选择 CSV 或 Parquet？'
    const currentAt = '2026-12-04T09:01:00Z'
    const deadlineAt = '2026-12-04T09:02:00Z'
    const checkClock = state === '判重期间到期' || state === '判重后仍有效'
    let observedClock = currentAt
    const processing = state === '仅内部处理中'
    const currentQuestion = processing
      ? '重新读取当前验证结果？'
      : '现修订：样例报表只保留 CSV 还是保留 JSON？'
    const initial = await asOwner(async (c) => {
      const {
        rows: [workflow],
      } = await c.query<{ package_digest: string }>(
        'SELECT package_digest FROM managed_workflow WHERE id=$1',
        [seeded.workflowId],
      )
      if (workflow === undefined) throw new Error('夹具缺少 workflow 包')
      await c.query(
        `INSERT INTO managed_ticket_task(id,repo_id,package_digest,ticket_id,ticket_title,baseline_commit,worktree_path,current_stage,status)
           VALUES($1,$2,$3,'T-593','通知修订夹具',$4,$5,'execute','WAITING_HUMAN')`,
        [
          taskId,
          seeded.repoId,
          workflow.package_digest,
          baseCommit,
          `${seeded.worktreeRoot}/notice-fixture`,
        ],
      )
      await c.query('UPDATE managed_workflow_node SET ticket_task_id=$2 WHERE workflow_id=$1', [
        seeded.workflowId,
        taskId,
      ])
      const opened = await openDecisionRequestForTicket(
        {
          task_id: taskId,
          repo_id: seeded.repoId,
          stage: 'execute',
          attempt: 1,
          decision_key: 'fixture.report.format',
          kind: 'preference',
          question: oldQuestion,
          options: ['CSV', 'Parquet'],
          action_category: 'business_tradeoff',
          impact: {
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: ['file:src/report.ts'],
          },
          workflow_digest: workflow.package_digest,
          initial_status: 'WAITING_HUMAN',
        },
        NOW,
        c,
      )
      if (!opened.ok) throw opened.error
      await c.query(
        'UPDATE managed_ticket_task SET pending_decision_id=$2,pending_decision_revision=$3 WHERE id=$1',
        [taskId, opened.value.id, opened.value.revision],
      )
      return opened.value
    })
    if (state === '旧修订丢回执') {
      const lostReceipt: IssueGateway = {
        ...gateway.api,
        createIssueComment: async (remote, number, body) => {
          await gateway.create(remote, number, body)
          return err(makeError('HARNESS_UNAVAILABLE', '隔离夹具：评论已写入但回执丢失'))
        },
      }
      expect(await drainIssueWriteback(lostReceipt, NOW, { workflowId: seeded.workflowId })).toBe(0)
      expect(gateway.comments.filter(({ body }) => body.includes(oldQuestion))).toHaveLength(1)
      await closePool()
    }

    const request = await asOwner(async (c) => {
      const replacement = await supersedeDecisionRequestForReevalInTx(c, {
        requestId: initial.id,
        revision: initial.revision,
        now: currentAt,
        nextStatus: 'PROCESSING',
        overrides: {
          question: currentQuestion,
          ...(processing
            ? {
                kind: 'recovery',
                action_category: 'ticket.verify.environment_recovery',
                options: ['重新观测', '保留当前结果'],
              }
            : { options: ['CSV', 'JSON'] }),
          ...(state === '正好到期' ? { expires_at: currentAt } : {}),
          ...(checkClock ? { expires_at: deadlineAt } : {}),
        },
      })
      if (!replacement.ok) throw replacement.error
      await c.query(
        'UPDATE managed_ticket_task SET pending_decision_id=$2,pending_decision_revision=$3 WHERE id=$1',
        [taskId, replacement.value.id, replacement.value.revision],
      )
      // 内部重评保留实际 PROCESSING，不生成对外问题。
      if (!processing) {
        const escalation = await escalateDecisionRequestInTx(
          c,
          replacement.value.id,
          replacement.value.revision,
          '样例规格确实改变',
          currentAt,
        )
        if (!escalation.ok) throw escalation.error
      }
      return replacement.value
    })
    expect(request.revision).toBe(2)
    const noticeRows = () =>
      asOwner(
        async (c) =>
          (
            await c.query<{
              dedupe_key: string
              body: string
              comment_id: string | null
              attempts: number
              sent: boolean
            }>(
              `SELECT dedupe_key,body,comment_id,attempts,delivered_at IS NOT NULL AS sent FROM issue_delivery
           WHERE managed_workflow_id=$1 AND event_name='waiting_human' ORDER BY id`,
              [seeded.workflowId],
            )
          ).rows,
      )
    const before = await noticeRows()
    expect(before.map(({ body }) => body.match(/revision (\d+)/)?.[1])).toEqual(
      processing ? ['1'] : ['1', '2'],
    )
    expect(before.every(({ sent }) => !sent)).toBe(true)
    const armIdentity = sha256CanonicalJson({
      base_commit: baseCommit,
      route_digest: request.workflow_digest,
      clock: currentAt,
      initial: {
        kind: initial.kind,
        action_category: initial.action_category,
        question: initial.question,
        options: initial.options,
        impact: initial.impact,
      },
      current: {
        kind: request.kind,
        action_category: request.action_category,
        question: request.question,
        options: request.options,
        impact: request.impact,
        expires_at: request.expires_at ?? null,
      },
      notice_semantics: before.map(({ dedupe_key }) => dedupe_key.split(':').at(-2)),
    })
    if (state === '逻辑最新对照' || state === '当前精确修订') {
      revisionPairIdentity ??= armIdentity
      expect(armIdentity).toBe(revisionPairIdentity)
    }
    const readRevisions = () =>
      asOwner(
        async (c) =>
          (
            await c.query<{ revision: number; status: string }>(
              'SELECT revision,status FROM managed_decision_request WHERE id=$1 ORDER BY revision',
              [request.id],
            )
          ).rows,
      )
    expect(await readRevisions()).toEqual([
      { revision: 1, status: 'SUPERSEDED' },
      { revision: 2, status: processing ? 'PROCESSING' : 'WAITING_HUMAN' },
    ])
    const answer = () =>
      asOwner((c) =>
        resolveDecisionRequestByHumanInTx(c, {
          requestId: request.id,
          revision: request.revision,
          optionIndex: 0,
          rationale: '隔离夹具选择当前 CSV',
          now: currentAt,
        }),
      )
    if (state === '投递前已答') await answer()
    if (state === '判重期间已答') {
      gateway.listed.mockImplementationOnce(async () => {
        await answer()
        return ok({ comments: [...gateway.comments], truncated: false })
      })
    }
    if (checkClock) {
      gateway.listed.mockImplementationOnce(async () => {
        observedClock = state === '判重期间到期' ? deadlineAt : '2026-12-04T09:01:59Z'
        return ok({ comments: [...gateway.comments], truncated: false })
      })
    }
    const drainOptions = {
      workflowId: seeded.workflowId,
      ...(checkClock ? { readNow: () => observedClock } : {}),
    }
    const originalTransaction = db.asRole
    const legacyReads: number[] = []
    // 单因素对照：在隔离事务把旧 notice 的选中修订替换为该请求最新版本。
    // 生产组使用原入口与真实 PostgreSQL；两组均观察模拟网关实际写入，不按状态推算触达。
    const withLatestRevision = <T>(role: db.KeelRole, work: (c: PoolClient) => Promise<T>) =>
      originalTransaction(role, async (c) => {
        const originalQuery = c.query
        const alternativeQuery = vi.spyOn(c, 'query').mockImplementation((...args) => {
          const [sql, supplied] = args
          const values: unknown = supplied
          if (
            role === 'keel_control' &&
            typeof sql === 'string' &&
            sql.includes('SELECT r.status AS req_status') &&
            Array.isArray(values) &&
            values[0] === request.id &&
            values[1] === seeded.workflowId &&
            values[2] === initial.revision
          ) {
            legacyReads.push(initial.revision)
            return Reflect.apply(originalQuery, c, [
              sql,
              [values[0], values[1], request.revision, ...values.slice(3)],
            ])
          }
          return Reflect.apply(originalQuery, c, args)
        })
        try {
          return await work(c)
        } finally {
          alternativeQuery.mockRestore()
        }
      })
    const alternative =
      state === '逻辑最新对照'
        ? vi.spyOn(db, 'asRole').mockImplementation(withLatestRevision)
        : undefined
    try {
      await drainIssueWriteback(gateway.api, currentAt, drainOptions)
      expect(await drainIssueWriteback(gateway.api, currentAt, drainOptions)).toBe(0)
    } finally {
      alternative?.mockRestore()
    }
    if (checkClock) {
      expect(observedClock).toBe(state === '判重期间到期' ? deadlineAt : '2026-12-04T09:01:59Z')
    }
    const bodies = gateway.comments.map(({ body }) => body)
    const delivered = [oldQuestion, currentQuestion].map(
      (question) => bodies.filter((body) => body.includes(question)).length,
    )
    const expected =
      state === '逻辑最新对照' || state === '旧修订丢回执'
        ? [1, 1]
        : state === '当前精确修订' || state === '判重后仍有效'
          ? [0, 1]
          : [0, 0]
    expect(delivered).toEqual(expected)
    expect(legacyReads).toEqual(state === '逻辑最新对照' ? [1, 1] : [])
    expect(
      (await noticeRows()).map(({ sent, comment_id, attempts }) => ({
        sent,
        wrote: comment_id !== null,
        attempts,
      })),
    ).toEqual(
      expected.slice(0, before.length).map((count, i) => ({
        sent: true,
        wrote: count === 1,
        attempts: i === 0 && state === '旧修订丢回执' ? 2 : 1,
      })),
    )
    const answered = state === '投递前已答' || state === '判重期间已答'
    expect((await readRevisions()).at(-1)?.status).toBe(
      answered ? 'RESOLVED' : processing ? 'PROCESSING' : 'WAITING_HUMAN',
    )
    const suppressed = await asOwner((c) =>
      c.query<{ revision: string; reason: string }>(
        `SELECT payload->>'request_revision' AS revision,payload->>'suppression_reason' AS reason FROM managed_workflow_event
         WHERE workflow_id=$1 AND type='ManagedWorkflowWritebackApplied'
           AND payload->>'event_name'='waiting_human' AND payload->>'suppressed_waiting_notice'='true'
         ORDER BY seq`,
        [seeded.workflowId],
      ),
    )
    expect(suppressed.rows).toEqual(
      expected.slice(0, before.length).flatMap((count, index) =>
        count === 0
          ? [
              {
                revision: String(index + 1),
                reason:
                  index === 1 && (state === '正好到期' || state === '判重期间到期')
                    ? 'expired'
                    : 'resolved_or_superseded',
              },
            ]
          : [],
      ),
    )
    if (state === '当前精确修订') {
      const actualAnswer = await answerManagedTicketDecision(
        request.id,
        request.revision,
        'option-1',
        currentAt,
      )
      expect(actualAnswer.ok).toBe(true)
      expect((await readRevisions()).at(-1)?.status).toBe('RESOLVED')
      expect(
        await drainIssueWriteback(gateway.api, currentAt, { workflowId: seeded.workflowId }),
      ).toBe(0)
      expect(gateway.comments.filter(({ body }) => body.includes(currentQuestion))).toHaveLength(1)
    }
    console.info(
      JSON.stringify({
        fixture: 'owner-notice-exact-revision-v2',
        case: state,
        input_digest: armIdentity,
        input_head: baseCommit,
        package_digest: request.workflow_digest,
        fixed_clock: currentAt,
        actual_fake_transport_touches: delivered,
        duplicate_touches: 0,
      }),
    )
    expect(gateway.close).not.toHaveBeenCalled()
  })

  it('#593：超过 20 条正常待发时复用最旧的同义通知，只发送当前修订', async () => {
    const seeded = await seedWorkflow('comment', { commitPlan: true, fixedGitDate: NOW })
    const gateway = makeGateway()
    await drainIssueWriteback(gateway.api, NOW, { workflowId: seeded.workflowId })
    const taskId = randomUUID()
    const title = '原选择：日报导出 CSV 还是 Parquet？'
    const current = await asOwner(async (c) => {
      const task = (
        await c.query<{ package_digest: string }>(
          `INSERT INTO managed_ticket_task(
           id,repo_id,package_digest,ticket_id,ticket_title,baseline_commit,worktree_path,current_stage,status)
         SELECT $2,repo_id,package_digest,'T-593-RECENT','同义队列夹具',baseline_commit,$3,'execute','WAITING_HUMAN'
         FROM managed_workflow WHERE id=$1 RETURNING package_digest`,
          [seeded.workflowId, taskId, `${seeded.worktreeRoot}/material-depth`],
        )
      ).rows[0]
      if (task === undefined) throw new Error('夹具未绑定当前工作流')
      await c.query('UPDATE managed_workflow_node SET ticket_task_id=$2 WHERE workflow_id=$1', [
        seeded.workflowId,
        taskId,
      ])
      const first = await openDecisionRequestForTicket(
        {
          task_id: taskId,
          repo_id: seeded.repoId,
          stage: 'execute',
          attempt: 1,
          decision_key: 'fixture.report.depth',
          kind: 'preference',
          question: title,
          options: ['CSV', 'Parquet'],
          action_category: 'business_tradeoff',
          impact: {
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: ['file:src/report.ts'],
          },
          workflow_digest: task.package_digest,
          initial_status: 'WAITING_HUMAN',
        },
        NOW,
        c,
      )
      if (!first.ok) throw first.error
      await c.query(
        'UPDATE managed_ticket_task SET pending_decision_id=$2,pending_decision_revision=$3 WHERE id=$1',
        [taskId, first.value.id, first.value.revision],
      )
      const firstNotice = (
        await c.query<{ dedupe_key: string }>(
          "SELECT dedupe_key FROM issue_delivery WHERE managed_workflow_id=$1 AND event_name='waiting_human'",
          [seeded.workflowId],
        )
      ).rows[0]
      if (firstNotice === undefined) throw new Error('最旧通知未真实入队')
      let request = first.value
      for (let index = 0; index < 22; index++) {
        const restoreOriginal = index === 21
        const at = new Date(Date.parse(NOW) + (index + 1) * 1000).toISOString()
        const next = await supersedeDecisionRequestForReevalInTx(c, {
          requestId: request.id,
          revision: request.revision,
          now: at,
          nextStatus: 'PROCESSING',
          overrides: {
            question: restoreOriginal ? title : `调整方案 ${index + 1}`,
            options: restoreOriginal ? ['CSV', 'Parquet'] : [`CSV 版本 ${index + 1}`, 'Parquet'],
          },
        })
        if (!next.ok) throw next.error
        await c.query('UPDATE managed_ticket_task SET pending_decision_revision=$2 WHERE id=$1', [
          taskId,
          next.value.revision,
        ])
        const escalated = await escalateDecisionRequestInTx(
          c,
          next.value.id,
          next.value.revision,
          '真实当前选择',
          at,
        )
        if (!escalated.ok) throw escalated.error
        request = next.value
      }
      return { revision: request.revision, expectedKey: firstNotice.dedupe_key }
    })
    expect(current.revision).toBe(23)
    const before = await asOwner((c) =>
      c.query<{ dedupe_key: string; body: string; attempts: number }>(
        "SELECT dedupe_key,body,attempts FROM issue_delivery WHERE managed_workflow_id=$1 AND event_name='waiting_human' ORDER BY id",
        [seeded.workflowId],
      ),
    )
    expect(before.rows).toHaveLength(22)
    expect(before.rows[0]).toMatchObject({ dedupe_key: current.expectedKey, attempts: 0 })
    expect(before.rows[0]?.body).toContain('（revision 23）')
    expect(
      before.rows.slice(-20).some(({ dedupe_key }) => dedupe_key === current.expectedKey),
    ).toBe(false)
    const drain = () =>
      drainIssueWriteback(gateway.api, '2026-12-04T09:01:00Z', { workflowId: seeded.workflowId })
    expect(await drain()).toBe(1)
    expect(await drain()).toBe(0)
    const notices = gateway.comments.filter(({ body }) => body.includes('event=waiting_human'))
    expect(notices).toHaveLength(1)
    expect(notices[0]?.body).toContain(title)
    expect(notices[0]?.body).toContain('（revision 23）')
  })

  it('#560：同义换版/回执丢失/3次重试/重启/同原单兄弟请求仅打扰1次且不连累其他仓，实质变更与预答复抑制准确，并对齐 #555 共享触达审计', async () => {
    // A 仓（主验证仓）：2 个关联同一原单 acme/widget#88 的兄弟任务 + 有效 writeback
    const seededA = await seedWorkflow('comment', {
      completionTarget: 'pr_ready',
      externalIssue: 'acme/widget#88',
      commitPlan: false,
    })
    // 提交包含 2 个节点的路由计划，生成真实 managed_ticket_task 与 managed_workflow_node
    const planM: ReturnType<typeof fixtureRoutePlan> = {
      ...fixtureRoutePlan('M', 2),
      tickets: [
        {
          key: 'ticket-1',
          ticket_id: 'JT-560-1',
          title: 'Sibling Task 1',
          size: 'S',
          depends_on: [],
          scope_paths: ['src'],
          acceptance: ['tests pass'],
        },
        {
          key: 'ticket-2',
          ticket_id: 'JT-560-2',
          title: 'Sibling Task 2',
          size: 'S',
          depends_on: [],
          scope_paths: ['src'],
          acceptance: ['tests pass'],
        },
      ],
    } as ReturnType<typeof fixtureRoutePlan>
    const committed = await commitManagedWorkflowPlan(seededA.workflowId, planM)
    expect(committed.ok).toBe(true)

    const taskAId = randomUUID()
    const taskBId = randomUUID()
    const pkgDigest = 'd'.repeat(64)
    await asOwner(async (c) => {
      await c.query(
        'INSERT INTO managed_package(digest,body) VALUES($1,$2::jsonb) ON CONFLICT DO NOTHING',
        [pkgDigest, '{}'],
      )
      for (const [tid, nKey, label] of [
        [taskAId, 'ticket-1', 'JT-560-1'],
        [taskBId, 'ticket-2', 'JT-560-2'],
      ] as const) {
        await c.query(
          `INSERT INTO managed_ticket_task(
            id,repo_id,package_digest,ticket_id,ticket_title,baseline_commit,
            worktree_path,current_stage,status
          ) VALUES($1,$2,$3,$4,$4,$5,'/tmp/wt-560','execute','RUNNING')`,
          [tid, seededA.repoId, pkgDigest, label, 'a'.repeat(40)],
        )
        await c.query(
          `UPDATE managed_workflow_node
           SET ticket_task_id=$3
           WHERE workflow_id=$1 AND node_key=$2`,
          [seededA.workflowId, nKey, tid],
        )
      }
    })

    // 模拟回执丢失场景：先排空 accepted（第 1 次写 comment 时远端实际成功写进了 comments[]，但返回网络错误；
    // 第 2 次排空时通过 <!-- keel:delivery=... --> 标记补录 comment_id，不发第二条评论！）
    const commentsA: IssueComment[] = []
    let simulateLostReceipt = true
    const gwA: IssueGateway = {
      createIssueComment: vi.fn<IssueGateway['createIssueComment']>(async (_remote, _num, body) => {
        const c: IssueComment = {
          id: 500 + commentsA.length + 1,
          body,
          author: 'keel-bot',
          createdAt: NOW,
        }
        commentsA.push(c)
        if (simulateLostReceipt) {
          simulateLostReceipt = false
          return err(makeError('HARNESS_UNAVAILABLE', '网络超时导致回执丢失'))
        }
        return ok(c)
      }),
      closeIssue: vi.fn(async () => ok(undefined)),
      listIssueComments: vi.fn(async () => ok({ comments: [...commentsA], truncated: false })),
      issueActor: async () => ok('keel-bot'),
    }

    await drainIssueWriteback(gwA, NOW, { workflowId: seededA.workflowId })
    await drainIssueWriteback(gwA, NOW, { workflowId: seededA.workflowId })
    const acceptedComments = commentsA.length
    expect(acceptedComments).toBe(1)

    // 让任务 A 打开 waiting_human 请求（rev 1），再升级为 WAITING_HUMAN，并追加同义换版 Rev 2
    const reqA = await openDecisionRequestForTicket(
      {
        task_id: taskAId,
        repo_id: seededA.repoId,
        stage: 'execute',
        attempt: 1,
        decision_key: 'export.format.shared',
        kind: 'preference',
        question: '导出默认用 CSV 还是 Parquet？',
        options: ['CSV', 'Parquet'],
        action_category: 'write_file',
        impact: {
          environment: 'local',
          reversibility: 'reversible',
          affected_resources: ['src/export.ts'],
        },
        workflow_digest: 'a'.repeat(64),
        initial_status: 'PROCESSING',
      },
      NOW,
    )
    expect(reqA.ok).toBe(true)
    if (!reqA.ok) return
    await asRole('keel_control', async (c) => {
      await c.query(
        `UPDATE managed_ticket_task
         SET status='WAITING_HUMAN', pending_decision_id=$2, pending_decision_revision=1
         WHERE id=$1`,
        [taskAId, reqA.value.id],
      )
      await escalateDecisionRequestInTx(c, reqA.value.id, 1, '需要业务偏好确认', NOW)
    })

    // 同义换版 Rev 2（仅 revision 与 rationale 不同，materialDigest 一致）
    await asRole('keel_control', async (c) => {
      const sup = await supersedeDecisionRequestForReevalInTx(c, {
        requestId: reqA.value.id,
        revision: 1,
        now: '2026-12-04T09:01:00Z',
        nextStatus: 'PROCESSING',
      })
      if (!sup.ok) throw new Error(sup.error.detail)
      await escalateDecisionRequestInTx(
        c,
        reqA.value.id,
        sup.value.revision,
        '同义换版仍待人工确认',
        '2026-12-04T09:01:00Z',
      )
      await c.query('UPDATE managed_ticket_task SET pending_decision_revision=$2 WHERE id=$1', [
        taskAId,
        sup.value.revision,
      ])
      await enqueueManagedWorkflowWriteback(c, {
        workflowId: seededA.workflowId,
        event: 'waiting_human',
        state: 'WAITING_HUMAN',
        now: '2026-12-04T09:01:00Z',
        requestId: reqA.value.id,
        revision: 2,
        decisionKey: 'export.format.shared',
        kind: 'preference',
        actionCategory: 'write_file',
        impact: {
          environment: 'local',
          reversibility: 'reversible',
          affected_resources: ['src/export.ts'],
        },
        question: '导出默认用 CSV 还是 Parquet？',
        options: ['CSV', 'Parquet'],
        rationale: '同义润色，选项未变',
      })
    })

    // 兄弟任务 B 也提出相同逻辑取舍请求
    const reqB = await openDecisionRequestForTicket(
      {
        task_id: taskBId,
        repo_id: seededA.repoId,
        stage: 'execute',
        attempt: 1,
        decision_key: 'export.format.shared',
        kind: 'preference',
        question: '导出默认用 CSV 还是 Parquet？',
        options: ['CSV', 'Parquet'],
        action_category: 'write_file',
        impact: {
          environment: 'local',
          reversibility: 'reversible',
          affected_resources: ['src/export.ts'],
        },
        workflow_digest: 'b'.repeat(64),
        initial_status: 'PROCESSING',
      },
      '2026-12-04T09:02:00Z',
    )
    expect(reqB.ok).toBe(true)
    if (!reqB.ok) return
    await asRole('keel_control', async (c) => {
      await c.query(
        `UPDATE managed_ticket_task
         SET status='WAITING_HUMAN', pending_decision_id=$2, pending_decision_revision=1
         WHERE id=$1`,
        [taskBId, reqB.value.id],
      )
      await escalateDecisionRequestInTx(
        c,
        reqB.value.id,
        1,
        '同原单兄弟单同逻辑取舍',
        '2026-12-04T09:02:00Z',
      )
      await enqueueManagedWorkflowWriteback(c, {
        workflowId: seededA.workflowId,
        event: 'waiting_human',
        state: 'WAITING_HUMAN',
        now: '2026-12-04T09:02:00Z',
        requestId: reqB.value.id,
        revision: 1,
        decisionKey: 'export.format.shared',
        kind: 'preference',
        actionCategory: 'write_file',
        impact: {
          environment: 'local',
          reversibility: 'reversible',
          affected_resources: ['src/export.ts'],
        },
        question: '导出默认用 CSV 还是 Parquet？',
        options: ['CSV', 'Parquet'],
      })
    })

    // 3 次重试排空（包含一次回执丢失 + 模拟重启后再跑一次 drainIssueWriteback）
    simulateLostReceipt = true
    await drainIssueWriteback(gwA, '2026-12-04T09:03:00Z', { workflowId: seededA.workflowId })
    await drainIssueWriteback(gwA, '2026-12-04T09:04:00Z', { workflowId: seededA.workflowId })
    await drainIssueWriteback(gwA, '2026-12-04T09:05:00Z', { workflowId: seededA.workflowId })

    // waiting_human 对外评论严格仅有 1 条！
    const waitingComments = commentsA.slice(acceptedComments)
    expect(waitingComments).toHaveLength(1)
    expect(waitingComments[0]?.body).toContain('导出默认用 CSV 还是 Parquet？')
    expect(waitingComments[0]?.body).toContain('（revision 2）')

    // 核对 suppressed_duplicate_logical_decision 审计事件已落库，且 #555 审计将兄弟请求共享视为已触达（0 未知）
    const suppressedEv = await asRole('keel_control', (c) =>
      c.query<{
        payload: { request_id?: string; suppressed_duplicate_logical_decision?: boolean }
      }>(
        `SELECT payload FROM managed_workflow_event
         WHERE workflow_id=$1
           AND type='ManagedWorkflowWritebackApplied'
           AND (payload->>'suppressed_duplicate_logical_decision')::boolean IS TRUE`,
        [seededA.workflowId],
      ),
    )
    expect(suppressedEv.rows.length).toBeGreaterThanOrEqual(1)
    expect(suppressedEv.rows.every((r) => r.payload.request_id === reqB.value.id)).toBe(true)

    const report = await evaluateAutonomyProductionReadiness({
      repoId: seededA.repoId,
      since: new Date(Date.now() - 86_400_000).toISOString(),
      until: new Date(Date.now() + 86_400_000).toISOString(),
      now: () => new Date(Date.now() + 86_400_000).toISOString(),
    })
    expect(
      report.original_issue_delivery.all_original_issues.interventions.outreach
        ?.reachability_unknown,
    ).toBe(0)
    expect(
      report.original_issue_delivery.all_original_issues.interventions.outreach
        ?.delivered_notifications,
    ).toBe(1)

    // 第二仓正常投递不受仓 A 人工等待或重试影响
    const seededOther = await seedWorkflow('comment', {
      externalIssue: 'acme/widget#99',
      commitPlan: false,
    })
    const gwOther = makeGateway()
    expect(
      await drainIssueWriteback(gwOther.api, NOW, { workflowId: seededOther.workflowId }),
    ).toBe(1)

    // 实质变化（如选项集合新增第 3 项 Arrow）生成新的 materialDigest，允许发出带“实质变更”说明的重授权通知
    await asRole('keel_control', async (c) => {
      const now = '2026-12-04T09:10:00Z'
      const changed = await supersedeDecisionRequestForReevalInTx(c, {
        requestId: reqA.value.id,
        revision: 2,
        now,
        nextStatus: 'PROCESSING',
        overrides: {
          question: '导出默认用 CSV、Parquet 还是 Arrow？',
          options: ['CSV', 'Parquet', 'Arrow'],
        },
      })
      if (!changed.ok) throw changed.error
      expect(changed.value.revision).toBe(3)
      await c.query('UPDATE managed_ticket_task SET pending_decision_revision=$2 WHERE id=$1', [
        taskAId,
        changed.value.revision,
      ])
      const escalated = await escalateDecisionRequestInTx(
        c,
        reqA.value.id,
        changed.value.revision,
        '实际选项改变',
        now,
      )
      if (!escalated.ok) throw escalated.error
    })
    await drainIssueWriteback(gwA, '2026-12-04T09:11:00Z', { workflowId: seededA.workflowId })
    expect(commentsA.slice(acceptedComments)).toHaveLength(2)
    expect(commentsA[commentsA.length - 1]?.body).toContain('实质变更')

    // 投递前人工已答复的任务：待发送的 waiting_human 必须被抑制且不发外部评论
    const taskPreId = randomUUID()
    await asOwner((c) =>
      c.query(
        `INSERT INTO managed_ticket_task(
          id,repo_id,package_digest,ticket_id,ticket_title,baseline_commit,
          worktree_path,current_stage,status
        ) VALUES($1,$2,$3,'JT-560-PRE','Pre Answered Task',$4,'/tmp/wt-560-pre','verify','WAITING_HUMAN')`,
        [taskPreId, seededA.repoId, pkgDigest, 'a'.repeat(40)],
      ),
    )
    const preAnsReq = await openDecisionRequestForTicket(
      {
        task_id: taskPreId,
        repo_id: seededA.repoId,
        stage: 'verify',
        attempt: 1,
        decision_key: 'pre.answered.gate',
        kind: 'preference',
        question: '预答复抑制测试？',
        options: ['是', '否'],
        action_category: 'write_file',
        impact: {
          environment: 'local',
          reversibility: 'reversible',
          affected_resources: ['src/a.ts'],
        },
        workflow_digest: 'c'.repeat(64),
        initial_status: 'PROCESSING',
      },
      '2026-12-04T09:15:00Z',
    )
    expect(preAnsReq.ok).toBe(true)
    if (!preAnsReq.ok) return
    await asRole('keel_control', async (c) => {
      await c.query(
        `UPDATE managed_ticket_task
         SET status='WAITING_HUMAN', pending_decision_id=$2, pending_decision_revision=1
         WHERE id=$1`,
        [taskPreId, preAnsReq.value.id],
      )
      await escalateDecisionRequestInTx(c, preAnsReq.value.id, 1, '待确认', '2026-12-04T09:15:00Z')
      await enqueueManagedWorkflowWriteback(c, {
        workflowId: seededA.workflowId,
        event: 'waiting_human',
        state: 'WAITING_HUMAN',
        now: '2026-12-04T09:15:00Z',
        requestId: preAnsReq.value.id,
        revision: 1,
        decisionKey: 'pre.answered.gate',
        question: '预答复抑制测试？',
        options: ['是', '否'],
      })
    })
    // 在 drain 之前从控制台/CLI 提前答复 preAnsReq
    const answeredPre = await answerManagedTicketDecision(
      preAnsReq.value.id,
      1,
      'option-1',
      '2026-12-04T09:16:00Z',
    )
    expect(answeredPre.ok).toBe(true)
    const commentCountBeforeDrain = commentsA.length
    expect(
      await drainIssueWriteback(gwA, '2026-12-04T09:17:00Z', { workflowId: seededA.workflowId }),
    ).toBe(0)
    expect(commentsA).toHaveLength(commentCountBeforeDrain)
  })

  it('#593 投递期并发实质换版仅外发最新修订，旧修订迟到答复被 CONFLICT 拦截且不解锁新修订', async () => {
    const seeded = await seedWorkflow('comment', { commitPlan: true, fixedGitDate: NOW })
    const gateway = makeGateway()
    expect(await drainIssueWriteback(gateway.api, NOW, { workflowId: seeded.workflowId })).toBe(1)

    const taskId = randomUUID()
    const createdReq = await asOwner(async (c) => {
      const wf = (
        await c.query<{ package_digest: string; baseline_commit: string }>(
          'SELECT package_digest, baseline_commit FROM managed_workflow WHERE id=$1',
          [seeded.workflowId],
        )
      ).rows[0]
      if (wf === undefined) throw new Error('missing seeded workflow')
      await c.query(
        `INSERT INTO managed_ticket_task(
           id,repo_id,package_digest,ticket_id,ticket_title,baseline_commit,worktree_path,current_stage,status
         ) VALUES($1,$2,$3,'T-593-CONCURRENT','并发换版门禁',$4,$5,'verify','WAITING_HUMAN')`,
        [taskId, seeded.repoId, wf.package_digest, wf.baseline_commit, `${seeded.worktreeRoot}/c`],
      )
      await c.query('UPDATE managed_workflow_node SET ticket_task_id=$2 WHERE workflow_id=$1', [
        seeded.workflowId,
        taskId,
      ])
      const r1 = await openDecisionRequestForTicket(
        {
          task_id: taskId,
          repo_id: seeded.repoId,
          stage: 'verify',
          attempt: 1,
          decision_key: 'storage.engine.choice',
          kind: 'preference',
          question: '批处理存储默认使用哪种引擎？',
          options: ['SQLite', 'DuckDB'],
          action_category: 'business_tradeoff',
          impact: {
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: ['src/store.ts'],
          },
          workflow_digest: wf.package_digest,
          initial_status: 'WAITING_HUMAN',
        },
        NOW,
        c,
      )
      if (!r1.ok) throw r1.error
      await c.query(
        'UPDATE managed_ticket_task SET pending_decision_id=$2,pending_decision_revision=$3 WHERE id=$1',
        [taskId, r1.value.id, r1.value.revision],
      )
      // 在 drain 发生前，发生实质选项扩展换版至 r2，同时在 outbox 中留下待发 r1 与新 r2
      const r2 = await supersedeDecisionRequestForReevalInTx(c, {
        requestId: r1.value.id,
        revision: r1.value.revision,
        now: '2026-12-04T09:05:00Z',
        nextStatus: 'PROCESSING',
        overrides: {
          question: '批处理存储默认使用哪种引擎？（含 PostgreSQL）',
          options: ['SQLite', 'DuckDB', 'PostgreSQL'],
        },
      })
      if (!r2.ok) throw r2.error
      await c.query('UPDATE managed_ticket_task SET pending_decision_revision=$2 WHERE id=$1', [
        taskId,
        r2.value.revision,
      ])
      const esc = await escalateDecisionRequestInTx(
        c,
        r2.value.id,
        r2.value.revision,
        '实质选项扩展至 3 项',
        '2026-12-04T09:05:00Z',
      )
      if (!esc.ok) throw esc.error
      return r2.value
    })

    const sentBefore = gateway.comments.length
    const sentCount = await drainIssueWriteback(gateway.api, '2026-12-04T09:06:00Z', {
      workflowId: seeded.workflowId,
    })
    expect(sentCount).toBe(1)
    expect(gateway.comments.slice(sentBefore)).toHaveLength(1)
    expect(gateway.comments.at(-1)?.body).toContain('PostgreSQL')
    expect(
      await drainIssueWriteback(gateway.api, '2026-12-04T09:06:30Z', {
        workflowId: seeded.workflowId,
      }),
    ).toBe(0)

    // 陈旧修订 r1 的迟到答复必须返回 CONFLICT 且保持任务在 WAITING_HUMAN
    const staleReply = await answerManagedTicketDecision(
      createdReq.id,
      1,
      'option-1',
      '2026-12-04T09:07:00Z',
    )
    expect(staleReply).toMatchObject({ ok: false, error: { kind: 'CONFLICT' } })
    const stillWaiting = await asOwner((c) =>
      c.query<{ status: string; pending_decision_revision: number | null }>(
        'SELECT status, pending_decision_revision FROM managed_ticket_task WHERE id=$1',
        [taskId],
      ),
    )
    expect(stillWaiting.rows[0]).toEqual({ status: 'WAITING_HUMAN', pending_decision_revision: 2 })

    // 仅当前修订 r2 可解锁恢复 READY
    const freshReply = await answerManagedTicketDecision(
      createdReq.id,
      2,
      'option-3',
      '2026-12-04T09:08:00Z',
    )
    expect(freshReply.ok).toBe(true)
    const resumed = await asOwner((c) =>
      c.query<{ status: string; pending_decision_id: string | null }>(
        'SELECT status, pending_decision_id FROM managed_ticket_task WHERE id=$1',
        [taskId],
      ),
    )
    expect(resumed.rows[0]).toEqual({ status: 'READY', pending_decision_id: null })
  })
})
