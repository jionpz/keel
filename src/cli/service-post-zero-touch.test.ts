import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeError, ok, type Result } from '../contracts/errors.js'
import type {
  DeleteBranchInput,
  PullRequestCloseInput,
  PullRequestGateway,
  PullRequestInfo,
  PullRequestInput,
  PullRequestMergeGateway,
  PullRequestMergeInput,
  PullRequestMergeResult,
} from '../contracts/git-provider.js'
import type { IssueComment, IssueCommentPage, IssueGateway } from '../contracts/issue-gateway.js'
import type {
  PullRequestFile,
  PullRequestState,
  PullRequestStateGateway,
  PullRequestStateInput,
} from '../contracts/pull-request-state.js'
import type {
  RequiredCheckGateway,
  RequiredCheckObservationInput,
  RequiredCheckSnapshot,
} from '../contracts/required-checks.js'
import {
  clearIssueIntakeStatus,
  queryRepoQueueStatus,
  syncIssueIntakeVisibility,
} from '../control/intake-visibility.js'
import { runActionGatewayOnce } from '../control/managed/action-gateway.js'
import { handleAutomationApiRequest } from '../control/managed/automation-api.js'
import { createAutomationToken } from '../control/managed/automation-token-store.js'
import { runCheckGatewayOnce } from '../control/managed/check-gateway.js'
import { recordDelegationPolicy } from '../control/managed/decision-store.js'
import { fixtureRoutePackage } from '../control/managed/route-test-utils.js'
import { syncManagedSpecSupplements } from '../control/managed/spec-supplement-sync.js'
import {
  createManagedTicketTask,
  type ManagedTicketWorker,
  tickManagedTicket,
} from '../control/managed/ticket-runtime.js'
import { fixtureTicketPackage } from '../control/managed/ticket-test-utils.js'
import { diffDigest } from '../control/managed/ticket-workspace.js'
import { asOwner, closePool } from '../fact/db.js'
import { GitCliPushGateway } from '../fact/git-push.js'
import type { DelegationPolicyVersion } from '../generated/managed.js'
import { sha256CanonicalJson, sha256Text } from '../shared/canonical-json.js'
import { listenTestServer } from '../test-support/http-server.js'
import { registerRepoMain } from './register-repo.js'

vi.setConfig({ testTimeout: 60_000 })

const run = promisify(execFile)
const NOW = '2026-12-04T10:00:00.000Z'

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

function zeroTouchPolicy(projectId: string, remoteUrl: string): DelegationPolicyVersion {
  return {
    schema_version: '1.0',
    id: randomUUID(),
    policy_id: 'r1-r7-joint-policy',
    version: 1,
    project_id: projectId,
    approved_by_owner: 'owner-test',
    approved_at: '2026-12-01T00:00:00.000Z',
    valid_from: '2026-12-01T00:00:00.000Z',
    valid_until: '2027-01-01T00:00:00.000Z',
    created_at: '2026-12-01T00:00:00.000Z',
    rules: [
      {
        id: 'allow-push',
        decision_kinds: ['approval'],
        actions: ['push_and_pr'],
        environments: ['production'],
        reversibility: 'reversible',
        resource_selectors: ['*'],
        mode: 'delegated',
        required_evidence: [],
        required_checks: ['CI/check'],
        impact_limits: {
          environments: ['production'],
          reversibilities: ['reversible'],
          max_affected_resources: 8,
        },
        budget_limits: {},
      },
      {
        id: 'allow-merge',
        decision_kinds: ['approval'],
        actions: ['merge_pr'],
        environments: ['production'],
        reversibility: 'partially_reversible',
        resource_selectors: [remoteUrl, 'base:main'],
        mode: 'delegated',
        required_checks: ['CI/check'],
        required_evidence: ['diff', 'verify', 'review', 'checks'],
        impact_limits: {
          environments: ['production'],
          reversibilities: ['partially_reversible'],
          max_affected_resources: 8,
        },
        budget_limits: { max_attempts: 3 },
      },
    ],
  } as unknown as DelegationPolicyVersion
}

class JointPullRequestGateway implements PullRequestGateway {
  readonly prs = new Map<string, PullRequestInfo & { body: string }>()
  async createPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo>> {
    const existing = this.prs.get(input.headBranch)
    if (existing !== undefined) {
      return ok({ number: existing.number, url: existing.url, created: false })
    }
    const created = {
      number: 701,
      url: `${input.remoteUrl}/pull/701`,
      created: true,
      body: input.body,
    }
    this.prs.set(input.headBranch, created)
    return ok({ number: created.number, url: created.url, created: true })
  }
}

class JointCheckGateway implements RequiredCheckGateway {
  headSha = ''

  async observeRequiredChecks(
    input: RequiredCheckObservationInput,
  ): Promise<Result<RequiredCheckSnapshot>> {
    return ok({
      repoId: input.repoId,
      repo: 'acme/joint',
      remoteUrl: input.remoteUrl,
      prNumber: input.prNumber,
      prUrl: `${input.remoteUrl}/pull/${input.prNumber}`,
      prState: 'open',
      prMerged: false,
      headBranch: 'ai/joint-1',
      baseBranch: 'main',
      headSha: input.expectedHeadSha ?? this.headSha,
      observedAt: NOW,
      checks: input.requiredChecks.map((name, idx) => ({
        name,
        source: 'check_run',
        conclusion: 'success',
        externalId: `chk-${idx + 1}`,
        detailsUrl: null,
      })),
    })
  }
}

class JointStateAndMergeGateway implements PullRequestStateGateway, PullRequestMergeGateway {
  headSha = ''
  readonly mergeInputs: PullRequestMergeInput[] = []
  mergedSha = ''

  async getPullRequest(input: PullRequestStateInput): Promise<Result<PullRequestState>> {
    return ok({
      number: input.number,
      url: `${input.remoteUrl}/pull/${input.number}`,
      headBranch: 'ai/joint-1',
      headSha: this.headSha,
      baseBranch: 'main',
      state: this.mergedSha === '' ? 'open' : 'closed',
      merged: this.mergedSha !== '',
      mergedAt: this.mergedSha === '' ? null : NOW,
      mergeSha: this.mergedSha === '' ? null : this.mergedSha,
      mergeableState: 'clean',
      closedAt: this.mergedSha === '' ? null : NOW,
    })
  }

  async listPullRequestFiles(
    _input: PullRequestStateInput,
  ): Promise<Result<readonly PullRequestFile[]>> {
    return ok([{ filename: 'src/security/auth.ts', previousFilename: null }])
  }

  async mergePullRequest(input: PullRequestMergeInput): Promise<Result<PullRequestMergeResult>> {
    this.mergeInputs.push(input)
    this.mergedSha = '9'.repeat(40)
    return ok({
      merged: true,
      sha: this.mergedSha,
      message: 'merged',
    })
  }

  async deleteBranch(_input: DeleteBranchInput): Promise<Result<boolean>> {
    return ok(true)
  }

  async closePullRequest(_input: PullRequestCloseInput): Promise<Result<boolean>> {
    return ok(true)
  }
}

describe('R1–R7（#240 / #250）· Post-Zero-Touch 联合端到端验收闭环', () => {
  beforeEach(async () => {
    await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
  })

  afterAll(closePool)

  it('串联仓库迁徙(R7)、加审(R1)、自动化通道/外部证据(R2)、PR 决策(R3)、规范补充(R4)、排队可见性(R5)与合并模板(R6)', async () => {
    const base = await mkdtemp(join(tmpdir(), 'keel-joint-r1-r7-'))
    try {
      const bareRemote = join(base, 'remote.git')
      const repoDir = join(base, 'repo')
      const worktreeDir = join(base, 'wt-joint')
      const routePkgPath = join(base, 'merged-route.json')
      const ticketPkgPath = join(base, 'ticket.json')

      await run('git', ['init', '--bare', bareRemote])
      await run('git', ['--git-dir', bareRemote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
      await run('git', ['init', '-b', 'main', repoDir])
      await git(repoDir, 'config', 'user.name', 'Keel Owner')
      await git(repoDir, 'config', 'user.email', 'owner@example.test')
      await mkdir(join(repoDir, 'src'), { recursive: true })
      await writeFile(join(repoDir, 'src', 'app.ts'), 'export const v = 1\n')
      await git(repoDir, 'add', '-A')
      await git(repoDir, 'commit', '-m', 'chore: initial baseline')
      await git(repoDir, 'remote', 'add', 'origin', `file://${bareRemote}`)
      await git(repoDir, 'push', '-u', 'origin', 'main')

      await writeFile(
        routePkgPath,
        JSON.stringify(fixtureRoutePackage({ completionTarget: 'merged' })),
      )

      // R1 + R4 + R6 + R7：以 managed 注册含加审、可信评论名单、route 包与合并模板的仓库
      const remoteUrl = `file://${bareRemote}`
      await registerRepoMain([
        remoteUrl,
        '--local-path',
        repoDir,
        '--ingress-engine',
        'managed',
        '--route-package',
        routePkgPath,
        '--issue-writeback',
        'comment_and_close',
        '--elevated-review',
        'on',
        '--elevated-paths',
        'src/security/**',
        '--elevated-review-profile',
        'strict-security',
        '--elevated-review-passes',
        '1',
        '--trusted-spec-authors',
        'jionpz',
        '--merge-commit-title-template',
        'feat(joint): {issue_title} (#{pr_number})',
        '--merge-commit-body-template',
        'Issue=#{issue_number} SHA={head_sha}',
      ])
      const registered = await asOwner(async (client) => {
        const res = await client.query<{ id: string; ingress_engine: string }>(
          'SELECT id, ingress_engine FROM repo WHERE remote_url = $1',
          [remoteUrl],
        )
        return res.rows[0]
      })
      expect(registered).toBeDefined()
      if (!registered) return
      expect(registered.ingress_engine).toBe('managed')
      const repoId = registered.id

      // 发布 Zero-Touch delegation policy
      const policy = await recordDelegationPolicy(zeroTouchPolicy(repoId, remoteUrl))
      expect(policy.ok).toBe(true)

      // R5：Issue #99 先因并发槽位满进入 queued_capacity，原地生成单条状态评论；随后接单并清理
      const intakeComments = new Map<number, IssueComment[]>()
      let seq = 10
      const fakeIssueGw: IssueGateway = {
        async issueActor() {
          return ok('jionpz')
        },
        async listIssueComments(_r, num): Promise<Result<IssueCommentPage>> {
          return ok({ comments: [...(intakeComments.get(num) ?? [])], truncated: false })
        },
        async createIssueComment(_r, num, body) {
          const item: IssueComment = {
            id: seq++,
            body,
            author: 'jionpz',
            authorAssociation: 'OWNER',
            createdAt: NOW,
          }
          intakeComments.set(num, [...(intakeComments.get(num) ?? []), item])
          return ok(item)
        },
        async updateIssueComment(_r, id, body) {
          for (const [n, list] of intakeComments.entries()) {
            const idx = list.findIndex((c) => c.id === id)
            if (idx !== -1) {
              const updated: IssueComment = {
                id,
                body,
                author: 'jionpz',
                authorAssociation: 'OWNER',
                createdAt: NOW,
              }
              const next = [...list]
              next[idx] = updated
              intakeComments.set(n, next)
              return ok(updated)
            }
          }
          return ok({ id, body, author: 'jionpz', createdAt: NOW })
        },
        async closeIssue() {
          return ok(undefined)
        },
      }
      const queued = await syncIssueIntakeVisibility({
        repoId,
        remoteUrl,
        issueNumber: 99,
        issueTitle: '联合验收需求',
        status: 'queued_capacity',
        reason: '并发槽位已满',
        activeCount: 3,
        concurrencyLimit: 3,
        issueWriteback: 'comment_and_close',
        gateway: fakeIssueGw,
        now: NOW,
      })
      expect(queued.action).toBe('created')
      expect(await queryRepoQueueStatus(repoId)).toMatchObject({
        counts: { queued_capacity: 1 },
      })

      await clearIssueIntakeStatus(repoId, remoteUrl, 99, {
        resolution: 'accepted',
        issueWriteback: 'comment_and_close',
        gateway: fakeIssueGw,
      })
      expect(intakeComments.get(99)?.[0]?.body).toContain('已接单开始处理')

      // 建立托管 worktree 与 workflow/ticket，包含 R4 增量规范补充（含非授权评论过滤）
      await run('git', [
        'clone',
        '--no-hardlinks',
        '--branch',
        'main',
        `file://${bareRemote}`,
        worktreeDir,
      ])
      await git(worktreeDir, 'config', 'user.name', 'Keel Worker')
      await git(worktreeDir, 'config', 'user.email', 'worker@example.test')
      await git(worktreeDir, 'checkout', '-b', 'ai/joint-1')

      await writeFile(
        ticketPkgPath,
        JSON.stringify(fixtureTicketPackage({ completionTarget: 'merged' })),
      )
      const createdTicket = await createManagedTicketTask(repoId, ticketPkgPath, worktreeDir)
      expect(createdTicket.ok).toBe(true)
      if (!createdTicket.ok) return
      const taskId = createdTicket.value

      const wfId = randomUUID()
      const pkgDigest = (
        await asOwner((c) =>
          c.query<{ package_digest: string }>(
            'SELECT package_digest FROM managed_ticket_task WHERE id=$1',
            [taskId],
          ),
        )
      ).rows[0]?.package_digest as string
      const baseCommit = await git(worktreeDir, 'rev-parse', 'HEAD')
      const plan = { schema_version: '1.0', size: 'S', rationale: 'joint', tickets: [] }
      await asOwner(async (c) => {
        await c.query(
          `INSERT INTO managed_workflow(
             id, repo_id, package_digest, repo_config_digest, baseline_commit,
             worktree_root, request, scope_paths, external_issue, completion_target,
             status, current_graph_version
           ) VALUES ($1, $2, $3, $4, $5, $6, 'GitHub issue acme/joint#99：联合验收', '["*"]'::jsonb, 'acme/joint#99', 'merged', 'RUNNING', 1)`,
          [wfId, repoId, pkgDigest, '0'.repeat(64), baseCommit, base],
        )
        await c.query(
          `INSERT INTO managed_workflow_graph(workflow_id, version, plan_digest, plan, status)
           VALUES ($1, 1, $2, $3::jsonb, 'COMMITTED')`,
          [wfId, sha256CanonicalJson(plan), JSON.stringify(plan)],
        )
        await c.query(
          `INSERT INTO managed_workflow_node(
             id, workflow_id, graph_version, node_key, ticket_id, external_issue, ticket_title,
             ticket_size, depends_on, scope_paths, acceptance, status, ticket_task_id
           ) VALUES ($1, $2, 1, 'n1', 'T-JOINT', 'acme/joint#99', '联合验收任务', 'S', '[]'::jsonb, '["*"]'::jsonb, '["done"]'::jsonb, 'RUNNING', $3)`,
          [randomUUID(), wfId, taskId],
        )
      })

      intakeComments.set(99, [
        ...(intakeComments.get(99) ?? []),
        {
          id: 500,
          body: '请覆盖 src/security/auth.ts 审计开关',
          author: 'jionpz',
          authorAssociation: 'OWNER',
          createdAt: '2026-12-04T10:01:00.000Z',
        },
        {
          id: 501,
          body: '未经授权的评论应被忽略',
          author: 'outsider',
          authorAssociation: 'NONE',
          createdAt: '2026-12-04T10:01:10.000Z',
        },
      ])
      const preSync = await syncManagedSpecSupplements(fakeIssueGw, '2026-12-04T10:02:00.000Z')
      expect(preSync.applied.map((a) => a.commentId)).toEqual([500])

      // 走完 execute -> verify -> review（命中 src/security/** 触发 R1 elevated_review）-> land -> push_and_pr -> check-gateway -> merge_pr.elevated_review WAITING_HUMAN
      let sawSpecSupplement = false
      let sawElevatedReview = false
      let sawReworkFeedback = false
      let round = 1
      const worker: ManagedTicketWorker = {
        harness: 'pi',
        toolInventory: ['read', 'edit', 'write', 'bash', 'Agent', 'web_search', 'fetch_content'],
        async run(stageInput) {
          const headNow = await git(worktreeDir, 'rev-parse', 'HEAD')
          if (stageInput.stage === 'execute') {
            sawSpecSupplement = stageInput.context.sections.some((s) => s.id === 'spec_supplements')
            if (round === 2) {
              sawReworkFeedback = stageInput.context.sections.some((s) => s.id === 'pr_rework')
            }
            await mkdir(join(worktreeDir, 'src', 'security'), { recursive: true })
            await writeFile(
              join(worktreeDir, 'src', 'security', 'auth.ts'),
              round === 1
                ? 'export const audit = true\n'
                : 'export const audit = true\nexport const auditVersion = 2\n',
            )
            await git(worktreeDir, 'add', '-A')
            await git(
              worktreeDir,
              'commit',
              '-m',
              round === 1 ? 'feat: add security audit toggle' : 'feat: add auditVersion export',
            )
            const commit = await git(worktreeDir, 'rev-parse', 'HEAD')
            return {
              ok: true,
              value: {
                output: {
                  schema_version: '1.0',
                  stage: 'execute',
                  status: 'completed',
                  summary: 'implemented',
                  commit,
                  worktree_head: commit,
                },
                usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0, cost_basis: 'estimated' },
              },
            }
          }
          if (stageInput.stage === 'verify') {
            return {
              ok: true,
              value: {
                output: {
                  schema_version: '1.0',
                  stage: 'verify',
                  status: 'completed',
                  summary: 'verified',
                  worktree_head: headNow,
                  checks: [
                    {
                      command: 'pnpm test',
                      exit_code: 0,
                      passed: true,
                      output_digest: sha256Text('ok'),
                      output_excerpt: 'ok',
                    },
                  ],
                },
                usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0, cost_basis: 'estimated' },
              },
            }
          }
          if (stageInput.stage === 'review') {
            if (stageInput.model_profile_override === 'strict-security') {
              sawElevatedReview =
                sawElevatedReview ||
                stageInput.context.sections.some((s) => s.id === 'elevated_review')
              return {
                ok: false,
                error: makeError(
                  'HARNESS_UNAVAILABLE',
                  'elevated model deferred to external review',
                ),
                usage: { tokens_in: 0, tokens_out: 0, cost_usd: 0, cost_basis: 'estimated' },
              }
            }
            const d = await diffDigest(worktreeDir, baseCommit, headNow)
            if (!d.ok) throw new Error(d.error.detail)
            return {
              ok: true,
              value: {
                output: {
                  schema_version: '1.0',
                  stage: 'review',
                  status: 'completed',
                  summary: 'reviewed ok',
                  review: { reviewed_commit: headNow, diff_digest: d.value, findings: [] },
                },
                usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0, cost_basis: 'estimated' },
              },
            }
          }
          return {
            ok: true,
            value: {
              output: {
                schema_version: '1.0',
                stage: 'land',
                status: 'completed',
                summary: 'ready to push',
                land: {
                  branch: 'ai/joint-1',
                  commit: headNow,
                  action_intent: {
                    kind: 'push_and_pr',
                    remote: 'origin',
                    pr_title: '联合验收PR',
                    pr_body: 'body',
                  },
                },
              },
              usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0, cost_basis: 'estimated' },
            },
          }
        },
      }

      for (let i = 0; i < 4; i++) {
        const ticked = await tickManagedTicket(worker, taskId)
        expect(ticked.ok).toBe(true)
      }
      expect(sawSpecSupplement).toBe(true)
      expect(sawElevatedReview).toBe(true)

      const prHead1 = await git(worktreeDir, 'rev-parse', 'HEAD')
      const prGw = new JointPullRequestGateway()
      const checkGw = new JointCheckGateway()
      const mergeGw = new JointStateAndMergeGateway()
      checkGw.headSha = prHead1
      mergeGw.headSha = prHead1

      let gatewayClock = NOW
      const actionDeps = {
        push: new GitCliPushGateway(),
        pullRequests: prGw,
        pullRequestMerge: mergeGw,
        pullRequestStates: mergeGw,
        now: () => gatewayClock,
      }
      const pushed1 = await runActionGatewayOnce(actionDeps)
      expect(pushed1.ok).toBe(true)

      const checked1 = await runCheckGatewayOnce({
        checks: checkGw,
        pullRequestStates: mergeGw,
        now: () => gatewayClock,
      })
      expect(checked1.ok).toBe(true)

      // R1：checks 通过后由门禁自动评估 elevated_review，缺外部加审时降级为 WAITING_HUMAN
      const status1 = (
        await asOwner((c) =>
          c.query<{ status: string }>('SELECT status FROM managed_ticket_task WHERE id=$1', [
            taskId,
          ]),
        )
      ).rows[0]?.status
      expect(status1).toBe('WAITING_HUMAN')

      // R2 + R3：签发 scoped automation token，先走 PR 返工决策（rework）二轮提交，再提交外部 pass 审查证据自动解锁 merge_pr
      const tok = await createAutomationToken({
        repoId,
        name: 'joint-bot',
        scopes: ['read_pending', 'submit_evidence', 'decide:rework'],
        createdBy: 'owner-test',
        now: NOW,
      })
      expect(tok.ok).toBe(true)
      if (!tok.ok) return

      const srv = createServer((req, res) => {
        handleAutomationApiRequest(req, res, {
          boundHost: '127.0.0.1',
          now: () => gatewayClock,
          mergeGateway: mergeGw,
          pullRequestStates: mergeGw,
        }).catch(() => res.end())
      })
      const net = await listenTestServer(srv)
      let prHead2 = prHead1
      try {
        const pendingRes = await net.fetch(
          `${net.baseUrl}/api/v1/automation/repos/${repoId}/pending-decisions`,
          { headers: { authorization: `Bearer ${tok.value.rawToken}` } },
        )
        expect(pendingRes.status).toBe(200)
        const pendingJson = (await pendingRes.json()) as {
          items: { request_id: string; action_category: string }[]
        }
        expect(pendingJson.items[0]?.action_category).toBe('merge_pr.elevated_review')
        const requestId = pendingJson.items[0]?.request_id as string

        const queueRes = await net.fetch(
          `${net.baseUrl}/api/v1/automation/repos/${repoId}/queue-status`,
          { headers: { authorization: `Bearer ${tok.value.rawToken}` } },
        )
        expect(queueRes.status).toBe(200)
        const queueJson = (await queueRes.json()) as { counts: { waiting_human: number } }
        expect(queueJson.counts.waiting_human).toBe(1)

        // R3：提交 rework 返工决定并驱动第 2 轮重做
        const reworkRes = await net.fetch(
          `${net.baseUrl}/api/v1/automation/repos/${repoId}/decisions/${requestId}/resolve`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${tok.value.rawToken}`,
            },
            body: JSON.stringify({
              decision: 'rework',
              head_sha: prHead1,
              feedback: '请补充 auditVersion 导出',
            }),
          },
        )
        expect(reworkRes.status).toBe(200)

        round = 2
        gatewayClock = '2026-12-04T10:05:00.000Z'
        for (let i = 0; i < 4; i++) {
          const ticked = await tickManagedTicket(worker, taskId)
          expect(ticked.ok).toBe(true)
        }
        expect(sawReworkFeedback).toBe(true)

        prHead2 = await git(worktreeDir, 'rev-parse', 'HEAD')
        checkGw.headSha = prHead2
        mergeGw.headSha = prHead2

        expect((await runActionGatewayOnce(actionDeps)).ok).toBe(true)
        expect(
          (
            await runCheckGatewayOnce({
              checks: checkGw,
              pullRequestStates: mergeGw,
              now: () => gatewayClock,
            })
          ).ok,
        ).toBe(true)
        const status2 = (
          await asOwner((c) =>
            c.query<{ status: string }>('SELECT status FROM managed_ticket_task WHERE id=$1', [
              taskId,
            ]),
          )
        ).rows[0]?.status
        expect(status2).toBe('WAITING_HUMAN')

        const evidenceRes = await net.fetch(
          `${net.baseUrl}/api/v1/automation/repos/${repoId}/tickets/${taskId}/review-evidence`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${tok.value.rawToken}`,
            },
            body: JSON.stringify({
              head_sha: prHead2,
              pr_number: 701,
              reviewer_id: 'security-bot',
              profile: 'strict-security',
              verdict: 'pass',
              summary: '独立加审通过',
            }),
          },
        )
        expect(evidenceRes.status).toBe(200)
      } finally {
        await net.close()
      }

      // 执行入队的 merge_pr 并校验 R6 提交模板被真实渲染传入 mergePullRequest
      const merged = await runActionGatewayOnce(actionDeps)
      expect(merged.ok).toBe(true)
      expect(mergeGw.mergeInputs).toHaveLength(1)
      expect(mergeGw.mergeInputs[0]?.commitTitle).toContain('(#701)')
      expect(mergeGw.mergeInputs[0]?.commitMessage).toContain('Issue=#99')
      expect(mergeGw.mergeInputs[0]?.commitMessage).toContain(`SHA=${prHead2}`)
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })
})
