import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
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
import { runCheckGatewayOnce } from './check-gateway.js'
import { recordDelegationPolicy } from './decision-store.js'
import { resolveManagedPrDecision } from './pr-decision-control.js'
import { getManagedTicket, type ManagedTicketWorker } from './ticket-runtime.js'
import { diffDigest } from './ticket-workspace.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 30_000 })

const run = promisify(execFile)
const NOW = '2026-12-03T00:00:00.000Z'
const MERGE_SHA = '7'.repeat(40)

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
  headSha = ''
  headBranch = ''
  prNumber = 77
  prUrl = 'https://github.com/acme/widget/pull/77'
  merged = false

  async createPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo>> {
    this.createCalls.push(input)
    this.headBranch = input.headBranch
    return ok({ number: this.prNumber, url: this.prUrl, created: true })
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
      state: this.merged ? 'closed' : 'open',
      merged: this.merged,
      mergedAt: this.merged ? NOW : null,
      mergeSha: this.merged ? MERGE_SHA : null,
      closedAt: this.merged ? NOW : null,
      headSha: this.headSha,
      headBranch: this.headBranch,
      baseBranch: 'main',
      mergeableState: 'clean',
    })
  }

  async mergePullRequest(input: PullRequestMergeInput): Promise<Result<PullRequestMergeResult>> {
    this.mergeCalls.push(input)
    this.merged = true
    return ok({ merged: true, sha: MERGE_SHA, message: 'Merged' })
  }

  async closePullRequest(_input: PullRequestCloseInput): Promise<Result<boolean>> {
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

describe('managed 分支提交规范闭环与合并提交模板校验 (#247)', () => {
  it('execute 注入 commit_author 并拦截违规提交触发 COMMIT_POLICY_VIOLATION 返工；合入时按模板渲染 commitTitle 与 commitMessage', async () => {
    const base = await mkdtemp(join(tmpdir(), 'keel-t4-commit-'))
    const remote = join(base, 'remote.git')
    const root = join(base, 'repo')
    const worktreeRoot = join(base, 'worktrees')
    await mkdir(worktreeRoot, { recursive: true })
    await run('git', ['init', '--bare', remote])
    await run('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
    await run('git', ['init', '-b', 'main', root])
    await git(root, 'config', 'user.name', 'Keel Test')
    await git(root, 'config', 'user.email', 'keel@example.test')
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src', 'index.ts'), 'export const base = true\n')
    await git(root, 'add', '-A')
    await git(root, 'commit', '-m', 'initial')
    await git(root, 'remote', 'add', 'origin', remote)
    await git(root, 'push', '-u', 'origin', 'main')

    const repoId = randomUUID()
    const remoteUrl = `file://${remote}`
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(
           id,provider,remote_url,default_branch,local_path,issue_writeback,
           merge_method,delete_branch_on_merge,protected_paths,max_auto_merge_files,
           commit_author,commit_message_template,commit_message_check,commit_types,commit_scopes,
           merge_commit_title_template,merge_commit_body_template
         ) VALUES($1,'github',$2,'main',$3,'comment_and_close','squash',true,NULL,30,
                  'Keel Release Bot <release@keel.test>',
                  '{type}({scope}): {summary}',
                  '^(feat|fix)\\(control\\): ',
                  $4,$5,
                  '{type}({scope}): {summary} (#{issue_number})',
                  'Closes #{issue_number} · PR #{pr_number}')`,
        [repoId, remoteUrl, root, ['feat', 'fix'], ['control', 'fact']],
      ),
    )
    const recorded = await recordDelegationPolicy(zeroTouchPolicy(repoId, remoteUrl))
    if (!recorded.ok) throw new Error(recorded.error.detail)

    const routePkg = fixtureRoutePackage({
      completionTarget: 'merged',
      capabilityMode: 'needs-only',
    }) as unknown as JstackRoutePackage
    const packagePath = join(base, 'route-package.json')
    await writeFile(packagePath, JSON.stringify(routePkg))

    const created = await createManagedWorkflow(repoId, packagePath, '完成提交模板闭环', {
      scopePaths: ['src'],
      worktreeRoot,
      externalIssue: 'acme/widget#247',
    })
    if (!created.ok) throw new Error(created.error.detail)

    let executeRound = 0
    let observedCommitAuthor: { readonly name: string; readonly email: string } | undefined
    let sawPolicyReworkSection = false
    const stageWorker = {
      harness: 'pi',
      toolInventory: ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash'],
      run: async (input: Parameters<ManagedTicketWorker['run']>[0]) => {
        if (input.stage === 'execute') {
          executeRound += 1
          observedCommitAuthor = input.commit_author
          if (input.context.sections.some((s) => s.id === 'commit_policy_rework')) {
            sawPolicyReworkSection = true
          }
          if (executeRound === 1) {
            const full = join(input.workspace_path, 'src', 'feature.ts')
            await mkdir(dirname(full), { recursive: true })
            await writeFile(full, 'export const feature = 1\n')
            await git(input.workspace_path, 'add', '-A')
            await git(input.workspace_path, 'commit', '-m', 'wip bad commit message')
          } else {
            await git(input.workspace_path, 'reset', '--soft', input.input_commit)
            const full = join(input.workspace_path, 'src', 'feature.ts')
            await writeFile(full, 'export const feature = 2\n')
            await git(input.workspace_path, 'add', '-A')
            await git(input.workspace_path, 'commit', '-m', 'feat(control): add template support')
          }
          const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
          return {
            ok: true as const,
            value: {
              usage: {
                tokens_in: 50,
                tokens_out: 25,
                cost_usd: 0.01,
                cost_basis: 'billed' as const,
              },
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
              usage: {
                tokens_in: 40,
                tokens_out: 20,
                cost_usd: 0.01,
                cost_basis: 'billed' as const,
              },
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
          const digest = await diffDigest(
            input.workspace_path,
            input.baseline_commit,
            input.input_commit,
          )
          if (!digest.ok) throw new Error(digest.error.detail)
          return {
            ok: true as const,
            value: {
              usage: {
                tokens_in: 40,
                tokens_out: 20,
                cost_usd: 0.01,
                cost_basis: 'billed' as const,
              },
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
                  pr_title: 'feat(control): add template support',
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
                ticket_id: 'JT-T4-1',
                title: '完成提交模板闭环',
                size: 'XS',
                depends_on: [],
                scope_paths: ['src'],
                acceptance: ['commit policy passed'],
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
    const checkDeps = { checks: gateway, pullRequestStates: gateway, now: nextIso }

    for (let i = 0; i < 10; i++) {
      const t = await tickManagedWorkflow(worker, workflowId)
      if (!t.ok) throw new Error(t.error.detail)
      if (t.value?.status === 'PAUSED' || t.value?.status === 'FAILED') {
        throw new Error(`unexpected halt: ${t.value.status} ${t.value.error ?? ''}`)
      }
      if (t.value?.status === 'WAITING_GATEWAY') break
    }
    expect(executeRound).toBe(2)
    expect(sawPolicyReworkSection).toBe(true)
    expect(observedCommitAuthor).toEqual({ name: 'Keel Release Bot', email: 'release@keel.test' })

    await runActionGatewayOnce(actionDeps)
    await runCheckGatewayOnce(checkDeps)

    const taskRow = await asRole('keel_control', (c) =>
      c.query<{ id: string }>(
        `SELECT ticket_task_id AS id FROM managed_workflow_node WHERE workflow_id=$1 LIMIT 1`,
        [workflowId],
      ),
    )
    const taskId = taskRow.rows[0]?.id ?? ''
    const readyTask = await getManagedTicket(taskId)
    expect(readyTask.ok && readyTask.value.status).toBe('MERGING')
    const headRow = await asRole('keel_control', (c) =>
      c.query<{ head_sha: string }>(
        `SELECT head_sha FROM managed_check_target WHERE task_id=$1 AND status='READY' LIMIT 1`,
        [taskId],
      ),
    )
    gateway.headSha = headRow.rows[0]?.head_sha ?? ''

    // 验证实际 branch commit author 为仓库配置身份。
    const ticketAfterPush = await getManagedTicket(taskId)
    if (!ticketAfterPush.ok) throw new Error('missing ticket')
    const gitAuthor = await git(
      ticketAfterPush.value.worktree_path,
      'log',
      '-1',
      '--format=%an <%ae>',
      gateway.headSha,
    )
    expect(gitAuthor).toBe('Keel Release Bot <release@keel.test>')

    // 运行 merge_pr 并确认 commit_title / commit_message 按模板渲染传入 GitHub。
    await runActionGatewayOnce(actionDeps)
    expect(gateway.mergeCalls).toHaveLength(1)
    expect(gateway.mergeCalls[0]?.commitTitle).toBe('feat(control): add template support (#247)')
    expect(gateway.mergeCalls[0]?.commitMessage).toBe('Closes #247 · PR #77')
    const mergedTask = await getManagedTicket(taskId)
    expect(mergedTask.ok && mergedTask.value.status).toBe('MERGED')
  })

  it('merge_pr 合前模板或 commit_message_check 校验失败时禁止合并、阻塞 outbox 并降级 WAITING_HUMAN 回写原因', async () => {
    const base = await mkdtemp(join(tmpdir(), 'keel-t4-fail-'))
    const remote = join(base, 'remote.git')
    const root = join(base, 'repo')
    const worktreeRoot = join(base, 'worktrees')
    await mkdir(worktreeRoot, { recursive: true })
    await run('git', ['init', '--bare', remote])
    await run('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
    await run('git', ['init', '-b', 'main', root])
    await git(root, 'config', 'user.name', 'Keel Test')
    await git(root, 'config', 'user.email', 'keel@example.test')
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src', 'index.ts'), 'export const base = true\n')
    await git(root, 'add', '-A')
    await git(root, 'commit', '-m', 'initial')
    await git(root, 'remote', 'add', 'origin', remote)
    await git(root, 'push', '-u', 'origin', 'main')

    const repoId = randomUUID()
    const remoteUrl = `file://${remote}`
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(
           id,provider,remote_url,default_branch,local_path,issue_writeback,
           merge_method,delete_branch_on_merge,protected_paths,max_auto_merge_files,
           commit_types,commit_scopes,merge_commit_title_template
         ) VALUES($1,'github',$2,'main',$3,'comment_and_close','squash',true,NULL,30,$4,$5,$6)`,
        [repoId, remoteUrl, root, ['feat'], ['control'], '{type}({scope}): {summary}'],
      ),
    )
    await recordDelegationPolicy(zeroTouchPolicy(repoId, remoteUrl))
    const routePkg = fixtureRoutePackage({
      completionTarget: 'merged',
      capabilityMode: 'needs-only',
    }) as unknown as JstackRoutePackage
    const packagePath = join(base, 'route-package.json')
    await writeFile(packagePath, JSON.stringify(routePkg))

    // 无 externalIssue 的任务，稍后管理员把 merge_commit_title_template 改成需要 {issue_number}。
    const created = await createManagedWorkflow(
      repoId,
      packagePath,
      '缺少 issue_number 的模板失败测试',
      {
        scopePaths: ['src'],
        worktreeRoot,
        externalIssue: 'acme/widget#247',
      },
    )
    if (!created.ok) throw new Error(created.error.detail)

    const gateway = new FakePrGateway()
    const stageWorker = {
      harness: 'pi',
      toolInventory: ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash'],
      run: async (input: Parameters<ManagedTicketWorker['run']>[0]) => {
        if (input.stage === 'execute') {
          await writeFile(join(input.workspace_path, 'src', 'file.ts'), 'export const x = 1\n')
          await git(input.workspace_path, 'add', '-A')
          await git(input.workspace_path, 'commit', '-m', 'feat(control): change')
          const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
          return {
            ok: true as const,
            value: {
              usage: {
                tokens_in: 10,
                tokens_out: 10,
                cost_usd: 0.01,
                cost_basis: 'billed' as const,
              },
              output: {
                schema_version: '1.0' as const,
                stage: 'execute' as const,
                status: 'completed' as const,
                summary: 'ok',
                commit: sha,
              },
            },
          }
        }
        if (input.stage === 'verify') {
          return {
            ok: true as const,
            value: {
              usage: {
                tokens_in: 10,
                tokens_out: 10,
                cost_usd: 0.01,
                cost_basis: 'billed' as const,
              },
              output: {
                schema_version: '1.0' as const,
                stage: 'verify' as const,
                status: 'completed' as const,
                summary: 'ok',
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
          const digest = await diffDigest(
            input.workspace_path,
            input.baseline_commit,
            input.input_commit,
          )
          if (!digest.ok) throw new Error(digest.error.detail)
          return {
            ok: true as const,
            value: {
              usage: {
                tokens_in: 10,
                tokens_out: 10,
                cost_usd: 0.01,
                cost_basis: 'billed' as const,
              },
              output: {
                schema_version: '1.0' as const,
                stage: 'review' as const,
                status: 'completed' as const,
                summary: 'ok',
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
            usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.01, cost_basis: 'billed' as const },
            output: {
              schema_version: '1.0' as const,
              stage: 'land' as const,
              status: 'completed' as const,
              summary: 'ok',
              land: {
                commit: input.input_commit,
                branch,
                action_intent: {
                  kind: 'push_and_pr' as const,
                  remote: 'origin',
                  pr_title: 'feat(control): change',
                  pr_body: 'body',
                },
              },
            },
          },
        }
      },
    }
    const worker: ManagedWorkflowWorker = {
      ...stageWorker,
      selectStage: (s) =>
        s === 'review'
          ? {
              ...stageWorker,
              harness: 'claude-code',
              toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
            }
          : stageWorker,
      pullRequests: gateway,
      plan: async () => ({
        ok: true as const,
        value: {
          usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.01, cost_basis: 'billed' as const },
          output: {
            ...fixtureRoutePlan('XS', 1),
            tickets: [
              {
                key: 'ticket-1',
                ticket_id: 'JT-T4-2',
                title: '模板失败降级测试',
                size: 'XS',
                depends_on: [],
                scope_paths: ['src'],
                acceptance: ['ok'],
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
    const checkDeps = { checks: gateway, pullRequestStates: gateway, now: nextIso }

    for (let i = 0; i < 6; i++) {
      const t = await tickManagedWorkflow(worker, created.value)
      if (!t.ok) throw new Error(t.error.detail)
      if (t.value?.status === 'WAITING_GATEWAY') break
    }
    await runActionGatewayOnce(actionDeps)
    await runCheckGatewayOnce(checkDeps)

    const taskId =
      (
        await asRole('keel_control', (c) =>
          c.query<{ id: string }>(
            `SELECT ticket_task_id AS id FROM managed_workflow_node WHERE workflow_id=$1`,
            [created.value],
          ),
        )
      ).rows[0]?.id ?? ''
    gateway.headSha =
      (
        await asRole('keel_control', (c) =>
          c.query<{ head_sha: string }>(
            `SELECT head_sha FROM managed_check_target WHERE task_id=$1`,
            [taskId],
          ),
        )
      ).rows[0]?.head_sha ?? ''

    // 合并前管理员将 commit_message_check 设为严格不匹配的前缀，强制合前模板校验失败。
    await asOwner((c) =>
      c.query(`UPDATE repo SET commit_message_check=$2 WHERE id=$1`, [
        repoId,
        '^\\[REQUIRED-PREFIX\\] ',
      ]),
    )

    const mergeAttempt = await runActionGatewayOnce(actionDeps)
    expect(mergeAttempt.ok).toBe(true)
    expect(mergeAttempt.ok && mergeAttempt.value?.status).toBe('BLOCKED')
    expect(gateway.mergeCalls).toHaveLength(0)

    const downgraded = await getManagedTicket(taskId)
    expect(downgraded.ok && downgraded.value.status).toBe('WAITING_HUMAN')
    const writeback = await asOwner((c) =>
      c.query<{ body: string }>(
        `SELECT body FROM issue_delivery WHERE repo_id=$1 AND event_name='waiting_human' ORDER BY id DESC LIMIT 1`,
        [repoId],
      ),
    )
    expect(writeback.rows[0]?.body).toContain('commit_policy')
    expect(writeback.rows[0]?.body).toContain('commit_message_check')

    // 若人工显式 approve 覆写，可以放行完成合并。
    const approved = await resolveManagedPrDecision({
      taskId,
      decision: 'approve',
      headSha: gateway.headSha,
      reason: '人工确认放行模板例外',
      now: nextIso(),
    })
    expect(approved.ok).toBe(true)
    const afterApprove = await runActionGatewayOnce(actionDeps)
    expect(afterApprove.ok && afterApprove.value?.status).toBe('SUCCEEDED')
    expect(gateway.mergeCalls).toHaveLength(1)
  })

  it('merge_pr 按 merge_commit_title_max_length 收缩描述保留 (#issue)，无法收缩时阻断合并', async () => {
    const base = await mkdtemp(join(tmpdir(), 'keel-t4-maxlen-'))
    const remote = join(base, 'remote.git')
    const root = join(base, 'repo')
    const worktreeRoot = join(base, 'worktrees')
    await mkdir(worktreeRoot, { recursive: true })
    await run('git', ['init', '--bare', remote])
    await run('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
    await run('git', ['init', '-b', 'main', root])
    await git(root, 'config', 'user.name', 'Keel Test')
    await git(root, 'config', 'user.email', 'keel@example.test')
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src', 'index.ts'), 'export const base = true\n')
    await git(root, 'add', '-A')
    await git(root, 'commit', '-m', 'initial')
    await git(root, 'remote', 'add', 'origin', remote)
    await git(root, 'push', '-u', 'origin', 'main')

    const repoId = randomUUID()
    const remoteUrl = `file://${remote}`
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(
           id,provider,remote_url,default_branch,local_path,issue_writeback,
           merge_method,delete_branch_on_merge,protected_paths,max_auto_merge_files,
           commit_types,commit_scopes,merge_commit_title_template,merge_commit_title_max_length
         ) VALUES($1,'github',$2,'main',$3,'comment_and_close','squash',true,NULL,30,$4,$5,$6,$7)`,
        [
          repoId,
          remoteUrl,
          root,
          ['feat'],
          ['control'],
          '{type}({scope}): {summary} (#{issue_number})',
          50,
        ],
      ),
    )
    await recordDelegationPolicy(zeroTouchPolicy(repoId, remoteUrl))
    const routePkg = fixtureRoutePackage({
      completionTarget: 'merged',
      capabilityMode: 'needs-only',
    }) as unknown as JstackRoutePackage
    const packagePath = join(base, 'route-package.json')
    await writeFile(packagePath, JSON.stringify(routePkg))

    const created = await createManagedWorkflow(repoId, packagePath, '限长收缩测试', {
      scopePaths: ['src'],
      worktreeRoot,
      externalIssue: 'acme/widget#247',
    })
    if (!created.ok) throw new Error(created.error.detail)

    const gateway = new FakePrGateway()
    const stageWorker = {
      harness: 'pi',
      toolInventory: ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash'],
      run: async (input: Parameters<ManagedTicketWorker['run']>[0]) => {
        if (input.stage === 'execute') {
          await writeFile(join(input.workspace_path, 'src', 'file.ts'), 'export const x = 1\n')
          await git(input.workspace_path, 'add', '-A')
          await git(
            input.workspace_path,
            'commit',
            '-m',
            `feat(control): ${'very-long-summary-segment-'.repeat(3)}end`,
          )
          const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
          return {
            ok: true as const,
            value: {
              usage: {
                tokens_in: 10,
                tokens_out: 10,
                cost_usd: 0.01,
                cost_basis: 'billed' as const,
              },
              output: {
                schema_version: '1.0' as const,
                stage: 'execute' as const,
                status: 'completed' as const,
                summary: 'ok',
                commit: sha,
              },
            },
          }
        }
        if (input.stage === 'verify') {
          return {
            ok: true as const,
            value: {
              usage: {
                tokens_in: 10,
                tokens_out: 10,
                cost_usd: 0.01,
                cost_basis: 'billed' as const,
              },
              output: {
                schema_version: '1.0' as const,
                stage: 'verify' as const,
                status: 'completed' as const,
                summary: 'ok',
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
          const digest = await diffDigest(
            input.workspace_path,
            input.baseline_commit,
            input.input_commit,
          )
          if (!digest.ok) throw new Error(digest.error.detail)
          return {
            ok: true as const,
            value: {
              usage: {
                tokens_in: 10,
                tokens_out: 10,
                cost_usd: 0.01,
                cost_basis: 'billed' as const,
              },
              output: {
                schema_version: '1.0' as const,
                stage: 'review' as const,
                status: 'completed' as const,
                summary: 'clean',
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
            usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.01, cost_basis: 'billed' as const },
            output: {
              schema_version: '1.0' as const,
              stage: 'land' as const,
              status: 'completed' as const,
              summary: 'pr',
              land: {
                branch,
                commit: input.input_commit,
                action_intent: {
                  kind: 'push_and_pr' as const,
                  remote: 'origin',
                  pr_title: 'feat(control): concise pr title',
                  pr_body: 'body',
                },
              },
            },
          },
        }
      },
    }
    const worker: ManagedWorkflowWorker = {
      ...stageWorker,
      selectStage: (s) =>
        s === 'review'
          ? {
              ...stageWorker,
              harness: 'claude-code',
              toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
            }
          : stageWorker,
      pullRequests: gateway,
      plan: async () => ({
        ok: true as const,
        value: {
          usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.01, cost_basis: 'billed' as const },
          output: {
            ...fixtureRoutePlan('XS', 1),
            tickets: [
              {
                key: 'ticket-1',
                ticket_id: 'JT-T4-3',
                title: '限长收缩测试',
                size: 'XS',
                depends_on: [],
                scope_paths: ['src'],
                acceptance: ['ok'],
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
    const checkDeps = { checks: gateway, pullRequestStates: gateway, now: nextIso }

    for (let i = 0; i < 6; i++) {
      const t = await tickManagedWorkflow(worker, created.value)
      if (!t.ok) throw new Error(t.error.detail)
      if (t.value?.status === 'WAITING_GATEWAY') break
    }
    await runActionGatewayOnce(actionDeps)
    await runCheckGatewayOnce(checkDeps)

    const taskId =
      (
        await asRole('keel_control', (c) =>
          c.query<{ id: string }>(
            `SELECT ticket_task_id AS id FROM managed_workflow_node WHERE workflow_id=$1`,
            [created.value],
          ),
        )
      ).rows[0]?.id ?? ''
    gateway.headSha =
      (
        await asRole('keel_control', (c) =>
          c.query<{ head_sha: string }>(
            `SELECT head_sha FROM managed_check_target WHERE task_id=$1`,
            [taskId],
          ),
        )
      ).rows[0]?.head_sha ?? ''

    // 先把模板改为不可收缩骨架（固定长度 > 20）确认阻断合并，再改回可收缩模板确认合并保留 (#247)。
    await asOwner((c) =>
      c.query(
        `UPDATE repo SET merge_commit_title_template=$2, merge_commit_title_max_length=20 WHERE id=$1`,
        [repoId, 'release/{type}({scope}): #{issue_number}'],
      ),
    )
    const blocked = await runActionGatewayOnce(actionDeps)
    expect(blocked.ok && blocked.value?.status).toBe('BLOCKED')
    expect(gateway.mergeCalls).toHaveLength(0)

    await asOwner((c) =>
      c.query(
        `UPDATE repo SET merge_commit_title_template=$2, merge_commit_title_max_length=50 WHERE id=$1`,
        [repoId, '{type}({scope}): {summary} (#{issue_number})'],
      ),
    )
    const approved = await resolveManagedPrDecision({
      taskId,
      decision: 'approve',
      headSha: gateway.headSha,
      reason: '恢复可收缩模板并放行合并',
      now: nextIso(),
    })
    expect(approved.ok).toBe(true)
    const merged = await runActionGatewayOnce(actionDeps)
    expect(merged.ok && merged.value?.status).toBe('SUCCEEDED')
    expect(gateway.mergeCalls).toHaveLength(1)
    const mergedTitle = gateway.mergeCalls[0]?.commitTitle ?? ''
    expect([...mergedTitle].length).toBeLessThanOrEqual(50)
    expect(mergedTitle.endsWith(' (#247)')).toBe(true)
  })
})
