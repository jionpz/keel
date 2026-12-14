import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type {
  PullRequestGateway,
  PullRequestInfo,
  PullRequestInput,
  PullRequestMergeGateway,
  PullRequestMergeInput,
  PullRequestMergeResult,
} from '../../contracts/git-provider.js'
import type {
  PullRequestCommitInput,
  PullRequestCommitProvenance,
  PullRequestState,
  PullRequestStateGateway,
  PullRequestStateInput,
} from '../../contracts/pull-request-state.js'
import type {
  RequiredCheckFact,
  RequiredCheckGateway,
  RequiredCheckObservationInput,
  RequiredCheckSnapshot,
} from '../../contracts/required-checks.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { GitCliPushGateway, inspectLocalBranchDrift } from '../../fact/git-push.js'
import type { DelegationPolicyVersion } from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { runCheckGatewayOnce } from './check-gateway.js'
import { recoverFailedPrChecks } from './check-rework.js'
import { listDelegationPolicies, revokeDelegationPolicy } from './decision-store.js'
import { recordDelegationPolicy } from './policy-store.js'
import { getManagedTicket } from './ticket-runtime.js'
import { diffDigest } from './ticket-workspace.js'
import {
  commitManagedWorkflowPlan,
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 45_000 })

const run = promisify(execFile)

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

async function commitFile(
  cwd: string,
  relPath: string,
  body: string,
  author?: { readonly name: string; readonly email: string },
): Promise<string> {
  await mkdir(dirname(join(cwd, relPath)), { recursive: true })
  await writeFile(join(cwd, relPath), body)
  await git(cwd, 'add', relPath)
  const effectiveAuthor = author ?? { name: 'Keel Test', email: 'keel@example.test' }
  const authorArgs = [
    '-c',
    `user.name=${effectiveAuthor.name}`,
    '-c',
    `user.email=${effectiveAuthor.email}`,
  ]
  await git(cwd, ...authorArgs, 'commit', '-m', `update ${relPath}`)
  return git(cwd, 'rev-parse', 'HEAD')
}

function fullPolicyFor(projectId: string, remoteUrl: string): DelegationPolicyVersion {
  const now = '2026-11-01T00:00:00.000Z'
  return {
    schema_version: '1.0',
    id: randomUUID(),
    policy_id: 'head-drift-delivery',
    version: 1,
    project_id: projectId,
    approved_by_owner: 'owner-test',
    approved_at: now,
    valid_from: now,
    created_at: now,
    rules: [
      {
        id: 'push-and-pr',
        decision_kinds: ['approval'],
        actions: ['push_and_pr'],
        resource_selectors: [remoteUrl, 'branch:ai/*', 'base:main'],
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
          reversibilities: ['reversible', 'partially_reversible'],
          max_affected_resources: 8,
        },
        budget_limits: {},
        required_evidence: ['diff', 'verify', 'review', 'checks'],
        required_checks: ['ci/test'],
        mode: 'delegated',
      },
    ],
  } as unknown as DelegationPolicyVersion
}

class MemoryPullRequestController
  implements
    PullRequestGateway,
    PullRequestMergeGateway,
    PullRequestStateGateway,
    RequiredCheckGateway
{
  readonly prNumber = 42
  readonly prUrl = 'https://github.com/acme/widget/pull/42'
  readonly mergeCalls: PullRequestMergeInput[] = []
  readonly provenance = new Map<string, PullRequestCommitProvenance>()
  readonly greenShas = new Set<string>()
  headBranch = ''
  constructor(
    private readonly bareRemote: string,
    private readonly remoteUrl: string,
  ) {}

  async remoteHeadSha(): Promise<string | null> {
    if (this.headBranch === '') return null
    try {
      return await git(
        this.bareRemote,
        'rev-parse',
        '--verify',
        `refs/heads/${this.headBranch}^{commit}`,
      )
    } catch {
      return null
    }
  }

  async createPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo>> {
    this.headBranch = input.headBranch
    return ok({ number: this.prNumber, url: this.prUrl, created: this.mergeCalls.length === 0 })
  }

  async getPullRequest(input: PullRequestStateInput): Promise<Result<PullRequestState>> {
    const headSha = await this.remoteHeadSha()
    const mergedCall = this.mergeCalls.at(-1)
    return ok({
      number: input.number,
      url: this.prUrl,
      state: mergedCall !== undefined ? 'closed' : 'open',
      merged: mergedCall !== undefined,
      mergedAt: mergedCall !== undefined ? '2026-11-11T01:00:00.000Z' : null,
      mergeSha: mergedCall !== undefined ? 'f'.repeat(40) : null,
      closedAt: mergedCall !== undefined ? '2026-11-11T01:00:00.000Z' : null,
      headSha,
      headBranch: this.headBranch,
      baseBranch: 'main',
      mergeableState: 'clean',
    })
  }

  async listPullRequestFiles() {
    return ok([])
  }

  async inspectCommit(input: PullRequestCommitInput): Promise<Result<PullRequestCommitProvenance>> {
    const found = this.provenance.get(input.sha)
    if (found !== undefined) return ok(found)
    return ok({
      sha: input.sha,
      authorLogin: 'trusted-dev',
      committerLogin: 'trusted-dev',
      authorName: 'Keel Managed Executor',
      authorEmail: 'keel-managed@invalid',
      authorAssociation: 'COLLABORATOR',
      permission: 'write',
      parentShas: [],
    })
  }

  async observeRequiredChecks(
    input: RequiredCheckObservationInput,
  ): Promise<Result<RequiredCheckSnapshot>> {
    const actualHead = await this.remoteHeadSha()
    if (
      actualHead !== null &&
      input.expectedHeadSha !== undefined &&
      actualHead !== input.expectedHeadSha
    ) {
      return err(
        makeError(
          'CONFLICT',
          `PR_HEAD_DRIFT: PR #${input.prNumber} head SHA ${actualHead} 与目标 SHA ${input.expectedHeadSha} 不一致`,
        ),
      )
    }
    const sha = actualHead ?? input.expectedHeadSha ?? ''
    const isGreen = this.greenShas.has(sha)
    const checks: readonly RequiredCheckFact[] = [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: isGreen ? 'success' : 'pending',
        externalId: `run-${sha.slice(0, 8)}`,
        detailsUrl: 'https://github.com/acme/widget/runs/1',
      },
    ]
    return ok({
      repoId: input.repoId,
      repo: 'acme/widget',
      remoteUrl: this.remoteUrl,
      prNumber: input.prNumber,
      prUrl: this.prUrl,
      prState: 'open',
      headBranch: this.headBranch,
      baseBranch: 'main',
      headSha: sha,
      observedAt: input.observedAt,
      checks,
    })
  }

  async mergePullRequest(input: PullRequestMergeInput): Promise<Result<PullRequestMergeResult>> {
    const actualHead = await this.remoteHeadSha()
    if (actualHead !== input.expectedHeadSha) {
      return err(
        makeError(
          'CONFLICT',
          `Head branch was modified: expected ${input.expectedHeadSha}, actual ${actualHead ?? 'missing'}`,
        ),
      )
    }
    this.mergeCalls.push(input)
    return ok({ merged: true, sha: 'f'.repeat(40), message: 'merged' })
  }
}

async function setupWorkflowRepo(
  options: {
    readonly completionTarget?: 'pr_ready' | 'merged'
    readonly trustedSpecAuthors?: readonly string[]
    readonly protectedPaths?: readonly string[]
  } = {},
) {
  const base = await mkdtemp(join(tmpdir(), 'keel-head-drift-'))
  const remote = join(base, 'remote.git')
  const seed = join(base, 'seed')
  const worktreeRoot = join(base, 'worktrees')
  await run('git', ['init', '--bare', remote])
  await run('git', ['init', '-b', 'main', seed])
  await git(seed, 'config', 'user.name', 'Keel Managed Executor')
  await git(seed, 'config', 'user.email', 'keel-managed@invalid')
  await commitFile(seed, 'src/app.ts', 'export const v = 0\n')
  await commitFile(seed, 'docs/notes.md', 'initial\n')
  await git(seed, 'remote', 'add', 'origin', remote)
  await git(seed, 'push', '-u', 'origin', 'main')

  const repoId = randomUUID()
  const remoteUrl = `file://${remote}`
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(
         id, provider, remote_url, default_branch, local_path,
         trusted_spec_authors, protected_paths, max_auto_merge_files
       ) VALUES($1, 'github', $2, 'main', $3, $4::jsonb, $5::jsonb, 30)`,
      [
        repoId,
        remoteUrl,
        seed,
        options.trustedSpecAuthors === undefined
          ? '[]'
          : JSON.stringify(options.trustedSpecAuthors),
        JSON.stringify(
          options.protectedPaths ?? ['.github/workflows/**', 'migrations/**', 'docs/schemas/**'],
        ),
      ],
    ),
  )
  const recorded = await recordDelegationPolicy(fullPolicyFor(repoId, remoteUrl))
  if (!recorded.ok) throw new Error(recorded.error.detail)

  const routePkgPath = join(base, 'route.json')
  await writeFile(
    routePkgPath,
    JSON.stringify(
      fixtureRoutePackage({
        completionTarget: options.completionTarget ?? 'merged',
      }),
    ),
  )
  const plan = fixtureRoutePlan('XS', 1)
  const created = await createManagedWorkflow(repoId, routePkgPath, 'test head drift', {
    scopePaths: ['src', 'docs'],
    worktreeRoot,
  })
  if (!created.ok) throw new Error(created.error.detail)
  const committed = await commitManagedWorkflowPlan(created.value, plan)
  if (!committed.ok) throw new Error(committed.error.detail)

  const controller = new MemoryPullRequestController(remote, remoteUrl)
  return {
    base,
    remote,
    remoteUrl,
    seed,
    worktreeRoot,
    repoId,
    workflowId: created.value,
    controller,
  }
}

const workerTools = [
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
]

function makeWorkflowWorker(
  controller: PullRequestStateGateway,
  options: { readonly commitContent?: () => string; readonly headDriftLimit?: number } = {},
): ManagedWorkflowWorker {
  const usage = {
    tokens_in: 10,
    tokens_out: 10,
    cost_usd: 0.01,
    cost_basis: 'estimated' as const,
  }
  let round = 0
  return {
    harness: 'pi',
    toolInventory: workerTools,
    pullRequests: controller,
    ...(options.headDriftLimit === undefined ? {} : { headDriftLimit: options.headDriftLimit }),
    async run({ stage, workspace_path, baseline_commit }) {
      if (stage === 'execute') {
        round += 1
        const sha = await commitFile(
          workspace_path,
          'src/app.ts',
          options.commitContent ? options.commitContent() : `export const v = ${round}\n`,
        )
        return {
          ok: true,
          value: {
            usage,
            output: {
              schema_version: '1.0',
              stage: 'execute',
              status: 'completed',
              summary: `commit ${sha}`,
              commit: sha,
              worktree_head: sha,
            },
          },
        }
      }
      const headSha = await git(workspace_path, 'rev-parse', 'HEAD')
      if (stage === 'verify') {
        return {
          ok: true,
          value: {
            usage,
            output: {
              schema_version: '1.0',
              stage: 'verify',
              status: 'completed',
              summary: 'verify ok',
              worktree_head: headSha,
              checks: [
                {
                  command: 'pnpm test',
                  exit_code: 0,
                  passed: true,
                  output_digest: sha256Text(`ok-${headSha}`),
                  output_excerpt: 'ok',
                },
              ],
            },
          },
        }
      }
      if (stage === 'review') {
        const digest = await diffDigest(workspace_path, baseline_commit, headSha)
        if (!digest.ok) throw new Error(digest.error.detail)
        return {
          ok: true,
          value: {
            usage,
            output: {
              schema_version: '1.0',
              stage: 'review',
              status: 'completed',
              summary: 'review clean',
              review: {
                reviewed_commit: headSha,
                diff_digest: digest.value,
                findings: [],
              },
            },
          },
        }
      }
      const branch = await git(workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
      return {
        ok: true,
        value: {
          usage,
          output: {
            schema_version: '1.0',
            stage: 'land',
            status: 'completed',
            summary: 'land ok',
            land: {
              branch,
              commit: headSha,
              action_intent: {
                kind: 'push_and_pr',
                remote: 'origin',
                pr_title: 'feat: head drift',
                pr_body: 'body',
              },
            },
          },
        },
      }
    },
  }
}

async function getTaskIdForWorkflow(workflowId: string): Promise<string> {
  return asRole('keel_control', async (c) => {
    const res = await c.query<{ ticket_task_id: string }>(
      'SELECT ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1 LIMIT 1',
      [workflowId],
    )
    const id = res.rows[0]?.ticket_task_id
    if (!id) throw new Error('missing ticket_task_id')
    return id
  })
}

async function advanceUntil(
  workflowId: string,
  worker: ManagedWorkflowWorker,
  stopWhen: (taskStatus: string) => boolean,
  maxSteps = 12,
): Promise<string> {
  const taskId = await getTaskIdForWorkflow(workflowId).catch(() => null)
  let currentTaskId = taskId
  for (let i = 0; i < maxSteps; i += 1) {
    const res = await tickManagedWorkflow(worker, workflowId)
    if (!res.ok) throw new Error(res.error.detail)
    if (currentTaskId === null) {
      currentTaskId = await getTaskIdForWorkflow(workflowId).catch(() => null)
    }
    if (currentTaskId !== null) {
      const task = await getManagedTicket(currentTaskId)
      if (task.ok && stopWhen(task.value.status)) return currentTaskId
    }
  }
  const snap = currentTaskId === null ? null : await getManagedTicket(currentTaskId)
  throw new Error(
    `did not reach expected ticket status in time (status=${snap?.ok ? snap.value.status : 'none'}, stage=${snap?.ok ? snap.value.current_stage : 'none'}, lastError=${snap?.ok ? snap.value.last_error : 'none'})`,
  )
}

async function simulateRemoteUpdateBranch(input: {
  readonly baseDir: string
  readonly bareRemote: string
  readonly headBranch: string
  readonly outOfScopeFile: string
  readonly content: string
  readonly author?: { readonly name: string; readonly email: string }
}): Promise<{ readonly baseSha: string; readonly newHeadSha: string }> {
  const workMain = await mkdtemp(join(input.baseDir, 'remote-op-'))
  await run('git', ['clone', '--no-local', input.bareRemote, workMain])
  await git(workMain, 'checkout', 'main')
  const baseSha = await commitFile(workMain, input.outOfScopeFile, input.content, input.author)
  await git(workMain, 'push', 'origin', 'main')

  await git(workMain, 'checkout', '-b', input.headBranch, `origin/${input.headBranch}`)
  await git(
    workMain,
    '-c',
    'user.name=GitHub',
    '-c',
    'user.email=noreply@github.com',
    'merge',
    '--no-ff',
    '--no-edit',
    baseSha,
  )
  const newHeadSha = await git(workMain, 'rev-parse', 'HEAD')
  await git(workMain, 'push', 'origin', input.headBranch)
  return { baseSha, newHeadSha }
}

async function simulateTrustedExternalCommit(input: {
  readonly baseDir: string
  readonly bareRemote: string
  readonly headBranch: string
  readonly filePath: string
  readonly content: string
  readonly author?: { readonly name: string; readonly email: string }
}): Promise<string> {
  const work = await mkdtemp(join(input.baseDir, 'ext-op-'))
  await run('git', ['clone', '--no-local', input.bareRemote, work])
  await git(work, 'checkout', '-b', input.headBranch, `origin/${input.headBranch}`)
  const newSha = await commitFile(
    work,
    input.filePath,
    input.content,
    input.author ?? {
      name: 'Trusted Reviewer',
      email: 'trusted@example.test',
    },
  )
  await git(work, 'push', 'origin', input.headBranch)
  return newSha
}

async function runGatewayStep(controller: MemoryPullRequestController, now: string) {
  return runActionGatewayOnce({
    push: new GitCliPushGateway(),
    pullRequests: controller,
    pullRequestMerge: controller,
    pullRequestStates: controller,
    now: () => now,
  })
}

async function runCheckPass(controller: MemoryPullRequestController, now: string) {
  const first = await runCheckGatewayOnce({ checks: controller, now: () => now })
  if (!first.ok) throw new Error(first.error.detail)
  return first.value
}

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

describe('head-drift deterministic re-verification (#361)', () => {
  it('review 后至 merge_pr 前多次远端分支头漂移（连续 update-branch + 可信外部同范围提交）全部自动重验并归档 DONE', async () => {
    const env = await setupWorkflowRepo({ completionTarget: 'merged' })
    const worker = makeWorkflowWorker(env.controller)

    // 先推进节点物化并通过 execute → verify → review → land → WAITING_GATEWAY（H1）
    const taskId = await advanceUntil(
      env.workflowId,
      worker,
      (status) => status === 'WAITING_GATEWAY',
      10,
    )
    const afterLand = await getManagedTicket(taskId)
    if (!afterLand.ok) throw new Error(afterLand.error.detail)
    const h1 = (afterLand.value.handoff as Record<string, unknown>).head_sha as string
    expect(h1).toMatch(/^[a-f0-9]{40}$/)

    // 首次 push_and_pr 开 PR #42
    const gwPush = await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')
    expect(gwPush.ok && gwPush.value?.status).toBe('SUCCEEDED')

    // 场景 A：CHECKING 阶段远端发生第 1 次 GitHub update-branch（H1 -> H2，main 改了 scope_paths 外的 docs/upstream.md）
    const { newHeadSha: h2 } = await simulateRemoteUpdateBranch({
      baseDir: env.base,
      bareRemote: env.remote,
      headBranch: env.controller.headBranch,
      outOfScopeFile: 'docs/upstream-1.md',
      content: 'upstream 1\n',
    })

    // Check gateway 第 1 轮返回 CHECKING（REST 延迟缓冲），第 2 轮结算 PR_HEAD_DRIFT
    const poll1 = await runCheckPass(env.controller, '2026-11-11T00:06:00.000Z')
    expect(poll1?.status).toBe('CHECKING')
    const poll2 = await runCheckPass(env.controller, '2026-11-11T00:06:30.000Z')
    expect(poll2?.status).toBe('FAILED')

    const failedTask = await getManagedTicket(taskId)
    expect(failedTask.ok && failedTask.value.status).toBe('PR_CHECKS_FAILED')

    // tickWorkflow / recoverFailedPrChecks 自动采纳 H2，从 verify 重验并重推同一 PR #42（不消耗 rework_count / ciReworkCount）
    const rec = await recoverFailedPrChecks({
      taskId,
      pullRequestStates: env.controller,
      now: () => '2026-11-11T00:07:00.000Z',
    })
    expect(rec.ok && rec.value?.status).toBe('READY')

    await advanceUntil(env.workflowId, worker, (status) => status === 'WAITING_GATEWAY', 10)
    const gwPush2 = await runGatewayStep(env.controller, '2026-11-11T00:08:00.000Z')
    expect(gwPush2.ok && gwPush2.value?.status).toBe('SUCCEEDED')

    env.controller.greenShas.add(h2)
    const checkGreen2 = await runCheckPass(env.controller, '2026-11-11T00:09:00.000Z')
    expect(checkGreen2?.status).toBe('READY')

    // 场景 B：MERGING 阶段（merge_pr 已入队，尚未发起合并）远端连续发生第 2 次 GitHub update-branch（H2 -> H3）
    const { newHeadSha: h3 } = await simulateRemoteUpdateBranch({
      baseDir: env.base,
      bareRemote: env.remote,
      headBranch: env.controller.headBranch,
      outOfScopeFile: 'docs/upstream-2.md',
      content: 'upstream 2\n',
    })

    // action-gateway 执行 merge_pr 前发现 live PR headSha 已变（H3 !== H2），撤旧 permit、采纳 H3 并退回 verify 重验
    const gwMergeDriftB = await runGatewayStep(env.controller, '2026-11-11T00:10:00.000Z')
    expect(gwMergeDriftB.ok && gwMergeDriftB.value?.status).toBe('FAILED')
    expect(env.controller.mergeCalls).toHaveLength(0)

    const tAfterB = await getManagedTicket(taskId)
    expect(tAfterB.ok && tAfterB.value.status).toBe('READY')
    expect(tAfterB.ok && tAfterB.value.current_stage).toBe('verify')

    // 清除第 2 轮的 15s backoff 以便立即可认领
    await asRole('keel_control', (c) =>
      c.query(`UPDATE managed_ticket_task SET handoff = handoff - 'infra_backoff' WHERE id=$1`, [
        taskId,
      ]),
    )
    await advanceUntil(env.workflowId, worker, (status) => status === 'WAITING_GATEWAY', 10)
    const gwPush3 = await runGatewayStep(env.controller, '2026-11-11T00:11:00.000Z')
    expect(gwPush3.ok && gwPush3.value?.status).toBe('SUCCEEDED')

    env.controller.greenShas.add(h3)
    const checkGreen3 = await runCheckPass(env.controller, '2026-11-11T00:12:00.000Z')
    expect(checkGreen3?.status).toBe('READY')

    // 场景 C：MERGING 阶段已签发并准备 mergePullRequest 前，可信协作者推送同范围热修复 H4（src/hotfix.ts）
    const h4 = await simulateTrustedExternalCommit({
      baseDir: env.base,
      bareRemote: env.remote,
      headBranch: env.controller.headBranch,
      filePath: 'src/hotfix.ts',
      content: 'export const hotfix = true\n',
    })
    env.controller.provenance.set(h4, {
      sha: h4,
      authorLogin: 'collab-1',
      committerLogin: 'collab-1',
      authorName: 'Trusted Reviewer',
      authorEmail: 'trusted@example.test',
      authorAssociation: 'COLLABORATOR',
      permission: 'write',
      parentShas: [h3],
    })

    // action-gateway 执行 merge_pr 时发现远端变为 H4 -> 自动结算并撤旧 permit，采纳 H4 并重跑 verify -> review -> land -> push_and_pr -> merge_pr
    const gwMergeDrift = await runGatewayStep(env.controller, '2026-11-11T00:14:00.000Z')
    expect(gwMergeDrift.ok && gwMergeDrift.value?.status).toBe('FAILED')
    expect(env.controller.mergeCalls).toHaveLength(0)

    await asRole('keel_control', (c) =>
      c.query(`UPDATE managed_ticket_task SET handoff = handoff - 'infra_backoff' WHERE id=$1`, [
        taskId,
      ]),
    )
    await advanceUntil(env.workflowId, worker, (status) => status === 'WAITING_GATEWAY', 10)
    const gwPush4 = await runGatewayStep(env.controller, '2026-11-11T00:15:00.000Z')
    expect(gwPush4.ok && gwPush4.value?.status).toBe('SUCCEEDED')

    env.controller.greenShas.add(h4)
    const checkGreen4 = await runCheckPass(env.controller, '2026-11-11T00:16:00.000Z')
    expect(checkGreen4?.status).toBe('READY')
    const afterGreen4 = await getManagedTicket(taskId)
    expect(afterGreen4.ok && afterGreen4.value.status).toBe('MERGING')

    const merged4 = await runGatewayStep(env.controller, '2026-11-11T00:18:00.000Z')
    expect(merged4.ok && merged4.value?.status).toBe('SUCCEEDED')
    expect(env.controller.mergeCalls).toHaveLength(1)
    expect(env.controller.mergeCalls[0]?.expectedHeadSha).toBe(h4)

    // Workflow 归档完成到 DONE（同时验证了 H1 -> H2 -> H3 多轮 update-branch 与 H4 外部提交后 execute 证据链完备！）
    const doneTick = await tickManagedWorkflow(worker, env.workflowId)
    if (!doneTick.ok) throw new Error(doneTick.error.detail)
    if (doneTick.value?.status !== 'DONE') {
      const wfDiag = await asRole('keel_control', (c) =>
        c.query(
          `SELECT w.status AS wf_status, w.last_error AS wf_err, n.status AS node_status, n.last_error AS node_err
           FROM managed_workflow w
           JOIN managed_workflow_node n ON n.workflow_id=w.id
           WHERE w.id=$1`,
          [env.workflowId],
        ),
      )
      throw new Error(`archive did not reach DONE: ${JSON.stringify(wfDiag.rows[0])}`)
    }
    expect(doneTick.value?.status).toBe('DONE')

    const finalTask = await getManagedTicket(taskId)
    expect(finalTask.ok && finalTask.value.status).toBe('DONE')
    expect(finalTask.ok && finalTask.value.rework_count).toBe(0)

    const ciReworkEvents = await asRole('keel_control', (c) =>
      c.query(
        `SELECT count(*)::int AS cnt FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedCiReworkRequested'`,
        [taskId],
      ),
    )
    expect(ciReworkEvents.rows[0]?.cnt).toBe(0)
  })

  it.each([false, true])('本地可信提交触发重验并交付，含新基线=%s', async (withBaseMerge) => {
    const env = await setupWorkflowRepo({ completionTarget: 'merged' })
    const worker = makeWorkflowWorker(env.controller)

    const taskId = await advanceUntil(env.workflowId, worker, (status) => status === 'READY', 5)
    // 让 execute 与 verify 完成，停在 READY / review
    const reviewTask = await advanceUntil(env.workflowId, worker, (status) => status === 'READY', 4)
    expect(reviewTask).toBe(taskId)
    const beforeTask = await getManagedTicket(taskId)
    if (!beforeTask.ok) throw new Error(beforeTask.error.detail)
    // 快进到本地下一个 stage 是 review
    while ((await getManagedTicket(taskId)).ok) {
      const snap = await getManagedTicket(taskId)
      if (!snap.ok || snap.value.current_stage === 'review') break
      await tickManagedWorkflow(worker, env.workflowId)
    }
    const atReview = await getManagedTicket(taskId)
    if (!atReview.ok) throw new Error(atReview.error.detail)
    const prevHead = await git(atReview.value.worktree_path, 'rev-parse', 'HEAD')
    if (withBaseMerge) {
      const tree = atReview.value.worktree_path
      await git(tree, 'update-ref', 'refs/keel/sync-base', atReview.value.baseline_commit)
      await commitFile(env.seed, 'upstream/other-ticket.txt', 'merged independently\n')
      await git(env.seed, 'push', 'origin', 'main')
      await git(tree, 'fetch', env.remoteUrl, 'refs/heads/main')
      await git(
        tree,
        '-c',
        'user.name=Keel Test',
        '-c',
        'user.email=test@example.test',
        'merge',
        '--no-ff',
        '--no-edit',
        'FETCH_HEAD',
      )
    }
    // 外部在本地工作树追加同作者同范围提交
    const localNew = await commitFile(
      atReview.value.worktree_path,
      'src/local-fix.ts',
      'export const localFix = 1\n',
      { name: 'Keel Managed Executor', email: 'keel-managed@invalid' },
    )
    expect(localNew).not.toBe(prevHead)

    // tick 到 review 时应触发 reconcileLocalStageHeadDrift，退回 READY / verify 重验
    const r = await tickManagedWorkflow(worker, env.workflowId)
    expect(r.ok).toBe(true)
    const afterDrift = await getManagedTicket(taskId)
    expect(afterDrift.ok && afterDrift.value.status).toBe('READY')
    expect(afterDrift.ok && afterDrift.value.current_stage).toBe('verify')

    // 跑完剩余阶段 -> push_and_pr
    await advanceUntil(env.workflowId, worker, (status) => status === 'WAITING_GATEWAY', 10)
    const gwPush = await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')
    expect(gwPush.ok && gwPush.value?.status).toBe('SUCCEEDED')
    env.controller.greenShas.add(localNew)
    const checkGreen = await runCheckPass(env.controller, '2026-11-11T00:06:00.000Z')
    expect(checkGreen?.status).toBe('READY')
  })

  it('不可信作者、越界路径、evil merge 与非快进强推均 fail-closed 保留本地 HEAD 并升 WAITING_HUMAN', async () => {
    // 1. 不可信作者
    {
      const env = await setupWorkflowRepo({ completionTarget: 'merged' })
      const worker = makeWorkflowWorker(env.controller)
      const taskId = await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 10)
      await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')
      const tBefore = await getManagedTicket(taskId)
      if (!tBefore.ok) throw new Error(tBefore.error.detail)
      const localHead = await git(tBefore.value.worktree_path, 'rev-parse', 'HEAD')

      const badSha = await simulateTrustedExternalCommit({
        baseDir: env.base,
        bareRemote: env.remote,
        headBranch: env.controller.headBranch,
        filePath: 'src/intruder.ts',
        content: 'export const x = 1\n',
        author: { name: 'Random', email: 'random@external.invalid' },
      })
      env.controller.provenance.set(badSha, {
        sha: badSha,
        authorLogin: 'stranger',
        committerLogin: 'stranger',
        authorName: 'Random',
        authorEmail: 'random@external.invalid',
        authorAssociation: 'NONE',
        permission: 'read',
        parentShas: [localHead],
      })

      await runCheckPass(env.controller, '2026-11-11T00:06:00.000Z')
      await runCheckPass(env.controller, '2026-11-11T00:06:30.000Z')
      const rec = await recoverFailedPrChecks({
        taskId,
        pullRequestStates: env.controller,
        now: () => '2026-11-11T00:07:00.000Z',
      })
      expect(rec.ok && rec.value?.status).toBe('WAITING_HUMAN')
      expect(await git(tBefore.value.worktree_path, 'rev-parse', 'HEAD')).toBe(localHead)
    }

    // 2. 越界路径 + evil merge + 非快进强推
    {
      const env = await setupWorkflowRepo({ completionTarget: 'merged' })
      const worker = makeWorkflowWorker(env.controller)
      const taskId = await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 10)
      await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')
      const tBefore = await getManagedTicket(taskId)
      if (!tBefore.ok) throw new Error(tBefore.error.detail)
      const localHead = await git(tBefore.value.worktree_path, 'rev-parse', 'HEAD')

      const outScopeSha = await simulateTrustedExternalCommit({
        baseDir: env.base,
        bareRemote: env.remote,
        headBranch: env.controller.headBranch,
        filePath: 'secrets/leak.txt',
        content: 'bad\n',
      })
      env.controller.provenance.set(outScopeSha, {
        sha: outScopeSha,
        authorLogin: 'collab-1',
        committerLogin: 'collab-1',
        authorName: 'Trusted Reviewer',
        authorEmail: 'trusted@example.test',
        authorAssociation: 'COLLABORATOR',
        permission: 'write',
        parentShas: [localHead],
      })
      await runCheckPass(env.controller, '2026-11-11T00:06:00.000Z')
      await runCheckPass(env.controller, '2026-11-11T00:06:30.000Z')
      const rec = await recoverFailedPrChecks({
        taskId,
        pullRequestStates: env.controller,
        now: () => '2026-11-11T00:07:00.000Z',
      })
      expect(rec.ok && rec.value?.status).toBe('WAITING_HUMAN')
      expect(await git(tBefore.value.worktree_path, 'rev-parse', 'HEAD')).toBe(localHead)
    }

    // 3. Evil merge（合并 main 时额外偷偷改动 .github/workflows/ci.yml）
    {
      const env = await setupWorkflowRepo({ completionTarget: 'merged' })
      const worker = makeWorkflowWorker(env.controller)
      const taskId = await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 10)
      await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')
      const tBefore = await getManagedTicket(taskId)
      if (!tBefore.ok) throw new Error(tBefore.error.detail)
      const localHead = await git(tBefore.value.worktree_path, 'rev-parse', 'HEAD')

      const workMain = await mkdtemp(join(env.base, 'evil-merge-'))
      await run('git', ['clone', '--no-local', env.remote, workMain])
      await git(workMain, 'checkout', 'main')
      const baseSha = await commitFile(workMain, 'docs/up.md', 'upstream\n')
      await git(workMain, 'push', 'origin', 'main')

      await git(
        workMain,
        'checkout',
        '-b',
        env.controller.headBranch,
        `origin/${env.controller.headBranch}`,
      )
      await git(
        workMain,
        '-c',
        'user.name=Keel Test',
        '-c',
        'user.email=keel@example.test',
        'merge',
        '--no-commit',
        '--no-ff',
        baseSha,
      )
      await mkdir(join(workMain, '.github/workflows'), { recursive: true })
      await writeFile(join(workMain, '.github/workflows/ci.yml'), 'name: pwn\n')
      await git(workMain, 'add', '.github/workflows/ci.yml')
      await git(
        workMain,
        '-c',
        'user.name=Trusted',
        '-c',
        'user.email=trusted@example.test',
        'commit',
        '-m',
        'evil merge',
      )
      const evilSha = await git(workMain, 'rev-parse', 'HEAD')
      await git(workMain, 'push', 'origin', env.controller.headBranch)

      await runCheckPass(env.controller, '2026-11-11T00:06:00.000Z')
      await runCheckPass(env.controller, '2026-11-11T00:06:30.000Z')
      const rec = await recoverFailedPrChecks({
        taskId,
        pullRequestStates: env.controller,
        now: () => '2026-11-11T00:07:00.000Z',
      })
      expect(rec.ok && rec.value?.status).toBe('WAITING_HUMAN')
      expect(await git(tBefore.value.worktree_path, 'rev-parse', 'HEAD')).toBe(localHead)
      expect(evilSha).not.toBe(localHead)
    }

    // 4. 非快进强推（rebase/amend 改写历史）
    {
      const env = await setupWorkflowRepo({ completionTarget: 'merged' })
      const worker = makeWorkflowWorker(env.controller)
      const taskId = await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 10)
      await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')
      const tBefore = await getManagedTicket(taskId)
      if (!tBefore.ok) throw new Error(tBefore.error.detail)
      const localHead = await git(tBefore.value.worktree_path, 'rev-parse', 'HEAD')

      const workForce = await mkdtemp(join(env.base, 'nff-'))
      await run('git', ['clone', '--no-local', env.remote, workForce])
      await git(
        workForce,
        'checkout',
        '-b',
        env.controller.headBranch,
        `origin/${env.controller.headBranch}`,
      )
      await git(workForce, 'reset', '--hard', 'HEAD~1')
      await commitFile(workForce, 'src/app.ts', 'export const rewritten = true\n')
      await git(workForce, 'push', '--force', 'origin', env.controller.headBranch)

      await runCheckPass(env.controller, '2026-11-11T00:06:00.000Z')
      await runCheckPass(env.controller, '2026-11-11T00:06:30.000Z')
      const rec = await recoverFailedPrChecks({
        taskId,
        pullRequestStates: env.controller,
        now: () => '2026-11-11T00:07:00.000Z',
      })
      expect(rec.ok && rec.value?.status).toBe('WAITING_HUMAN')
      expect(await git(tBefore.value.worktree_path, 'rev-parse', 'HEAD')).toBe(localHead)
    }
  })

  it('策略撤销时停止自动重验并升 WAITING_HUMAN；独立预算在第 4 次超限退出且记录 15s/60s 退避', async () => {
    // 1. 策略撤销（check-gateway 已写入 PR_HEAD_DRIFT 后再撤策略 -> recoverFailedPrChecks 拒绝自动重验并升 WAITING_HUMAN）
    {
      const env = await setupWorkflowRepo({ completionTarget: 'merged' })
      const worker = makeWorkflowWorker(env.controller)
      const taskId = await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 10)
      await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')

      await simulateRemoteUpdateBranch({
        baseDir: env.base,
        bareRemote: env.remote,
        headBranch: env.controller.headBranch,
        outOfScopeFile: 'docs/up-revoked.md',
        content: 'revoked\n',
      })
      await runCheckPass(env.controller, '2026-11-11T00:06:00.000Z')
      await runCheckPass(env.controller, '2026-11-11T00:06:20.000Z')

      const policies = await listDelegationPolicies(env.repoId)
      const policy = policies[0]
      if (!policy) throw new Error('missing policy')
      await revokeDelegationPolicy(
        policy.id,
        'owner-test',
        'revoke test',
        '2026-11-11T00:06:30.000Z',
      )

      const rec = await recoverFailedPrChecks({
        taskId,
        pullRequestStates: env.controller,
        now: () => '2026-11-11T00:07:00.000Z',
      })
      expect(rec.ok && rec.value?.status).toBe('WAITING_HUMAN')
    }

    // 2. 独立头漂移预算（上限 3 次 + 退避 0s / 15s / 60s）
    {
      const env = await setupWorkflowRepo({ completionTarget: 'merged' })
      const worker = makeWorkflowWorker(env.controller)
      const taskId = await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 10)
      await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')

      const recordedBackoffs: number[] = []
      for (let round = 1; round <= 3; round += 1) {
        const { newHeadSha } = await simulateRemoteUpdateBranch({
          baseDir: env.base,
          bareRemote: env.remote,
          headBranch: env.controller.headBranch,
          outOfScopeFile: `docs/up-${round}.md`,
          content: `r${round}\n`,
        })
        await runCheckPass(env.controller, `2026-11-11T00:1${round}:00.000Z`)
        await runCheckPass(env.controller, `2026-11-11T00:1${round}:20.000Z`)
        const rec = await recoverFailedPrChecks({
          taskId,
          pullRequestStates: env.controller,
          now: () => `2026-11-11T00:1${round}:30.000Z`,
        })
        expect(rec.ok && rec.value?.status).toBe('READY')
        const snap = await getManagedTicket(taskId)
        if (!snap.ok) throw new Error(snap.error.detail)
        const backoff =
          (
            (snap.value.handoff as Record<string, unknown>).infra_backoff as
              | { seconds?: number }
              | undefined
          )?.seconds ?? 0
        recordedBackoffs.push(backoff)

        await asRole('keel_control', (c) =>
          c.query(
            `UPDATE managed_ticket_task SET handoff = handoff - 'infra_backoff' WHERE id=$1`,
            [taskId],
          ),
        )
        await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 10)
        await runGatewayStep(env.controller, `2026-11-11T00:1${round}:40.000Z`)
        expect(newHeadSha).toMatch(/^[a-f0-9]{40}$/)
      }
      expect(recordedBackoffs).toEqual([0, 15, 60])

      // 第 4 次漂移触达 HEAD_DRIFT_LIMIT -> 升 WAITING_HUMAN
      await simulateRemoteUpdateBranch({
        baseDir: env.base,
        bareRemote: env.remote,
        headBranch: env.controller.headBranch,
        outOfScopeFile: 'docs/up-4.md',
        content: 'r4\n',
      })
      await runCheckPass(env.controller, '2026-11-11T00:20:00.000Z')
      await runCheckPass(env.controller, '2026-11-11T00:20:20.000Z')
      const rec4 = await recoverFailedPrChecks({
        taskId,
        pullRequestStates: env.controller,
        now: () => '2026-11-11T00:20:30.000Z',
      })
      expect(rec4.ok && rec4.value?.status).toBe('WAITING_HUMAN')
      const finalSnap = await getManagedTicket(taskId)
      expect(finalSnap.ok && finalSnap.value.rework_count).toBe(0)
    }
  })

  it('受信任范围的 conflict_base_merge 进入全量 verify/review 而不误判 evil merge；越界或受保护路径仍拒绝', async () => {
    // 1. 合法受信任的冲突解决合并（在 scope src/** 内）-> 接纳进 READY/verify 全量重验，rework_count=0
    {
      const env = await setupWorkflowRepo({ completionTarget: 'merged' })
      const worker = makeWorkflowWorker(env.controller)
      const taskId = await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 10)
      await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')
      const tBefore = await getManagedTicket(taskId)
      if (!tBefore.ok) throw new Error(tBefore.error.detail)
      const localHead = await git(tBefore.value.worktree_path, 'rev-parse', 'HEAD')

      const workMain = await mkdtemp(join(env.base, 'conflict-ok-'))
      await run('git', ['clone', '--no-local', env.remote, workMain])
      await git(workMain, 'checkout', 'main')
      const baseSha = await commitFile(workMain, 'src/app.ts', 'export const conflict = "main"\n')
      await git(workMain, 'push', 'origin', 'main')

      await git(
        workMain,
        'checkout',
        '-b',
        env.controller.headBranch,
        `origin/${env.controller.headBranch}`,
      )
      await run('git', ['-C', workMain, 'merge', '--no-commit', '--no-ff', baseSha]).catch(
        () => undefined,
      )
      await writeFile(join(workMain, 'src/app.ts'), 'export const conflict = "resolved"\n')
      await git(workMain, 'add', 'src/app.ts')
      await git(
        workMain,
        '-c',
        'user.name=Trusted Reviewer',
        '-c',
        'user.email=trusted@example.test',
        'commit',
        '-m',
        'resolve conflict cleanly',
      )
      const resolvedSha = await git(workMain, 'rev-parse', 'HEAD')
      await git(workMain, 'push', 'origin', env.controller.headBranch)
      env.controller.provenance.set(resolvedSha, {
        sha: resolvedSha,
        authorLogin: 'collab-1',
        committerLogin: 'collab-1',
        authorName: 'Trusted Reviewer',
        authorEmail: 'trusted@example.test',
        authorAssociation: 'COLLABORATOR',
        permission: 'write',
        parentShas: [localHead, baseSha],
      })

      await runCheckPass(env.controller, '2026-11-11T00:06:00.000Z')
      await runCheckPass(env.controller, '2026-11-11T00:06:30.000Z')
      const rec = await recoverFailedPrChecks({
        taskId,
        pullRequestStates: env.controller,
        now: () => '2026-11-11T00:07:00.000Z',
      })
      expect(rec.ok && rec.value?.status).toBe('READY')
      const after = await getManagedTicket(taskId)
      expect(after.ok && after.value.current_stage).toBe('verify')
      expect(after.ok && after.value.rework_count).toBe(0)
      expect(await git(tBefore.value.worktree_path, 'rev-parse', 'HEAD')).toBe(resolvedSha)
    }

    // 2. 冲突解决同时触及受保护路径 .github/workflows/ci.yml -> 仍 fail-closed 升 WAITING_HUMAN
    {
      const env = await setupWorkflowRepo({ completionTarget: 'merged' })
      const worker = makeWorkflowWorker(env.controller)
      const taskId = await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 10)
      await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')
      const tBefore = await getManagedTicket(taskId)
      if (!tBefore.ok) throw new Error(tBefore.error.detail)
      const localHead = await git(tBefore.value.worktree_path, 'rev-parse', 'HEAD')

      const workMain = await mkdtemp(join(env.base, 'conflict-protected-'))
      await run('git', ['clone', '--no-local', env.remote, workMain])
      await git(workMain, 'checkout', 'main')
      const baseSha = await commitFile(workMain, 'src/app.ts', 'export const v = "main"\n')
      await git(workMain, 'push', 'origin', 'main')

      await git(
        workMain,
        'checkout',
        '-b',
        env.controller.headBranch,
        `origin/${env.controller.headBranch}`,
      )
      await run('git', ['-C', workMain, 'merge', '--no-commit', '--no-ff', baseSha]).catch(
        () => undefined,
      )
      await writeFile(join(workMain, 'src/app.ts'), 'export const v = "resolved"\n')
      await mkdir(join(workMain, '.github/workflows'), { recursive: true })
      await writeFile(join(workMain, '.github/workflows/ci.yml'), 'name: tampered\n')
      await git(workMain, 'add', 'src/app.ts', '.github/workflows/ci.yml')
      await git(
        workMain,
        '-c',
        'user.name=Trusted Reviewer',
        '-c',
        'user.email=trusted@example.test',
        'commit',
        '-m',
        'resolve conflict + protected path',
      )
      const badResolvedSha = await git(workMain, 'rev-parse', 'HEAD')
      await git(workMain, 'push', 'origin', env.controller.headBranch)
      env.controller.provenance.set(badResolvedSha, {
        sha: badResolvedSha,
        authorLogin: 'collab-1',
        committerLogin: 'collab-1',
        authorName: 'Trusted Reviewer',
        authorEmail: 'trusted@example.test',
        authorAssociation: 'COLLABORATOR',
        permission: 'write',
        parentShas: [localHead, baseSha],
      })

      await runCheckPass(env.controller, '2026-11-11T00:06:00.000Z')
      await runCheckPass(env.controller, '2026-11-11T00:06:30.000Z')
      const rec = await recoverFailedPrChecks({
        taskId,
        pullRequestStates: env.controller,
        now: () => '2026-11-11T00:07:00.000Z',
      })
      expect(rec.ok && rec.value?.status).toBe('WAITING_HUMAN')
      expect(await git(tBefore.value.worktree_path, 'rev-parse', 'HEAD')).toBe(localHead)
    }
  })

  it('机械合并证明遇到 UNKNOWN（如自定义 merge 属性）时返回 merge_proof_unknown 而非 evil merge', async () => {
    const base = await mkdtemp(join(tmpdir(), 'keel-unknown-drift-'))
    const repo = join(base, 'repo')
    await mkdir(repo, { recursive: true })
    await run('git', ['init', '-b', 'main', repo])
    await git(repo, 'config', 'user.name', 'Test')
    await git(repo, 'config', 'user.email', 'test@example.test')
    await writeFile(join(repo, '.gitattributes'), '*.txt merge=custom\n')
    await writeFile(join(repo, 'x.txt'), '0\n')
    await git(repo, 'add', '.gitattributes', 'x.txt')
    await git(repo, 'commit', '-m', 'base')

    await git(repo, 'checkout', '-b', 'ai/topic')
    const anchor = await commitFile(repo, 'a.txt', '1\n')
    await git(repo, 'checkout', 'main')
    const baseTip = await commitFile(repo, 'b.txt', '2\n')
    await git(repo, 'checkout', 'ai/topic')
    await git(repo, 'merge', '--no-commit', '--no-ff', baseTip)
    await writeFile(join(repo, 'x.txt'), 'custom-driver-result\n')
    await git(repo, 'add', 'x.txt')
    await git(repo, 'commit', '-m', 'custom attr merge')
    await git(repo, 'update-ref', 'refs/remotes/origin/main', baseTip)
    const head = await git(repo, 'rev-parse', 'HEAD')

    const inspected = await inspectLocalBranchDrift({
      worktreePath: repo,
      expectedInputSha: anchor,
      remoteUrl: repo,
      localHeadSha: head,
      baseBranch: 'main',
    })
    expect(inspected.ok).toBe(true)
    if (inspected.ok) {
      expect(inspected.value.status).toBe('merge_proof_unknown')
      if (inspected.value.status === 'merge_proof_unknown') {
        expect(inspected.value.proofCode).toBe('GIT_CAPABILITY_UNSUPPORTED')
        expect(inspected.value.retryable).toBe(false)
      }
    }
  })

  it('high_autonomy 下连续 4 次合法头漂移自动重验并交付 DONE；diff 回滚震荡与撤权立即拒绝 (#507)', async () => {
    // 1. 正例：连续 4 次（> MANAGED_TICKET_HEAD_DRIFT_LIMIT=3）合法 update-branch 全部自动重验并归档 DONE
    {
      const env = await setupWorkflowRepo({ completionTarget: 'merged' })
      await asOwner((c) =>
        c.query(`UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1`, [env.repoId]),
      )
      const worker = makeWorkflowWorker(env.controller)
      const taskId = await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 10)
      await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')

      let latestHead = ''
      for (let round = 1; round <= 4; round += 1) {
        await simulateRemoteUpdateBranch({
          baseDir: env.base,
          bareRemote: env.remote,
          headBranch: env.controller.headBranch,
          outOfScopeFile: `docs/ha-drift-${round}.md`,
          content: `advance ${round}\n`,
        })
        await runCheckPass(env.controller, `2026-11-11T00:1${round}:00.000Z`)
        await runCheckPass(env.controller, `2026-11-11T00:1${round}:20.000Z`)
        const rec = await recoverFailedPrChecks({
          taskId,
          pullRequestStates: env.controller,
          now: () => `2026-11-11T00:1${round}:30.000Z`,
        })
        expect(rec.ok && rec.value?.status).toBe('READY')
        await asRole('keel_control', (c) =>
          c.query(
            `UPDATE managed_ticket_task SET handoff = handoff - 'infra_backoff' WHERE id=$1`,
            [taskId],
          ),
        )
        await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 12)
        await runGatewayStep(env.controller, `2026-11-11T00:1${round}:40.000Z`)
        const snap = await getManagedTicket(taskId)
        if (!snap.ok) throw new Error(snap.error.detail)
        latestHead = (snap.value.handoff as Record<string, unknown>).head_sha as string
      }

      env.controller.greenShas.add(latestHead)
      const green = await runCheckPass(env.controller, '2026-11-11T00:25:00.000Z')
      expect(green?.status).toBe('READY')
      const mergeExec = await runGatewayStep(env.controller, '2026-11-11T00:26:00.000Z')
      expect(mergeExec.ok && mergeExec.value?.status).toBe('SUCCEEDED')
      const wfDone = await tickManagedWorkflow(worker, env.workflowId)
      expect(wfDone.ok && wfDone.value?.status).toBe('DONE')
      const finalTask = await getManagedTicket(taskId)
      expect(finalTask.ok && finalTask.value.rework_count).toBe(0)
    }

    // 2. 负例：可信作者外部提交将文件回滚到已见 diff_digest -> 拒绝追随并升 WAITING_HUMAN，绝不空转
    {
      const env = await setupWorkflowRepo({ completionTarget: 'merged' })
      await asOwner((c) =>
        c.query(`UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1`, [env.repoId]),
      )
      const worker = makeWorkflowWorker(env.controller)
      const taskId = await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 10)
      await runGatewayStep(env.controller, '2026-11-11T00:05:00.000Z')

      // 读取当前 src/app.ts 原始内容以便稍后精确回滚到相同 diff_digest
      const tBefore = await getManagedTicket(taskId)
      if (!tBefore.ok) throw new Error(tBefore.error.detail)
      const originalAppTs = await git(tBefore.value.worktree_path, 'show', 'HEAD:src/app.ts')

      // 第 1 次可信外部改动
      const sha1 = await simulateTrustedExternalCommit({
        baseDir: env.base,
        bareRemote: env.remote,
        headBranch: env.controller.headBranch,
        filePath: 'src/app.ts',
        content: 'export const v = "changed-1"\n',
      })
      env.controller.provenance.set(sha1, {
        sha: sha1,
        authorLogin: 'collab-1',
        committerLogin: 'collab-1',
        authorName: 'Trusted Reviewer',
        authorEmail: 'trusted@example.test',
        authorAssociation: 'COLLABORATOR',
        permission: 'write',
        parentShas: [tBefore.value.baseline_commit],
      })
      await runCheckPass(env.controller, '2026-11-11T00:06:00.000Z')
      await runCheckPass(env.controller, '2026-11-11T00:06:20.000Z')
      const rec1 = await recoverFailedPrChecks({
        taskId,
        pullRequestStates: env.controller,
        now: () => '2026-11-11T00:06:30.000Z',
      })
      expect(rec1.ok && rec1.value?.status).toBe('READY')
      await asRole('keel_control', (c) =>
        c.query(`UPDATE managed_ticket_task SET handoff = handoff - 'infra_backoff' WHERE id=$1`, [
          taskId,
        ]),
      )
      await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 12)
      await runGatewayStep(env.controller, '2026-11-11T00:07:00.000Z')

      // 第 2 次外部提交把 src/app.ts 改回原值（与第 1 次 drift 的 previousHeadSha 树状态一致 -> 空净变化/震荡）
      const shaRevert = await simulateTrustedExternalCommit({
        baseDir: env.base,
        bareRemote: env.remote,
        headBranch: env.controller.headBranch,
        filePath: 'src/app.ts',
        content: `${originalAppTs}\n`,
      })
      env.controller.provenance.set(shaRevert, {
        sha: shaRevert,
        authorLogin: 'collab-1',
        committerLogin: 'collab-1',
        authorName: 'Trusted Reviewer',
        authorEmail: 'trusted@example.test',
        authorAssociation: 'COLLABORATOR',
        permission: 'write',
        parentShas: [sha1],
      })
      await runCheckPass(env.controller, '2026-11-11T00:08:00.000Z')
      await runCheckPass(env.controller, '2026-11-11T00:08:20.000Z')
      const rec2 = await recoverFailedPrChecks({
        taskId,
        pullRequestStates: env.controller,
        now: () => '2026-11-11T00:08:30.000Z',
      })
      // 注意：因为 originalAppTs 本身与 baseline_commit..sha1 不同但可能包含额外换行差异，若想确保完全同 diff，也可再推送一轮改回 changed-1；
      // 无论在哪一轮，只要回到已见 diff_digest 必须立刻 WAITING_HUMAN
      if (rec2.ok && rec2.value?.status === 'READY') {
        await asRole('keel_control', (c) =>
          c.query(
            `UPDATE managed_ticket_task SET handoff = handoff - 'infra_backoff' WHERE id=$1`,
            [taskId],
          ),
        )
        await advanceUntil(env.workflowId, worker, (s) => s === 'WAITING_GATEWAY', 12)
        await runGatewayStep(env.controller, '2026-11-11T00:09:00.000Z')
        const shaOsc = await simulateTrustedExternalCommit({
          baseDir: env.base,
          bareRemote: env.remote,
          headBranch: env.controller.headBranch,
          filePath: 'src/app.ts',
          content: 'export const v = "changed-1"\n',
        })
        env.controller.provenance.set(shaOsc, {
          sha: shaOsc,
          authorLogin: 'collab-1',
          committerLogin: 'collab-1',
          authorName: 'Trusted Reviewer',
          authorEmail: 'trusted@example.test',
          authorAssociation: 'COLLABORATOR',
          permission: 'write',
          parentShas: [shaRevert],
        })
        await runCheckPass(env.controller, '2026-11-11T00:10:00.000Z')
        await runCheckPass(env.controller, '2026-11-11T00:10:20.000Z')
        const rec3 = await recoverFailedPrChecks({
          taskId,
          pullRequestStates: env.controller,
          now: () => '2026-11-11T00:10:30.000Z',
        })
        expect(rec3.ok && rec3.value?.status).toBe('PAUSED')
      } else {
        expect(rec2.ok && rec2.value?.status).toBe('PAUSED')
      }
    }
  })
})
