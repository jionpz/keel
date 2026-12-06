import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createConsoleHandler } from '../../cli/console.js'
import { ok, type Result } from '../../contracts/errors.js'
import type {
  DeleteBranchInput,
  PullRequestCloseInput,
  PullRequestGateway,
  PullRequestInfo,
  PullRequestInput,
  PullRequestMergeGateway,
  PullRequestMergeInput,
  PullRequestMergeResult,
} from '../../contracts/git-provider.js'
import type {
  PullRequestState,
  PullRequestStateGateway,
  PullRequestStateInput,
} from '../../contracts/pull-request-state.js'
import type {
  RequiredCheckGateway,
  RequiredCheckObservationInput,
  RequiredCheckSnapshot,
} from '../../contracts/required-checks.js'
import { CLAUDE_TOOL_INVENTORY_2_1_314 } from '../../execution/adapters/claude-code.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import type { DelegationPolicyVersion, JstackRoutePackage } from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { runActionGatewayOnce } from './action-gateway.js'
import {
  createAutomationToken,
  listAutomationTokens,
  revokeAutomationToken,
} from './automation-token-store.js'
import { runCheckGatewayOnce } from './check-gateway.js'
import { recordDelegationPolicy } from './decision-store.js'
import { getManagedTicket, type ManagedTicketWorker } from './ticket-runtime.js'
import { diffDigest } from './ticket-workspace.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 30_000 })

const run = promisify(execFile)
const NOW = '2026-12-02T00:00:00.000Z'
const MERGE_SHA = '8'.repeat(40)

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
    policy_id: 'zero-touch-delivery',
    version: 1,
    project_id: projectId,
    approved_by_owner: 'owner-test',
    approved_at: '2026-11-01T00:00:00.000Z',
    valid_from: '2026-11-01T00:00:00.000Z',
    rules: [
      {
        id: 'push-and-pr',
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
        required_checks: ['ci/test'],
        mode: 'delegated',
      },
      {
        id: 'merge-pr',
        decision_kinds: ['approval'],
        actions: ['merge_pr'],
        resource_selectors: [remoteUrl, 'base:main'],
        environments: ['production'],
        reversibility: 'partially_reversible',
        impact_limits: {
          environments: ['production'],
          reversibilities: ['partially_reversible'],
          max_affected_resources: 4,
        },
        budget_limits: { max_attempts: 4 },
        required_evidence: ['diff', 'verify', 'review', 'checks'],
        required_checks: ['ci/test'],
        mode: 'delegated',
      },
    ],
    created_at: '2026-11-01T00:00:00.000Z',
  } as unknown as DelegationPolicyVersion
}

class FakePrGateway
  implements
    PullRequestGateway,
    PullRequestStateGateway,
    PullRequestMergeGateway,
    RequiredCheckGateway
{
  readonly createCalls: PullRequestInput[] = []
  readonly mergeCalls: PullRequestMergeInput[] = []
  readonly closeCalls: PullRequestCloseInput[] = []
  headSha = ''
  headBranch = ''
  prNumber = 77
  prUrl = 'https://github.com/acme/widget/pull/77'
  merged = false
  closed = false

  async createPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo>> {
    this.createCalls.push(input)
    this.headBranch = input.headBranch
    return ok({
      number: this.prNumber,
      url: this.prUrl,
      created: this.createCalls.length === 1,
    })
  }

  async observeRequiredChecks(
    input: RequiredCheckObservationInput,
  ): Promise<Result<RequiredCheckSnapshot>> {
    this.headSha = input.expectedHeadSha ?? this.headSha
    return ok({
      repoId: input.repoId,
      repo: 'acme/widget',
      remoteUrl: input.remoteUrl,
      prNumber: input.prNumber,
      prUrl: this.prUrl,
      prState: 'open',
      headBranch: this.headBranch,
      baseBranch: 'main',
      headSha: this.headSha,
      observedAt: input.observedAt,
      checks: [
        {
          name: 'ci/test',
          source: 'check_run',
          conclusion: 'success',
          externalId: `cr-${this.headSha.slice(0, 8)}`,
          detailsUrl: 'https://github.com/acme/widget/runs/1',
        },
      ],
    })
  }

  async getPullRequest(_input: PullRequestStateInput): Promise<Result<PullRequestState>> {
    return ok({
      number: this.prNumber,
      url: this.prUrl,
      state: this.merged || this.closed ? 'closed' : 'open',
      merged: this.merged,
      mergedAt: this.merged ? NOW : null,
      mergeSha: this.merged ? MERGE_SHA : null,
      closedAt: this.merged || this.closed ? NOW : null,
      headSha: this.headSha,
      headBranch: this.headBranch,
      baseBranch: 'main',
      mergeableState: 'clean',
    })
  }

  async mergePullRequest(input: PullRequestMergeInput): Promise<Result<PullRequestMergeResult>> {
    this.mergeCalls.push(input)
    this.merged = true
    return ok({
      merged: true,
      sha: MERGE_SHA,
      message: 'Pull Request successfully merged',
    })
  }

  async closePullRequest(input: PullRequestCloseInput): Promise<Result<boolean>> {
    this.closeCalls.push(input)
    this.closed = true
    return ok(true)
  }

  async deleteBranch(_input: DeleteBranchInput): Promise<Result<boolean>> {
    return ok(true)
  }

  async listPullRequestFiles() {
    return ok([])
  }
}

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

async function setupWaitingHumanPr(options: {
  readonly files: Readonly<Record<string, string>>
  readonly protectedPaths?: readonly string[] | null
  readonly elevatedReview?: 'off' | 'on'
  readonly elevatedPaths?: readonly string[] | null
  readonly failElevatedReview?: boolean
}) {
  const base = await mkdtemp(join(tmpdir(), 'keel-t3-auto-'))
  const remote = join(base, 'remote.git')
  const root = join(base, 'repo')
  const worktreeRoot = join(base, 'worktrees')
  await mkdir(worktreeRoot, { recursive: true })
  await run('git', ['init', '--bare', remote])
  await run('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
  await run('git', ['init', '-b', 'main', root])
  await git(root, 'config', 'user.name', 'Keel Test')
  await git(root, 'config', 'user.email', 'keel@example.test')
  await mkdir(join(root, '.github'), { recursive: true })
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFile(join(root, 'README.md'), '# base\n')
  await writeFile(join(root, '.github', '.keep'), '')
  await writeFile(join(root, 'src', 'index.ts'), 'export const base = true\n')
  await git(root, 'add', '-A')
  await git(root, 'commit', '-m', 'initial')
  await git(root, 'remote', 'add', 'origin', remote)
  await git(root, 'push', '-u', 'origin', 'main')

  const repoId = randomUUID()
  const otherRepoId = randomUUID()
  const remoteUrl = `file://${remote}`
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(
         id,provider,remote_url,default_branch,local_path,issue_writeback,
         merge_method,delete_branch_on_merge,protected_paths,max_auto_merge_files,
         elevated_review,elevated_paths,elevated_review_profile,elevated_review_passes
       ) VALUES
         ($1,'github',$2,'main',$3,'comment_and_close','squash',true,$4,30,$5,$6,$7,1),
         ($8,'github','https://github.com/acme/other','main','/tmp/other','off','squash',true,NULL,30,'off',NULL,NULL,1)`,
      [
        repoId,
        remoteUrl,
        root,
        options.protectedPaths == null ? null : JSON.stringify(options.protectedPaths),
        options.elevatedReview ?? 'off',
        options.elevatedPaths == null ? null : JSON.stringify(options.elevatedPaths),
        options.elevatedReview === 'on' ? 'strict-security' : null,
        otherRepoId,
      ],
    ),
  )
  const policy = zeroTouchPolicy(repoId, remoteUrl)
  const recorded = await recordDelegationPolicy(policy)
  if (!recorded.ok) throw new Error(recorded.error.detail)

  const routePkg = fixtureRoutePackage({
    completionTarget: 'merged',
    capabilityMode: 'needs-only',
  }) as unknown as JstackRoutePackage
  const packagePath = join(base, 'route-package.json')
  await writeFile(packagePath, JSON.stringify(routePkg))

  const created = await createManagedWorkflow(repoId, packagePath, '完成自动化通道验证', {
    scopePaths: ['.github', 'src'],
    worktreeRoot,
    externalIssue: 'acme/widget#246',
  })
  if (!created.ok) throw new Error(created.error.detail)

  let executeRound = 0
  const stageWorker = {
    harness: 'pi',
    toolInventory: ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash'],
    run: async (input: Parameters<ManagedTicketWorker['run']>[0]) => {
      if (input.stage === 'execute') {
        executeRound += 1
        if (executeRound === 1) {
          for (const [relPath, content] of Object.entries(options.files)) {
            const full = join(input.workspace_path, relPath)
            await mkdir(dirname(full), { recursive: true })
            await writeFile(full, content)
          }
        } else {
          const patchFile = join(input.workspace_path, 'src', 'rework-fix.ts')
          await mkdir(dirname(patchFile), { recursive: true })
          await writeFile(patchFile, `export const round = ${executeRound}\n`)
        }
        await git(input.workspace_path, 'add', '-A')
        await git(input.workspace_path, 'commit', '-m', `feat: round ${executeRound}`)
        const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
        return {
          ok: true as const,
          value: {
            usage: { tokens_in: 50, tokens_out: 25, cost_usd: 0.01, cost_basis: 'billed' as const },
            output: {
              schema_version: '1.0' as const,
              stage: 'execute' as const,
              status: 'completed' as const,
              summary: `round ${executeRound}`,
              commit: sha,
            },
          },
        }
      }
      if (input.stage === 'verify') {
        return {
          ok: true as const,
          value: {
            usage: { tokens_in: 40, tokens_out: 20, cost_usd: 0.01, cost_basis: 'billed' as const },
            output: {
              schema_version: '1.0' as const,
              stage: 'verify' as const,
              status: 'completed' as const,
              summary: 'verify ok',
              worktree_head: input.input_commit,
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
          },
        }
      }
      if (input.stage === 'review') {
        if (input.model_profile_override !== undefined && options.failElevatedReview) {
          return {
            ok: false as const,
            error: {
              kind: 'HARNESS_UNAVAILABLE' as const,
              detail: '外部模型加审额度耗尽',
              retryable: true,
            },
            usage: { tokens_in: 0, tokens_out: 0, cost_usd: 0, cost_basis: 'billed' as const },
          }
        }
        const digest = await diffDigest(
          input.workspace_path,
          input.baseline_commit,
          input.input_commit,
        )
        if (!digest.ok) throw new Error(digest.error.detail)
        return {
          ok: true as const,
          value: {
            usage: { tokens_in: 40, tokens_out: 20, cost_usd: 0.01, cost_basis: 'billed' as const },
            output: {
              schema_version: '1.0' as const,
              stage: 'review' as const,
              status: 'completed' as const,
              summary: 'review ok',
              review: {
                reviewed_commit: input.input_commit,
                diff_digest: digest.value,
                findings: [],
              },
            },
          },
        }
      }
      const branch = await git(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
      return {
        ok: true as const,
        value: {
          usage: { tokens_in: 20, tokens_out: 10, cost_usd: 0.01, cost_basis: 'billed' as const },
          output: {
            schema_version: '1.0' as const,
            stage: 'land' as const,
            status: 'completed' as const,
            summary: 'land ok',
            land: {
              commit: input.input_commit,
              branch,
              action_intent: {
                kind: 'push_and_pr' as const,
                remote: 'origin',
                pr_title: 'feat: automation channel test',
                pr_body: 'PR body',
              },
            },
          },
        },
      }
    },
  }

  const claudeReviewWorker = {
    ...stageWorker,
    harness: 'claude-code',
    toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
  }
  const gateway = new FakePrGateway()
  const workflowId = created.value
  const worker: ManagedWorkflowWorker = {
    ...stageWorker,
    selectStage: (stage) => (stage === 'review' ? claudeReviewWorker : stageWorker),
    pullRequests: gateway,
    plan: async () => ({
      ok: true as const,
      value: {
        usage: { tokens_in: 50, tokens_out: 25, cost_usd: 0.005, cost_basis: 'billed' as const },
        output: {
          ...fixtureRoutePlan('XS', 1),
          tickets: [
            {
              key: 'ticket-1',
              ticket_id: 'JT-T3-1',
              title: '完成自动化通道验证',
              size: 'XS',
              depends_on: [],
              scope_paths: ['.github', 'src'],
              acceptance: ['checks and review pass'],
            },
          ],
        },
      },
    }),
  }

  let tickMs = Date.parse(NOW)
  const nextIso = () => new Date(++tickMs).toISOString()
  const actionDeps = {
    push: new GitCliPushGateway(null),
    pullRequests: gateway,
    pullRequestMerge: gateway,
    pullRequestStates: gateway,
    now: nextIso,
  }
  const checkDeps = {
    checks: gateway,
    pullRequestStates: gateway,
    now: nextIso,
  }

  for (let i = 0; i < 8; i++) {
    const t = await tickManagedWorkflow(worker, workflowId)
    if (!t.ok) throw new Error(t.error.detail)
    if (t.value?.status === 'PAUSED' || t.value?.status === 'FAILED') {
      throw new Error(`tick ${i} halted: ${t.value.status} ${t.value.error ?? ''}`)
    }
    if (t.value?.status === 'WAITING_GATEWAY') break
  }
  await runActionGatewayOnce(actionDeps)
  await runCheckGatewayOnce(checkDeps)

  const taskRow = await asRole('keel_control', async (c) => {
    const r = await c.query<{ id: string }>(
      `SELECT ticket_task_id AS id FROM managed_workflow_node WHERE workflow_id=$1 ORDER BY graph_version DESC LIMIT 1`,
      [workflowId],
    )
    return r.rows[0]
  })
  if (taskRow === undefined) throw new Error('missing ticket task')
  const taskRes = await getManagedTicket(taskRow.id)
  if (!taskRes.ok) throw new Error(taskRes.error.detail)
  const headShaRow = await asRole('keel_control', async (c) => {
    const r = await c.query<{ head_sha: string }>(
      `SELECT head_sha FROM managed_check_target WHERE task_id=$1 AND status='READY' ORDER BY created_at DESC LIMIT 1`,
      [taskRow.id],
    )
    return r.rows[0]?.head_sha ?? ''
  })
  if (headShaRow === '') throw new Error('missing READY head_sha')
  gateway.headSha = headShaRow
  return {
    repoId,
    otherRepoId,
    task: taskRes.value,
    gateway,
    actionDeps,
    workflowId,
    nextIso,
  }
}

async function withConsoleServer(runTest: (baseUrl: string) => Promise<void>): Promise<void> {
  const handler = createConsoleHandler({
    query: (sql, params) =>
      asRole('keel_control', async (c) => (await c.query(sql, params as unknown[])).rows),
    auth: { password: 'console-secret-password' },
    boundHost: '127.0.0.1',
    token: 'csrf-console-token',
  })
  const server = createServer((req, res) => {
    void handler(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (typeof address !== 'object' || address === null) {
    server.close()
    throw new Error('failed to bind console server')
  }
  const baseUrl = `http://127.0.0.1:${address.port}`
  try {
    await runTest(baseUrl)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

describe('自动化受限令牌通道 /api/v1/automation/* 与丰富降级回写 (#246)', () => {
  it('令牌仅存 SHA-256 摘要，支持创建/列表/撤销并隔离浏览器会话与 CSRF 边界', async () => {
    const { repoId, otherRepoId, task, gateway, actionDeps } = await setupWaitingHumanPr({
      files: { '.github/workflows/ci.yml': 'name: CI\n' },
    })
    expect(task.status).toBe('WAITING_HUMAN')
    expect(task.pending_decision_id).not.toBeNull()

    // 核验 R2 降级 GitHub waiting_human 回写包含 tier、PR 链接、headSha、命中路径与可选决定。
    const writebacks = await asOwner((c) =>
      c.query<{ body: string }>(
        `SELECT body FROM issue_delivery
         WHERE repo_id=$1 AND event_name='waiting_human'
         ORDER BY id DESC LIMIT 1`,
        [repoId],
      ),
    )
    const markdown = writebacks.rows[0]?.body ?? ''
    expect(markdown).toContain('PR #77')
    expect(markdown).toContain('https://github.com/acme/widget/pull/77')
    expect(markdown).toContain(gateway.headSha)
    expect(markdown).toContain('.github/workflows/ci.yml')
    expect(markdown).toContain('redline')

    const created = await createAutomationToken({
      repoId,
      name: 'ci-reviewer-bot',
      scopes: ['read_pending', 'decide:approve'],
      createdBy: 'maintainer-cli',
      expiresAt: '2026-12-30T00:00:00.000Z',
      now: NOW,
    })
    if (!created.ok) throw new Error(created.error.detail)
    expect(created.value.rawToken.startsWith('keel_at_')).toBe(true)
    expect(created.value.token.token_prefix).toBe(created.value.rawToken.slice(0, 16))

    const storedRows = await asOwner((c) =>
      c.query<{ token_sha256: string }>(
        `SELECT token_sha256 FROM managed_automation_token WHERE id=$1`,
        [created.value.token.id],
      ),
    )
    expect(storedRows.rows[0]?.token_sha256).toBe(sha256Text(created.value.rawToken))
    const listed = await listAutomationTokens(repoId)
    expect(listed.ok).toBe(true)
    if (listed.ok) expect(listed.value).toHaveLength(1)

    await withConsoleServer(async (baseUrl) => {
      // 1. 登录浏览器 Console 拿到 Cookie，验证浏览器 Cookie 不能调用 /api/v1/automation/*。
      const loginResp = await fetch(`${baseUrl}/api/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Keel-Console': 'csrf-console-token',
        },
        body: JSON.stringify({ password: 'console-secret-password' }),
      })
      expect(loginResp.status).toBe(200)
      const sessionCookie = (loginResp.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
      expect(sessionCookie).toContain('keel_console_session=')

      const cookieOnlyAuto = await fetch(
        `${baseUrl}/api/v1/automation/repos/${repoId}/pending-decisions`,
        { headers: { Cookie: sessionCookie } },
      )
      expect(cookieOnlyAuto.status).toBe(401)

      // 2. 携带 Origin 头的浏览器跨域请求被机器通道拒绝 (403)。
      const originAuto = await fetch(
        `${baseUrl}/api/v1/automation/repos/${repoId}/pending-decisions`,
        {
          headers: {
            Authorization: `Bearer ${created.value.rawToken}`,
            Origin: baseUrl,
          },
        },
      )
      expect(originAuto.status).toBe(403)

      // 3. 浏览器写端点仍然强制 4 道 CSRF + Cookie，不认 Bearer 自动化令牌。
      const bearerOnBrowserWrite = await fetch(`${baseUrl}/api/tickets/${task.id}/pr-decision`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${created.value.rawToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ decision: 'approve', head_sha: gateway.headSha }),
      })
      expect(bearerOnBrowserWrite.status).toBe(401)

      const missingCsrfHeader = await fetch(`${baseUrl}/api/tickets/${task.id}/pr-decision`, {
        method: 'POST',
        headers: {
          Cookie: sessionCookie,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ decision: 'approve', head_sha: gateway.headSha }),
      })
      expect(missingCsrfHeader.status).toBe(403)

      // 4. 跨仓库越权 403，缺 scope (decide:rework) 403，head_sha 不一致 409。
      const crossRepo = await fetch(
        `${baseUrl}/api/v1/automation/repos/${otherRepoId}/pending-decisions`,
        { headers: { Authorization: `Bearer ${created.value.rawToken}` } },
      )
      expect(crossRepo.status).toBe(403)

      const missingScope = await fetch(
        `${baseUrl}/api/v1/automation/repos/${repoId}/decisions/${task.pending_decision_id}/resolve`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${created.value.rawToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            decision: 'rework',
            head_sha: gateway.headSha,
            feedback: 'no permission',
          }),
        },
      )
      expect(missingScope.status).toBe(403)

      const pendingResp = await fetch(
        `${baseUrl}/api/v1/automation/repos/${repoId}/pending-decisions`,
        { headers: { Authorization: `Bearer ${created.value.rawToken}` } },
      )
      expect(pendingResp.status).toBe(200)
      const pendingJson = (await pendingResp.json()) as {
        items: { request_id: string; head_sha: string }[]
      }
      expect(pendingJson.items).toHaveLength(1)
      expect(pendingJson.items[0]?.request_id).toBe(task.pending_decision_id)

      const wrongSha = await fetch(
        `${baseUrl}/api/v1/automation/repos/${repoId}/decisions/${task.pending_decision_id}/resolve`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${created.value.rawToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            decision: 'approve',
            head_sha: '0'.repeat(40),
          }),
        },
      )
      expect(wrongSha.status).toBe(409)

      // 4b. 若待决 requestId 与当前任务 pending_decision_id 不一致，则即便发起 reject 也绝不能关 PR 或篡改任务/决议状态。
      const staleReqToken = await createAutomationToken({
        repoId,
        name: 'reject-bot',
        scopes: ['decide:reject'],
        createdBy: 'maintainer-cli',
        now: NOW,
      })
      if (!staleReqToken.ok) throw new Error(staleReqToken.error.detail)
      const wrongReqId = randomUUID()
      const staleReject = await fetch(
        `${baseUrl}/api/v1/automation/repos/${repoId}/decisions/${wrongReqId}/resolve`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${staleReqToken.value.rawToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            decision: 'reject',
            head_sha: gateway.headSha,
            reason: 'stale race reject must not close PR',
          }),
        },
      )
      expect(staleReject.status).toBe(404)
      expect(gateway.closeCalls).toHaveLength(0)

      // 若任务自身 pending_decision_id 已被替换，传旧 requestId 调用 resolveManagedPrDecision 同样 fail-closed 且不关 PR。
      const { resolveManagedPrDecision } = await import('./pr-decision-control.js')
      const racedReject = await resolveManagedPrDecision({
        taskId: task.id,
        decision: 'reject',
        headSha: gateway.headSha,
        expectedRequestId: wrongReqId,
        reason: 'raced reject must abort atomically',
        mergeGateway: gateway,
        now: NOW,
      })
      expect(racedReject.ok).toBe(false)
      expect(gateway.closeCalls).toHaveLength(0)
      const untouchedTask = await getManagedTicket(task.id)
      expect(untouchedTask.ok && untouchedTask.value.status).toBe('WAITING_HUMAN')

      // 5. 合法 approve + 正确 head_sha 放行 merge_pr；再撤销令牌确认后续 401。
      const approveResp = await fetch(
        `${baseUrl}/api/v1/automation/repos/${repoId}/decisions/${task.pending_decision_id}/resolve`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${created.value.rawToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            decision: 'approve',
            head_sha: gateway.headSha,
            reason: 'security gate passed',
          }),
        },
      )
      expect(approveResp.status).toBe(200)

      await runActionGatewayOnce(actionDeps)
      expect(gateway.mergeCalls).toHaveLength(1)
      const mergedTask = await getManagedTicket(task.id)
      expect(mergedTask.ok && mergedTask.value.status).toBe('MERGED')

      const revoked = await revokeAutomationToken(created.value.token.id, 'rotation', NOW)
      expect(revoked.ok).toBe(true)

      const afterRevoke = await fetch(
        `${baseUrl}/api/v1/automation/repos/${repoId}/pending-decisions`,
        { headers: { Authorization: `Bearer ${created.value.rawToken}` } },
      )
      expect(afterRevoke.status).toBe(401)
    })

    // 审计表记录了所有 accepted & rejected 且不能被 keel_control 篡改或删除。
    const audits = await asOwner((c) =>
      c.query<{ outcome: string; status_code: number }>(
        `SELECT outcome, status_code FROM managed_automation_audit WHERE repo_id=$1 ORDER BY id ASC`,
        [repoId],
      ),
    )
    expect(audits.rows.some((r) => r.outcome === 'accepted' && r.status_code === 200)).toBe(true)
    expect(audits.rows.some((r) => r.outcome === 'rejected' && r.status_code === 403)).toBe(true)
    expect(audits.rows.some((r) => r.outcome === 'rejected' && r.status_code === 409)).toBe(true)
    await expect(
      asRole('keel_control', (c) => c.query(`DELETE FROM managed_automation_audit`)),
    ).rejects.toThrow()
  })

  it('submit_evidence 可解除加审降级并触发 merge_pr，但绝不能解除红线降级；verdict=changes 触发返工', async () => {
    const elevatedSetup = await setupWaitingHumanPr({
      files: { 'src/auth/token.ts': 'export const verify = () => true\n' },
      elevatedReview: 'on',
      elevatedPaths: ['src/auth/**'],
      failElevatedReview: true,
    })
    expect(elevatedSetup.task.status).toBe('WAITING_HUMAN')

    const tokenRes = await createAutomationToken({
      repoId: elevatedSetup.repoId,
      name: 'external-reviewer',
      scopes: ['submit_evidence', 'read_pending'],
      createdBy: 'owner',
      now: NOW,
    })
    if (!tokenRes.ok) throw new Error(tokenRes.error.detail)

    // 直接使用本地真实 HTTP handler 验证 pass 解除加审阻塞并入队 merge_pr，经 gateway 实际合入。
    await withConsoleServer(async (baseUrl) => {
      const resp = await fetch(
        `${baseUrl}/api/v1/automation/repos/${elevatedSetup.repoId}/tickets/${elevatedSetup.task.id}/review-evidence`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenRes.value.rawToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            head_sha: elevatedSetup.gateway.headSha,
            pr_number: 77,
            reviewer_id: 'codex-auditor',
            profile: 'strict-security',
            verdict: 'pass',
            findings: [],
            summary: 'independent elevated review passed',
          }),
        },
      )
      expect(resp.status).toBe(200)
      const json = (await resp.json()) as { gate_unblocked: boolean; merge_outcome: string | null }
      expect(json.gate_unblocked).toBe(true)
      expect(json.merge_outcome).toBe('MERGING')
    })

    await runActionGatewayOnce(elevatedSetup.actionDeps)
    expect(elevatedSetup.gateway.mergeCalls).toHaveLength(1)
    const elevatedMerged = await getManagedTicket(elevatedSetup.task.id)
    expect(elevatedMerged.ok && elevatedMerged.value.status).toBe('MERGED')

    // 红线任务即使外部评审 submit_evidence pass 也绝不解除 WAITING_HUMAN，只能触发 changes 返工。
    await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
    const redlineSetup = await setupWaitingHumanPr({
      files: { '.github/workflows/deploy.yml': 'name: deploy\n' },
    })
    expect(redlineSetup.task.status).toBe('WAITING_HUMAN')

    const redToken = await createAutomationToken({
      repoId: redlineSetup.repoId,
      name: 'redline-reviewer',
      scopes: ['submit_evidence'],
      createdBy: 'owner',
      now: NOW,
    })
    if (!redToken.ok) throw new Error(redToken.error.detail)

    await withConsoleServer(async (baseUrl) => {
      const passResp = await fetch(
        `${baseUrl}/api/v1/automation/repos/${redlineSetup.repoId}/tickets/${redlineSetup.task.id}/review-evidence`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${redToken.value.rawToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            head_sha: redlineSetup.gateway.headSha,
            pr_number: 77,
            reviewer_id: 'codex-auditor',
            profile: 'strict-security',
            verdict: 'pass',
            findings: [],
            summary: 'looks safe',
          }),
        },
      )
      expect(passResp.status).toBe(200)
      const passJson = (await passResp.json()) as { gate_unblocked: boolean }
      expect(passJson.gate_unblocked).toBe(false)
      const stillBlocked = await getManagedTicket(redlineSetup.task.id)
      expect(stillBlocked.ok && stillBlocked.value.status).toBe('WAITING_HUMAN')

      const changesResp = await fetch(
        `${baseUrl}/api/v1/automation/repos/${redlineSetup.repoId}/tickets/${redlineSetup.task.id}/review-evidence`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${redToken.value.rawToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            head_sha: redlineSetup.gateway.headSha,
            pr_number: 77,
            reviewer_id: 'codex-auditor',
            profile: 'strict-security',
            verdict: 'changes',
            findings: [{ severity: 'high', message: 'missing permission boundary' }],
            summary: 'add permissions: contents: read',
          }),
        },
      )
      expect(changesResp.status).toBe(200)
      const changesJson = (await changesResp.json()) as { action: string }
      expect(changesJson.action).toBe('REWORK_READY')
      const reworked = await getManagedTicket(redlineSetup.task.id)
      expect(reworked.ok && reworked.value.status).toBe('READY')
      const prReworkCountRow = await asOwner((c) =>
        c.query<{ pr_rework_count: number }>(
          `SELECT pr_rework_count FROM managed_ticket_task WHERE id=$1`,
          [redlineSetup.task.id],
        ),
      )
      expect(prReworkCountRow.rows[0]?.pr_rework_count).toBe(1)
    })
  })
})
