import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { observeThenEvaluateDelivery } from '../../acceptance/delivery-step.js'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type {
  DeleteBranchInput,
  PullRequestGateway,
  PullRequestInfo,
  PullRequestInput,
  PullRequestMergeGateway,
  PullRequestMergeInput,
  PullRequestMergeResult,
} from '../../contracts/git-provider.js'
import type {
  PullRequestFile,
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
import { computeIntegrationProof } from '../../fact/git-merge-proof.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import { GitHubProvider } from '../../fact/github-provider.js'
import type { DelegationPolicyVersion, JstackRoutePackage } from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'
import {
  MANAGED_MERGE_CONFLICT_SYNC_LIMIT,
  MANAGED_PURE_BASE_SYNC_LIMIT,
} from '../../shared/managed-limits.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { authorizeAction } from './action-authorization.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { resetTaskForMergeBranchSync } from './action-merge-store.js'
import {
  claimActionOutbox,
  enqueueMergeActionIntent,
  issuePermit,
  markActionExecuting,
} from './action-store.js'
import { runCheckGatewayOnce } from './check-gateway.js'
import { recordDelegationPolicy } from './decision-store.js'
import { hasFutureTechnicalPauseCooldown } from './escalation-policy.js'
import { evaluateAndQueueMergeForReadyTicket } from './merge-controller.js'
import {
  acquireMergeQueueSlotInTx,
  classifyMergeConflict,
  getActiveMergeQueueSlot,
  releaseMergeQueueSlotInTx,
} from './merge-queue-store.js'
import { tickTianwenSupervisor } from './tianwen-supervisor.js'
import { claimManagedTicketTask, getManagedTicketTask } from './ticket-store.js'
import { diffDigest } from './ticket-workspace.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 30_000 })

const run = promisify(execFile)
const NOW = '2026-11-11T00:00:00.000Z'
const LATER = '2026-11-11T00:01:00.000Z'
const MERGE_SHA = '9'.repeat(40)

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

function zeroTouchPolicy(
  projectId: string,
  remoteUrl: string,
  baseBranch = 'main',
): DelegationPolicyVersion {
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
        resource_selectors: [remoteUrl, `base:${baseBranch}`],
        environments: ['production'],
        reversibility: 'partially_reversible',
        impact_limits: {
          environments: ['production'],
          reversibilities: ['partially_reversible'],
          max_affected_resources: 4,
        },
        budget_limits: { max_attempts: 3 },
        required_evidence: ['diff', 'verify', 'review', 'checks'],
        required_checks: ['ci/test'],
        mode: 'delegated',
      },
    ],
    created_at: '2026-11-01T00:00:00.000Z',
  } as unknown as DelegationPolicyVersion
}

class StubPrFullGateway
  implements
    PullRequestGateway,
    PullRequestStateGateway,
    PullRequestMergeGateway,
    RequiredCheckGateway
{
  readonly createCalls: PullRequestInput[] = []
  readonly mergeCalls: PullRequestMergeInput[] = []
  readonly deletedBranches: string[] = []
  headSha = ''
  headBranch = ''
  baseBranch = 'main'
  baseSha = ''
  prNumber: number
  prUrl: string
  merged = false
  closed = false
  mergeSha: string | null = null
  mergeable: boolean | null = true
  mergeableState: string | null = 'clean'

  constructor(prNumber = 101) {
    this.prNumber = prNumber
    this.prUrl = `https://github.com/acme/widget/pull/${prNumber}`
  }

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
      prMergeable: this.mergeable,
      prMergeableState: this.mergeableState,
      headBranch: this.headBranch,
      baseBranch: this.baseBranch,
      headSha: this.headSha,
      baseSha: this.baseSha === '' ? null : this.baseSha,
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
      mergedAt: this.merged ? LATER : null,
      mergeSha: this.mergeSha,
      closedAt: this.merged || this.closed ? LATER : null,
      headSha: this.headSha,
      headBranch: this.headBranch,
      baseBranch: this.baseBranch,
      baseSha: this.baseSha === '' ? null : this.baseSha,
      mergeable: this.mergeable,
      mergeableState: this.mergeableState,
    })
  }

  async mergePullRequest(input: PullRequestMergeInput): Promise<Result<PullRequestMergeResult>> {
    this.mergeCalls.push(input)
    this.merged = true
    this.mergeSha = MERGE_SHA
    return ok({
      merged: true,
      sha: MERGE_SHA,
      message: 'Pull Request successfully merged',
    })
  }

  async deleteBranch(input: DeleteBranchInput): Promise<Result<boolean>> {
    this.deletedBranches.push(input.branch)
    return ok(true)
  }

  async listPullRequestFiles(
    _input: PullRequestStateInput,
  ): Promise<Result<readonly PullRequestFile[]>> {
    return ok([])
  }
}

async function createRepoFixture(opts: {
  readonly baseDir: string
  readonly defaultBranch?: string
  readonly suffix?: string
}) {
  const defaultBranch = opts.defaultBranch ?? 'main'
  const tag = opts.suffix ?? 'a'
  const remote = join(opts.baseDir, `remote-${tag}.git`)
  const root = join(opts.baseDir, `repo-${tag}`)
  const worktreeRoot = join(opts.baseDir, `worktrees-${tag}`)
  await mkdir(worktreeRoot, { recursive: true })
  await run('git', ['init', '--bare', remote])
  await run('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', `refs/heads/${defaultBranch}`])
  await run('git', ['init', '-b', defaultBranch, root])
  await git(root, 'config', 'user.name', 'Keel Test')
  await git(root, 'config', 'user.email', 'keel@example.test')
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFile(join(root, 'src', 'base.ts'), 'export const base = 1\n')
  await writeFile(join(root, 'src', 'other.ts'), 'export const other = 1\n')
  await git(root, 'add', '-A')
  await git(root, 'commit', '-m', 'initial base')
  await git(root, 'remote', 'add', 'origin', remote)
  await git(root, 'push', '-u', 'origin', defaultBranch)
  const initialBaseSha = await git(root, 'rev-parse', 'HEAD')

  const repoId = randomUUID()
  const remoteUrl = `file://${remote}`
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(
         id,provider,remote_url,default_branch,local_path,issue_writeback,
         merge_method,delete_branch_on_merge,max_auto_merge_files,elevated_review
       ) VALUES($1,'github',$2,$3,$4,'comment_and_close','squash',true,30,'off')`,
      [repoId, remoteUrl, defaultBranch, root],
    ),
  )
  const policy = zeroTouchPolicy(repoId, remoteUrl, defaultBranch)
  const rec = await recordDelegationPolicy(policy)
  if (!rec.ok) throw new Error(rec.error.detail)
  return { repoId, remote, remoteUrl, root, worktreeRoot, defaultBranch, initialBaseSha, policy }
}

async function driveTicketToPrReady(opts: {
  readonly baseDir: string
  readonly repo: Awaited<ReturnType<typeof createRepoFixture>>
  readonly ticketFile: string
  readonly ticketContent: string
  readonly gateway: StubPrFullGateway
  readonly ticketTitle: string
  readonly skipChecks?: boolean
  readonly actionNow?: string
}) {
  const pkg = fixtureRoutePackage({
    completionTarget: 'merged',
  }) as unknown as JstackRoutePackage
  const pkgPath = join(opts.baseDir, `pkg-${randomUUID()}.json`)
  await writeFile(pkgPath, JSON.stringify(pkg))

  const created = await createManagedWorkflow(opts.repo.repoId, pkgPath, opts.ticketTitle, {
    scopePaths: ['src'],
    worktreeRoot: opts.repo.worktreeRoot,
  })
  if (!created.ok) throw new Error(created.error.detail)

  const stageWorker = {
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
    run: async (input: Parameters<NonNullable<ManagedWorkflowWorker['run']>>[0]) => {
      if (input.stage === 'execute') {
        const full = join(input.workspace_path, opts.ticketFile)
        await mkdir(dirname(full), { recursive: true })
        await writeFile(full, opts.ticketContent)
        await git(input.workspace_path, 'add', '-A')
        await git(input.workspace_path, 'commit', '-m', `feat: ${opts.ticketTitle}`)
        const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
        return {
          ok: true as const,
          value: {
            usage: {
              tokens_in: 50,
              tokens_out: 25,
              cost_usd: 0.005,
              cost_basis: 'billed' as const,
            },
            output: {
              schema_version: '1.0' as const,
              stage: 'execute' as const,
              status: 'completed' as const,
              summary: 'implemented',
              commit: sha,
            },
          },
        }
      }
      if (input.stage === 'verify') {
        const out = 'ok'
        return {
          ok: true as const,
          value: {
            usage: {
              tokens_in: 30,
              tokens_out: 10,
              cost_usd: 0.003,
              cost_basis: 'billed' as const,
            },
            output: {
              schema_version: '1.0' as const,
              stage: 'verify' as const,
              status: 'completed' as const,
              summary: 'verified',
              worktree_head: input.input_commit,
              checks: [
                {
                  command: 'pnpm test',
                  exit_code: 0,
                  passed: true,
                  output_digest: sha256Text(out),
                  output_excerpt: out,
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
              tokens_in: 30,
              tokens_out: 10,
              cost_usd: 0.003,
              cost_basis: 'billed' as const,
            },
            output: {
              schema_version: '1.0' as const,
              stage: 'review' as const,
              status: 'completed' as const,
              summary: 'clean review',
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
          usage: { tokens_in: 10, tokens_out: 5, cost_usd: 0.001, cost_basis: 'billed' as const },
          output: {
            schema_version: '1.0' as const,
            stage: 'land' as const,
            status: 'completed' as const,
            summary: 'landed to PR',
            land: {
              commit: input.input_commit,
              branch,
              action_intent: {
                kind: 'push_and_pr' as const,
                remote: 'origin',
                pr_title: opts.ticketTitle,
                pr_body: `${opts.ticketTitle} body`,
              },
            },
          },
        },
      }
    },
  }
  const claudeReview = {
    ...stageWorker,
    harness: 'claude-code',
    toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
  }
  const workflowWorker: ManagedWorkflowWorker = {
    ...stageWorker,
    selectStage: (stage) => (stage === 'review' ? claudeReview : stageWorker),
    pullRequests: opts.gateway,
    plan: async () => ({
      ok: true as const,
      value: {
        usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.001, cost_basis: 'billed' as const },
        output: {
          ...fixtureRoutePlan('XS', 1),
          tickets: [
            {
              key: 't1',
              ticket_id: `T-${randomUUID().slice(0, 6)}`,
              title: opts.ticketTitle,
              size: 'XS' as const,
              depends_on: [],
              scope_paths: ['src'],
              acceptance: ['passes'],
            },
          ],
        },
      },
    }),
  }

  const workflowId = created.value
  for (let i = 0; i < 8; i++) {
    const tick = await tickManagedWorkflow(workflowWorker, workflowId)
    if (!tick.ok) throw new Error(tick.error.detail)
    if (tick.value?.status === 'WAITING_GATEWAY') break
  }

  const taskRow = (
    await asOwner((c) =>
      c.query<{ id: string }>(
        'SELECT ticket_task_id AS id FROM managed_workflow_node WHERE workflow_id=$1 LIMIT 1',
        [workflowId],
      ),
    )
  ).rows[0]
  if (taskRow === undefined) throw new Error('missing ticket task')

  const actionNow = opts.actionNow ?? NOW
  const gw = await runActionGatewayOnce({
    push: new GitCliPushGateway(null),
    pullRequests: opts.gateway,
    now: () => actionNow,
  })
  if (!gw.ok || gw.value === null) throw new Error('push_and_pr action gateway did not run')

  if (opts.skipChecks === true) {
    return { taskId: taskRow.id, workflowId }
  }
  const checks = await observeThenEvaluateDelivery(
    {
      checks: opts.gateway,

      now: () => LATER,
    },
    { pullRequestStates: opts.gateway },
  )
  if (!checks.ok || checks.value === null) throw new Error('check gateway did not run')
  return { taskId: taskRow.id, workflowId }
}

const tempDirs: string[] = []

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

afterAll(closePool)

describe('PR 6 (#396 Part 2): merge queue serialization, base_sha & budget separation', () => {
  it('computeIntegrationProof 在隔离环境返回 CLEAN / CONFLICT 且不污染真实工作区', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-396-proof-'))
    tempDirs.push(dir)
    const repo = join(dir, 'repo')
    await run('git', ['init', '-b', 'main', repo])
    await git(repo, 'config', 'user.name', 'Keel')
    await git(repo, 'config', 'user.email', 'keel@example.test')
    await writeFile(join(repo, 'a.txt'), 'a1\n')
    await writeFile(join(repo, 'shared.txt'), 's1\n')
    await git(repo, 'add', '-A')
    await git(repo, 'commit', '-m', 'base')
    const base0 = await git(repo, 'rev-parse', 'HEAD')

    await git(repo, 'checkout', '-b', 'pr-clean')
    await writeFile(join(repo, 'b.txt'), 'b1\n')
    await git(repo, 'add', '-A')
    await git(repo, 'commit', '-m', 'clean pr')
    const headClean = await git(repo, 'rev-parse', 'HEAD')

    await git(repo, 'checkout', '-b', 'pr-conflict', base0)
    await writeFile(join(repo, 'shared.txt'), 'conflict-pr\n')
    await git(repo, 'add', '-A')
    await git(repo, 'commit', '-m', 'conflict pr')
    const headConflict = await git(repo, 'rev-parse', 'HEAD')

    await git(repo, 'checkout', 'main')
    await writeFile(join(repo, 'shared.txt'), 'conflict-main\n')
    await git(repo, 'add', '-A')
    await git(repo, 'commit', '-m', 'main advance')
    const base1 = await git(repo, 'rev-parse', 'HEAD')

    // 真实工作区留一个未跟踪改动，证明隔离计算完全不触碰工作区
    await writeFile(join(repo, 'dirty-untracked.txt'), 'keep me\n')

    const cleanOrt = await computeIntegrationProof({
      worktreePath: repo,
      baseSha: base1,
      headSha: headClean,
      mode: 'isolated_ort_worktree',
    })
    expect(cleanOrt.status).toBe('CLEAN')
    if (cleanOrt.status === 'CLEAN') {
      expect(cleanOrt.integrationTreeSha).toMatch(/^[a-f0-9]{40}$/)
    }

    const cleanAuto = await computeIntegrationProof({
      worktreePath: repo,
      baseSha: base1,
      headSha: headClean,
      mode: 'auto',
    })
    expect(cleanAuto.status).toBe('CLEAN')
    if (cleanOrt.status === 'CLEAN' && cleanAuto.status === 'CLEAN') {
      expect(cleanAuto.integrationTreeSha).toBe(cleanOrt.integrationTreeSha)
    }

    const conflicted = await computeIntegrationProof({
      worktreePath: repo,
      baseSha: base1,
      headSha: headConflict,
      mode: 'isolated_ort_worktree',
    })
    expect(conflicted.status).toBe('CONFLICT')
    if (conflicted.status === 'CONFLICT') {
      expect(conflicted.conflictFiles).toContain('shared.txt')
    }

    expect(await git(repo, 'rev-parse', 'HEAD')).toBe(base1)
    expect(await git(repo, 'status', '--porcelain')).toBe('?? dirty-untracked.txt')
  })

  it('GitHubProvider 透传 baseSha/mergeable、探测 baseSha 漂移并安全降级 probeNativeMergeQueueCapability', async () => {
    const baseSha1 = '1'.repeat(40)
    const baseSha2 = '2'.repeat(40)
    const headSha = '3'.repeat(40)
    const mergeCommitSha = '4'.repeat(40)
    let prCall = 0
    let rulesMode: 'enabled' | '404' = 'enabled'

    const server = createServer((req, res) => {
      const url = req.url ?? '/'
      res.setHeader('content-type', 'application/json')
      if (url === '/repos/acme/widget/pulls/77') {
        prCall += 1
        res.end(
          JSON.stringify({
            number: 77,
            html_url: 'https://github.com/acme/widget/pull/77',
            state: 'open',
            merged: false,
            mergeable: true,
            mergeable_state: 'clean',
            merge_commit_sha: mergeCommitSha,
            head: { ref: 'ai/t-1', sha: headSha },
            base: { ref: 'main', sha: prCall >= 3 ? baseSha2 : baseSha1 },
          }),
        )
        return
      }
      if (url.startsWith('/repos/acme/widget/commits/')) {
        res.end(JSON.stringify({ check_runs: [] }))
        return
      }
      if (url === '/repos/acme/widget/rules/branches/main') {
        if (rulesMode === '404') {
          res.statusCode = 404
          res.end(JSON.stringify({ message: 'Not Found' }))
          return
        }
        res.end(JSON.stringify([{ type: 'merge_queue', parameters: { merge_method: 'SQUASH' } }]))
        return
      }
      res.statusCode = 404
      res.end('{}')
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const addr = server.address()
      if (addr === null || typeof addr === 'string') throw new Error('bad server addr')
      const provider = new GitHubProvider({
        apiRoot: `http://127.0.0.1:${addr.port}`,
        token: 'test-token',
      })

      const pr = await provider.getPullRequest({
        repoId: randomUUID(),
        remoteUrl: 'https://github.com/acme/widget.git',
        number: 77,
      })
      expect(pr.ok && pr.value.baseSha).toBe(baseSha1)
      expect(pr.ok && pr.value.mergeable).toBe(true)

      // 连续两次 before/after 观测期间 baseSha 从 baseSha1 漂移到 baseSha2 -> 观测作废报 CONFLICT
      const drifted = await provider.observeRequiredChecks({
        repoId: randomUUID(),
        remoteUrl: 'https://github.com/acme/widget.git',
        prNumber: 77,
        expectedHeadSha: headSha,
        requiredChecks: [],
        observedAt: NOW,
      })
      expect(drifted.ok).toBe(false)
      if (!drifted.ok) expect(drifted.error.kind).toBe('CONFLICT')

      // 稳定观测应带上 baseSha 与 mergeCommitSha
      const stable = await provider.observeRequiredChecks({
        repoId: randomUUID(),
        remoteUrl: 'https://github.com/acme/widget.git',
        prNumber: 77,
        expectedHeadSha: headSha,
        requiredChecks: [],
        observedAt: NOW,
      })
      expect(stable.ok && stable.value.baseSha).toBe(baseSha2)
      expect(stable.ok && stable.value.mergeCommitSha).toBe(mergeCommitSha)

      const mqEnabled = await provider.probeNativeMergeQueueCapability(
        'https://github.com/acme/widget.git',
        'main',
      )
      expect(mqEnabled.ok && mqEnabled.value.enabled).toBe(true)
      expect(mqEnabled.ok && mqEnabled.value.source).toBe('github_rulesets')

      rulesMode = '404'
      const mqFallback = await provider.probeNativeMergeQueueCapability(
        'https://github.com/acme/widget.git',
        'main',
      )
      expect(mqFallback.ok && mqFallback.value.supported).toBe(false)
      expect(mqFallback.ok && mqFallback.value.enabled).toBe(false)
      expect(mqFallback.ok && mqFallback.value.source).toBe('unsupported')
    } finally {
      server.close()
    }
  })

  it('按 (repo_id, base_branch) 串行排队，跨分支与跨仓库并行且过期租约可接管', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-396-queue-'))
    tempDirs.push(dir)
    const repoA = await createRepoFixture({ baseDir: dir, defaultBranch: 'main', suffix: 'repoA' })
    const repoB = await createRepoFixture({
      baseDir: dir,
      defaultBranch: 'release/1.0',
      suffix: 'repoB',
    })

    const gw1 = new StubPrFullGateway(201)
    gw1.baseSha = repoA.initialBaseSha
    const t1 = await driveTicketToPrReady({
      baseDir: dir,
      repo: repoA,
      ticketFile: 'src/t1.ts',
      ticketContent: 'export const t1 = 1\n',
      gateway: gw1,
      ticketTitle: 'Queue PR 1',
      skipChecks: true,
      actionNow: '2026-11-11T00:00:01.000Z',
    })

    const gw2 = new StubPrFullGateway(202)
    gw2.baseSha = repoA.initialBaseSha
    const t2 = await driveTicketToPrReady({
      baseDir: dir,
      repo: repoA,
      ticketFile: 'src/t2.ts',
      ticketContent: 'export const t2 = 2\n',
      gateway: gw2,
      ticketTitle: 'Queue PR 2',
      skipChecks: true,
      actionNow: '2026-11-11T00:00:02.000Z',
    })

    const gwB = new StubPrFullGateway(301)
    gwB.baseBranch = 'release/1.0'
    gwB.baseSha = repoB.initialBaseSha
    const tB = await driveTicketToPrReady({
      baseDir: dir,
      repo: repoB,
      ticketFile: 'src/tb.ts',
      ticketContent: 'export const tb = 1\n',
      gateway: gwB,
      ticketTitle: 'RepoB PR',
      skipChecks: true,
      actionNow: '2026-11-11T00:00:03.000Z',
    })

    // t1 check 就绪并自动入队拿下 (repoA, main) 槽位
    const chk1 = await observeThenEvaluateDelivery(
      {
        checks: gw1,

        now: () => LATER,
      },
      { pullRequestStates: gw1 },
    )
    expect(chk1.ok && chk1.value?.status).toBe('READY')
    const slot1 = await getActiveMergeQueueSlot(repoA.repoId, 'main', LATER)
    expect(slot1?.holder_task_id).toBe(t1.taskId)
    expect(slot1?.base_sha).toBe(repoA.initialBaseSha)
    expect(slot1?.integration_tree_sha).toMatch(/^[a-f0-9]{40}$/)

    // t2 check 就绪但同仓库 main 槽位正被 t1 占用，保持 PR_READY 并返回 MERGE_QUEUE_BUSY
    const chk2 = await observeThenEvaluateDelivery(
      {
        checks: gw2,

        now: () => LATER,
      },
      { pullRequestStates: gw2 },
    )
    expect(chk2.ok && chk2.value?.status).toBe('READY')
    const busyEval = await evaluateAndQueueMergeForReadyTicket({
      taskId: t2.taskId,
      pullRequestStates: gw2,
      now: () => LATER,
    })
    expect(busyEval.ok).toBe(true)
    if (busyEval.ok) {
      expect(busyEval.value[0]?.outcome).toBe('SKIPPED')
      expect(busyEval.value[0]?.reasons).toContain('MERGE_QUEUE_BUSY')
    }
    const t2RowAfterSkip = await getManagedTicketTask(t2.taskId)
    expect(t2RowAfterSkip?.status).toBe('PR_READY')

    // 跨仓库/独立基线分支 (repoB, release/1.0) 不受 (repoA, main) 占用影响，可并发入队
    const chkB = await observeThenEvaluateDelivery(
      {
        checks: gwB,

        now: () => '2026-11-11T00:01:30.000Z',
      },
      { pullRequestStates: gwB },
    )
    expect(chkB.ok && chkB.value?.status).toBe('READY')
    const slotB = await getActiveMergeQueueSlot(
      repoB.repoId,
      'release/1.0',
      '2026-11-11T00:01:30.000Z',
    )
    expect(slotB?.holder_task_id).toBe(tB.taskId)

    // 验证显式过期租约可由下一个竞争者接管
    const head2 = await asOwner((c) =>
      c.query<{ head_sha: string }>(
        `SELECT head_sha FROM managed_check_target WHERE task_id=$1 ORDER BY created_at DESC LIMIT 1`,
        [t2.taskId],
      ),
    )
    const takeover = await asRole('keel_control', (c) =>
      acquireMergeQueueSlotInTx(c, {
        repoId: repoA.repoId,
        baseBranch: 'main',
        holderTaskId: t2.taskId,
        holderHeadSha: String(head2.rows[0]?.head_sha),
        leaseSeconds: 60,
        now: '2026-11-11T00:10:00.000Z',
      }),
    )
    expect(takeover.acquired).toBe(true)

    // 释放槽位还原给 t1 再由 Gateway 完成 merge 后，slot 自动释放
    await asRole('keel_control', (c) =>
      releaseMergeQueueSlotInTx(c, { repoId: repoA.repoId, baseBranch: 'main' }),
    )
    await asRole('keel_control', (c) =>
      acquireMergeQueueSlotInTx(c, {
        repoId: repoA.repoId,
        baseBranch: 'main',
        holderTaskId: t1.taskId,
        holderHeadSha: gw1.headSha,
        now: LATER,
      }),
    )
    const mergeRun = await runActionGatewayOnce({
      push: new GitCliPushGateway(),
      pullRequests: gw1,
      pullRequestStates: gw1,
      pullRequestMerge: gw1,
      now: () => LATER,
    })
    expect(mergeRun.ok).toBe(true)
    expect(await getActiveMergeQueueSlot(repoA.repoId, 'main', LATER)).toBeNull()
  })

  it('merge_pr 执行前检测远端 baseSha 漂移即转入本地同步而非盲目合并', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-396-basesha-'))
    tempDirs.push(dir)
    const repo = await createRepoFixture({ baseDir: dir, defaultBranch: 'main', suffix: 'drift' })
    const gw = new StubPrFullGateway(401)
    gw.baseSha = repo.initialBaseSha

    const t = await driveTicketToPrReady({
      baseDir: dir,
      repo,
      ticketFile: 'src/feat.ts',
      ticketContent: 'export const feat = 1\n',
      gateway: gw,
      ticketTitle: 'Base drift guard PR',
    })

    // 外部 actor 推进 main 到 newBaseSha，但 PR 的 mergeableState 仍报告 clean
    const ext = join(dir, 'ext-main')
    await run('git', ['clone', '--no-local', repo.remote, ext])
    await git(ext, 'config', 'user.name', 'Ext')
    await git(ext, 'config', 'user.email', 'ext@example.test')
    await writeFile(join(ext, 'src', 'ext.ts'), 'export const ext = true\n')
    await git(ext, 'add', '-A')
    await git(ext, 'commit', '-m', 'ext commit on main')
    await git(ext, 'push', 'origin', 'main')
    const newBaseSha = await git(ext, 'rev-parse', 'HEAD')

    gw.baseSha = newBaseSha
    gw.mergeableState = 'clean'

    const res = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: gw,
      pullRequestStates: gw,
      pullRequestMerge: gw,
      now: () => '2026-11-11T00:02:00.000Z',
    })
    expect(res.ok).toBe(true)
    expect(gw.mergeCalls).toHaveLength(0)

    const after = await getManagedTicketTask(t.taskId)
    expect(after?.status).toBe('READY')
    expect(after?.current_stage).toBe('verify')
    expect(
      await getActiveMergeQueueSlot(repo.repoId, 'main', '2026-11-11T00:02:00.000Z'),
    ).toBeNull()
  })

  it.each([
    {
      arm: '同基线重复',
      seen: true,
      count: 1,
      high: false,
      expected: 'ManagedMergeSyncOscillationBlocked',
    },
    { arm: '真实前移', seen: false, count: 1, high: false, expected: 'ManagedMergeBranchSynced' },
    {
      arm: '保守超过机械计数',
      seen: false,
      count: MANAGED_PURE_BASE_SYNC_LIMIT,
      high: false,
      expected: 'ManagedMergeSyncLimitExceeded',
    },
    {
      arm: '授权高自治同样计数',
      seen: false,
      count: MANAGED_PURE_BASE_SYNC_LIMIT,
      high: true,
      expected: 'ManagedMergeBranchSynced',
    },
  ])(
    '#589 真实 Git 基线变化分离重复、计数和合法续进：$arm',
    async ({ seen, count, high, expected }) => {
      const dir = await mkdtemp(join(tmpdir(), 'keel-589-merge-base-'))
      tempDirs.push(dir)
      const repo = await createRepoFixture({ baseDir: dir })
      if (high) {
        await asOwner((c) =>
          c.query("UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1", [repo.repoId]),
        )
      }
      const gateway = new StubPrFullGateway(589)
      gateway.baseSha = repo.initialBaseSha
      const task = await driveTicketToPrReady({
        baseDir: dir,
        repo,
        ticketFile: 'src/isolated-feature.ts',
        ticketContent: 'export const fixtureFlag = true\n',
        gateway,
        ticketTitle: 'Independent base witness',
      })
      expect((await getActiveMergeQueueSlot(repo.repoId, 'main', LATER))?.holder_task_id).toBe(
        task.taskId,
      )
      const advanceBase = async (step: number) => {
        await writeFile(
          join(repo.root, 'src', 'isolated-base.ts'),
          `export const fixtureBase = ${step}\n`,
        )
        await git(repo.root, 'add', 'src/isolated-base.ts')
        await git(repo.root, 'commit', '-m', `advance baseline ${step}`)
        await git(repo.root, 'push', 'origin', 'main')
        return git(repo.root, 'rev-parse', 'HEAD')
      }
      const newBase = await advanceBase(1)
      expect(newBase).not.toBe(repo.initialBaseSha)
      gateway.baseSha = newBase
      // 只供夹具注入历史计数；实际新 SHA、合并到本地、授权、槽和结算走真实路径。
      await asOwner((c) =>
        c.query(
          "UPDATE managed_ticket_task SET handoff=handoff || jsonb_build_object('merge_sync',$2::jsonb) WHERE id=$1",
          [
            task.taskId,
            JSON.stringify({
              count,
              pure_base_sync_count: count,
              conflict_sync_count: 0,
              seen_base_shas: [seen ? newBase : repo.initialBaseSha],
            }),
          ],
        ),
      )
      const tickAt = '2026-11-11T00:02:00.000Z'
      const attempt = await runActionGatewayOnce({
        push: new GitCliPushGateway(null),
        pullRequests: gateway,
        pullRequestStates: gateway,
        pullRequestMerge: gateway,
        now: () => tickAt,
      })
      expect(attempt).toMatchObject({ ok: true, value: { taskId: task.taskId, status: 'FAILED' } })
      expect(gateway.mergeCalls).toHaveLength(0)
      expect(await getActiveMergeQueueSlot(repo.repoId, 'main', tickAt)).toBeNull()
      const outcome = await getManagedTicketTask(task.taskId)
      if (outcome === null) throw new Error('夹具缺少任务')
      expect(await git(outcome.worktree_path, 'merge-base', newBase, 'HEAD')).toBe(newBase)
      const proof = await asOwner(async (c) => ({
        receipts: (
          await c.query<{ type: string }>(
            `SELECT type FROM managed_ticket_event WHERE task_id=$1 AND type IN ('ManagedMergeSyncOscillationBlocked','ManagedMergeSyncLimitExceeded','ManagedMergeBranchSynced')`,
            [task.taskId],
          )
        ).rows,
        action: (
          await c.query<{ action_state: string; permit_state: string }>(
            `SELECT o.status AS action_state,p.status AS permit_state FROM managed_action_outbox o
         JOIN managed_action_intent i ON i.id=o.action_intent_id JOIN managed_execution_permit p ON p.id=o.permit_id
         WHERE i.task_id=$1 AND i.action='merge_pr'`,
            [task.taskId],
          )
        ).rows,
      }))
      expect(proof.receipts).toEqual([{ type: expected }])
      expect(proof.action).toEqual([{ action_state: 'FAILED', permit_state: 'REVOKED' }])
      if (expected === 'ManagedMergeBranchSynced') {
        expect(outcome).toMatchObject({
          status: 'READY',
          current_stage: 'verify',
          last_error: null,
        })
      } else {
        expect(outcome.status).toBe('PAUSED')
        expect(outcome.last_error).toContain(
          expected === 'ManagedMergeSyncLimitExceeded'
            ? 'MERGE_SYNC_LIMIT:'
            : 'MERGE_SYNC_OSCILLATION:',
        )
        if (expected === 'ManagedMergeSyncOscillationBlocked') {
          gateway.baseSha = await advanceBase(2)
          const wake = await tickTianwenSupervisor(
            {
              now: () => '2026-11-11T00:12:00.000Z',
              pullRequestStates: gateway,
            },
            { taskId: task.taskId },
          )
          expect(wake).toMatchObject({
            ok: true,
            value: {
              kind: 'deterministic_recovery',
              taskId: task.taskId,
              action: 'resume_merge_sync_new_base',
              status: 'READY',
            },
          })
          const woken = await getManagedTicketTask(task.taskId)
          expect(woken).toMatchObject({
            status: 'READY',
            current_stage: 'verify',
            last_error: null,
          })
        } else {
          gateway.baseSha = await advanceBase(2)
          const reads = vi.spyOn(gateway, 'getPullRequest')
          const revisit = await tickTianwenSupervisor(
            {
              now: () => '2026-11-11T00:12:00.000Z',
              pullRequestStates: gateway,
            },
            { taskId: task.taskId },
          )
          expect(revisit).toMatchObject({ ok: true, value: null })
          expect(reads).not.toHaveBeenCalled()
          expect((await getManagedTicketTask(task.taskId))?.status).toBe('PAUSED')
        }
      }
    },
  )

  it.each(['读取恢复', '读取仍失败', '本地改动', '同仓槽忙'] as const)(
    '#589 滞留 PR_READY 复评区分入队、真实错误和忙碌跳过（%s）',
    async (condition) => {
      const dir = await mkdtemp(join(tmpdir(), 'keel-589-stalled-pr-'))
      tempDirs.push(dir)
      const repo = await createRepoFixture({ baseDir: dir })
      const gateway = new StubPrFullGateway(589)
      gateway.baseSha = repo.initialBaseSha
      const list = vi.spyOn(gateway, 'listPullRequestFiles')
      list.mockResolvedValueOnce(
        err(makeError('HARNESS_UNAVAILABLE', '隔离模拟文件清单读取不可用')),
      )
      const task = await driveTicketToPrReady({
        baseDir: dir,
        repo,
        ticketFile: 'src/fixture-stalled.ts',
        ticketContent: 'export const stalledWitness = true\n',
        gateway,
        ticketTitle: 'Stalled candidate witness',
      })
      expect(list).toHaveBeenCalledOnce()
      const prior = await getManagedTicketTask(task.taskId)
      if (prior === null) throw new Error('夹具缺少任务')
      expect(prior.status).toBe('PR_READY')
      expect(await getActiveMergeQueueSlot(repo.repoId, 'main', LATER)).toBeNull()
      const stagedAt = '2026-11-11T00:10:00.000Z'
      const next = '2026-11-11T00:12:00.000Z'
      let holderTaskId: string | undefined
      if (condition === '读取仍失败') {
        list.mockResolvedValueOnce(
          err(makeError('HARNESS_UNAVAILABLE', '隔离模拟文件清单尚未恢复')),
        )
      }
      const workInProgress = join(prior.worktree_path, 'isolated-review-wip.txt')
      if (condition === '本地改动') await writeFile(workInProgress, 'keep local WIP\n')
      if (condition === '同仓槽忙') {
        const siblingGateway = new StubPrFullGateway(590)
        siblingGateway.baseSha = repo.initialBaseSha
        const sibling = await driveTicketToPrReady({
          baseDir: dir,
          repo,
          ticketFile: 'src/fixture-sibling.ts',
          ticketContent: 'export const siblingWitness = true\n',
          gateway: siblingGateway,
          ticketTitle: 'Healthy merge queue holder',
          skipChecks: true,
          actionNow: stagedAt,
        })
        holderTaskId = sibling.taskId
        const passed = await observeThenEvaluateDelivery(
          {
            checks: siblingGateway,

            now: () => stagedAt,
          },
          { pullRequestStates: siblingGateway },
        )
        expect(passed).toMatchObject({
          ok: true,
          value: { taskId: sibling.taskId, status: 'READY' },
        })
        expect((await getActiveMergeQueueSlot(repo.repoId, 'main', next))?.holder_task_id).toBe(
          holderTaskId,
        )
      }
      const result = await tickTianwenSupervisor(
        { now: () => next, pullRequestStates: gateway },
        { taskId: task.taskId },
      )
      if (!result.ok) throw result.error
      const after = await getManagedTicketTask(task.taskId)
      expect(gateway.mergeCalls).toHaveLength(0)
      if (condition === '读取恢复') {
        expect(result.value).toMatchObject({
          action: 'evaluate_stalled_pr_ready',
          status: 'MERGING',
        })
        expect(after?.status).toBe('MERGING')
        expect((await getActiveMergeQueueSlot(repo.repoId, 'main', next))?.holder_task_id).toBe(
          task.taskId,
        )
      } else if (condition === '同仓槽忙') {
        expect(result.value).toBeNull()
        expect(after?.status).toBe('PR_READY')
        expect((await getActiveMergeQueueSlot(repo.repoId, 'main', next))?.holder_task_id).toBe(
          holderTaskId,
        )
      } else {
        expect(result.value).toMatchObject({ action: 'pause_blocked_pr_ready', status: 'PAUSED' })
        expect(after?.last_error).toContain('PR_READY_STALLED: ')
        expect(after?.last_error).toContain(
          condition === '本地改动' ? 'worktree 不干净' : '文件清单尚未恢复',
        )
        if (condition === '本地改动')
          expect(await readFile(workInProgress, 'utf8')).toBe('keep local WIP\n')
        expect(await getActiveMergeQueueSlot(repo.repoId, 'main', next)).toBeNull()
        if (condition === '读取仍失败') {
          const read = vi.spyOn(gateway, 'getPullRequest')
          const beforeCooldown = await tickTianwenSupervisor(
            {
              now: () => '2026-11-11T00:12:30.000Z',
              pullRequestStates: gateway,
            },
            { taskId: task.taskId },
          )
          expect(beforeCooldown).toMatchObject({ ok: true, value: null })
          expect(read).not.toHaveBeenCalled()
          expect((await getManagedTicketTask(task.taskId))?.status).toBe('PAUSED')

          // 到期后，由于 listPullRequestFiles 已恢复且授权与干净现场有效，监督器重签 check permit 并推进 MERGING
          const recovered = await tickTianwenSupervisor(
            {
              now: () => '2026-11-11T00:13:00.000Z',
              pullRequestStates: gateway,
            },
            { taskId: task.taskId },
          )
          expect(recovered).toMatchObject({
            ok: true,
            value: {
              action: 'recheck_stalled_pr_ready',
              status: 'MERGING',
            },
          })
          expect(read).toHaveBeenCalledTimes(2)
          expect((await getManagedTicketTask(task.taskId))?.status).toBe('MERGING')
          expect(
            (await getActiveMergeQueueSlot(repo.repoId, 'main', '2026-11-11T00:13:00.000Z'))
              ?.holder_task_id,
          ).toBe(task.taskId)
        }
      }
    },
  )

  it('纯机械 base 同步与冲突同步预算分离、三态分类与 infra_backoff.retry_after 生效', async () => {
    expect(
      classifyMergeConflict({
        errorKind: 'PERMISSION_DENIED',
        errorDetail: 'Protected branch rule requires review',
      }),
    ).toBe('protected_or_unknown')
    expect(classifyMergeConflict({ mergeStatus: 'conflict', conflictFiles: ['a.ts'] })).toBe(
      'semantic_conflict',
    )
    expect(classifyMergeConflict({ mergeStatus: 'synced' })).toBe('mechanical_pure_base')

    const dir = await mkdtemp(join(tmpdir(), 'keel-396-budget-'))
    tempDirs.push(dir)
    const repo = await createRepoFixture({ baseDir: dir, defaultBranch: 'main', suffix: 'budget' })
    const gw = new StubPrFullGateway(501)
    gw.baseSha = repo.initialBaseSha

    const t = await driveTicketToPrReady({
      baseDir: dir,
      repo,
      ticketFile: 'src/budget.ts',
      ticketContent: 'export const b = 1\n',
      gateway: gw,
      ticketTitle: 'Budget separation test',
    })

    const acquireMergeClaimForTask = async (stepNow: string) => {
      const claim = await claimActionOutbox(stepNow)
      if (
        claim === null ||
        claim.intent.task_id !== t.taskId ||
        claim.intent.action !== 'merge_pr'
      ) {
        throw new Error(`expected merge_pr claim for ${t.taskId}, got ${claim?.intent.action}`)
      }
      const auth = authorizeAction(
        {
          project_id: repo.repoId,
          action: 'merge_pr',
          environment: 'production',
          reversibility: 'partially_reversible',
          affected_resources: [repo.remoteUrl, 'base:main'],
          attempts: 0,
          usage: { tokens: 0, cost_usd: 0 },
          available_evidence: ['diff', 'verify', 'review', 'checks'],
          now: stepNow,
        },
        [repo.policy],
      )
      if (!auth.ok) throw new Error(auth.reason)
      const permit = await issuePermit(claim, auth, stepNow)
      const exec = await markActionExecuting(claim, permit, stepNow, 'legacy_direct')
      if (!exec.ok) throw new Error(exec.error.detail)
      return { claim, permit }
    }

    // 连续 > 2 次（如 4 次）纯机械 base sync 均允许放行，不触发 PAUSED
    for (let i = 1; i <= 4; i++) {
      const syncNow = `2026-11-11T00:0${i}:00.000Z`
      const { claim, permit } = await acquireMergeClaimForTask(syncNow)
      const res = await resetTaskForMergeBranchSync(
        claim,
        permit,
        { status: 'synced', baseSha: `${i}`.repeat(40), headSha: `${i + 1}`.repeat(40) },
        syncNow,
      )
      expect(res.ok && res.value.status).toBe('READY')

      if (i < 4) {
        await asRole('keel_control', async (c) => {
          await c.query(`UPDATE managed_ticket_task SET status='PR_READY' WHERE id=$1`, [t.taskId])
          await enqueueMergeActionIntent(c, {
            task_id: t.taskId,
            project_id: repo.repoId,
            repo_id: repo.repoId,
            remote_url: repo.remoteUrl,
            base_branch: 'main',
            head_branch: gw.headBranch,
            head_sha: `${i + 1}`.repeat(40),
            diff_digest: 'd'.repeat(64),
            environment: 'production',
            reversibility: 'partially_reversible',
            affected_resources: [repo.remoteUrl, 'base:main'],
            pr_title: 'next',
            pr_body: 'next',
            pr_number: 501,
            merge_method: 'squash',
            delete_branch: true,
            review_evidence_digest: 'e'.repeat(64),
            check_evidence_digest: 'f'.repeat(64),
            created_at: `2026-11-11T00:0${i}:10.000Z`,
          })
        })
      }
    }

    const afterPureSyncs = await getManagedTicketTask(t.taskId)
    const mergeSync = (afterPureSyncs?.handoff as { merge_sync?: Record<string, unknown> })
      ?.merge_sync
    expect(mergeSync?.pure_base_sync_count).toBe(4)
    expect(mergeSync?.conflict_sync_count).toBe(0)
    expect(MANAGED_PURE_BASE_SYNC_LIMIT).toBe(8)
    expect(MANAGED_MERGE_CONFLICT_SYNC_LIMIT).toBe(2)

    // 再来 3 次真实冲突同步，第 3 次（> 2）必须触发 PAUSED
    for (let cRound = 1; cRound <= 3; cRound++) {
      await asRole('keel_control', async (c) => {
        await c.query(`UPDATE managed_ticket_task SET status='PR_READY' WHERE id=$1`, [t.taskId])
        await enqueueMergeActionIntent(c, {
          task_id: t.taskId,
          project_id: repo.repoId,
          repo_id: repo.repoId,
          remote_url: repo.remoteUrl,
          base_branch: 'main',
          head_branch: gw.headBranch,
          head_sha: `c${cRound}`.padEnd(40, '0'),
          diff_digest: 'd'.repeat(64),
          environment: 'production',
          reversibility: 'partially_reversible',
          affected_resources: [repo.remoteUrl, 'base:main'],
          pr_title: 'conflict',
          pr_body: 'conflict',
          pr_number: 501,
          merge_method: 'squash',
          delete_branch: true,
          review_evidence_digest: 'e'.repeat(64),
          check_evidence_digest: 'f'.repeat(64),
          created_at: `2026-11-11T00:2${cRound}:00.000Z`,
        })
      })
      const stepNow = `2026-11-11T00:2${cRound}:30.000Z`
      const { claim, permit } = await acquireMergeClaimForTask(stepNow)
      const conflictRes = await resetTaskForMergeBranchSync(
        claim,
        permit,
        { status: 'conflict', baseSha: 'b'.repeat(40), conflictFiles: ['src/budget.ts'] },
        stepNow,
      )
      expect(conflictRes.ok && conflictRes.value.status).toBe(cRound <= 2 ? 'READY' : 'PAUSED')
    }

    // 验证 ticket-store claimManagedTicketTask 真实执行 infra_backoff.retry_after 退避
    const futureRetryAfter = new Date(Date.now() + 600_000).toISOString()
    await asRole('keel_control', (c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET status='READY', lease_token=NULL, lease_until=NULL,
             handoff = COALESCE(handoff,'{}'::jsonb) || $2::jsonb
         WHERE id=$1`,
        [
          t.taskId,
          JSON.stringify({ infra_backoff: { seconds: 600, retry_after: futureRetryAfter } }),
        ],
      ),
    )
    const blockedByBackoff = await claimManagedTicketTask(NOW)
    expect(blockedByBackoff).toBeNull()
  })

  it('high_autonomy 下主干持续前移时纯同步(>8)与不同基线冲突同步(>2)均放行，同一基线重复冲突拦截震荡 (#507)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-507-ha-sync-'))
    tempDirs.push(dir)
    const repo = await createRepoFixture({ baseDir: dir, defaultBranch: 'main', suffix: 'ha-sync' })
    await asOwner((c) =>
      c.query(`UPDATE repo SET autonomy_preset='high_autonomy' WHERE id=$1`, [repo.repoId]),
    )
    const gw = new StubPrFullGateway(601)
    gw.baseSha = repo.initialBaseSha

    const t = await driveTicketToPrReady({
      baseDir: dir,
      repo,
      ticketFile: 'src/ha-sync.ts',
      ticketContent: 'export const s = 1\n',
      gateway: gw,
      ticketTitle: 'High autonomy base sync beyond 8/2',
    })

    const enqueueAndAcquireMerge = async (stepNow: string, headSha: string) => {
      const existing = await claimActionOutbox(stepNow)
      let claim = existing
      if (
        claim === null ||
        claim.intent.task_id !== t.taskId ||
        claim.intent.action !== 'merge_pr'
      ) {
        await asRole('keel_control', async (c) => {
          await c.query(`UPDATE managed_ticket_task SET status='PR_READY' WHERE id=$1`, [t.taskId])
          await enqueueMergeActionIntent(c, {
            task_id: t.taskId,
            project_id: repo.repoId,
            repo_id: repo.repoId,
            remote_url: repo.remoteUrl,
            base_branch: 'main',
            head_branch: gw.headBranch,
            head_sha: headSha,
            diff_digest: 'd'.repeat(64),
            environment: 'production',
            reversibility: 'partially_reversible',
            affected_resources: [repo.remoteUrl, 'base:main'],
            pr_title: 'ha sync',
            pr_body: 'ha sync',
            pr_number: 601,
            merge_method: 'squash',
            delete_branch: true,
            review_evidence_digest: 'e'.repeat(64),
            check_evidence_digest: 'f'.repeat(64),
            created_at: stepNow,
          })
        })
        claim = await claimActionOutbox(stepNow)
      }
      if (claim === null) throw new Error('missing merge_pr claim')
      const auth = authorizeAction(
        {
          project_id: repo.repoId,
          action: 'merge_pr',
          environment: 'production',
          reversibility: 'partially_reversible',
          affected_resources: [repo.remoteUrl, 'base:main'],
          attempts: 0,
          usage: { tokens: 0, cost_usd: 0 },
          available_evidence: ['diff', 'verify', 'review', 'checks'],
          now: stepNow,
        },
        [repo.policy],
      )
      if (!auth.ok) throw new Error(auth.reason)
      const permit = await issuePermit(claim, auth, stepNow)
      const exec = await markActionExecuting(claim, permit, stepNow, 'legacy_direct')
      if (!exec.ok) throw new Error(exec.error.detail)
      return { claim, permit }
    }

    // 1. 连续 9 次（> MANAGED_PURE_BASE_SYNC_LIMIT=8）不同新 baseSha 纯基线同步均放行 READY
    for (let i = 1; i <= 9; i += 1) {
      const stepNow = `2026-11-11T01:${String(i).padStart(2, '0')}:00.000Z`
      const headSha = `a${String(i).padStart(39, '0')}`
      const baseSha = `b${String(i).padStart(39, '0')}`
      const nextHeadSha = `c${String(i).padStart(39, '0')}`
      const { claim, permit } = await enqueueAndAcquireMerge(stepNow, headSha)
      const res = await resetTaskForMergeBranchSync(
        claim,
        permit,
        { status: 'synced', baseSha, headSha: nextHeadSha },
        stepNow,
      )
      expect(res.ok && res.value.status).toBe('READY')
    }

    // 2. 连续 3 次（> MANAGED_MERGE_CONFLICT_SYNC_LIMIT=2）不同新 baseSha 冲突同步均放行 READY
    for (let cRound = 1; cRound <= 3; cRound += 1) {
      const stepNow = `2026-11-11T02:0${cRound}:00.000Z`
      const { claim, permit } = await enqueueAndAcquireMerge(stepNow, `d${cRound}`.padEnd(40, '0'))
      const res = await resetTaskForMergeBranchSync(
        claim,
        permit,
        {
          status: 'conflict',
          baseSha: `e${cRound}`.padEnd(40, '0'),
          conflictFiles: [`src/file-${cRound}.ts`],
        },
        stepNow,
      )
      expect(res.ok && res.value.status).toBe('READY')
    }

    // 3. 负例：在同一已冲突过的 baseSha 再次触发 conflict 必须被 MERGE_SYNC_OSCILLATION 阻断
    const oscNow = '2026-11-11T02:10:00.000Z'
    const { claim: oscClaim, permit: oscPermit } = await enqueueAndAcquireMerge(
      oscNow,
      'd4'.padEnd(40, '0'),
    )
    const oscRes = await resetTaskForMergeBranchSync(
      oscClaim,
      oscPermit,
      {
        status: 'conflict',
        baseSha: 'e1'.padEnd(40, '0'),
        conflictFiles: ['src/file-1.ts'],
      },
      oscNow,
    )
    expect(oscRes.ok && oscRes.value.status).toBe('PAUSED')
    const pausedTask = await getManagedTicketTask(t.taskId)
    expect(pausedTask?.last_error).toContain('MERGE_SYNC_OSCILLATION')
  })

  it.each(['same_base_cooldown', 'revoked_authority', 'missing_check_proof'] as const)(
    '#590 SR-007 负向护栏：MERGE_SYNC_OSCILLATION 在 %s 下保持 PAUSED 绝不伪造续进',
    async (guardMode) => {
      const dir = await mkdtemp(join(tmpdir(), 'keel-590-sync-wake-guard-'))
      tempDirs.push(dir)
      const repo = await createRepoFixture({ baseDir: dir })
      const gateway = new StubPrFullGateway(590)
      gateway.baseSha = repo.initialBaseSha
      const task = await driveTicketToPrReady({
        baseDir: dir,
        repo,
        ticketFile: 'src/sync-guard.ts',
        ticketContent: 'export const syncGuard = 1\n',
        gateway,
        ticketTitle: 'Sync wake negative guard',
      })
      const advanceBase = async (step: number) => {
        await writeFile(
          join(repo.root, 'src', 'sync-guard-base.ts'),
          `export const guardBase = ${step}\n`,
        )
        await git(repo.root, 'add', 'src/sync-guard-base.ts')
        await git(repo.root, 'commit', '-m', `advance guard base ${step}`)
        await git(repo.root, 'push', 'origin', 'main')
        return git(repo.root, 'rev-parse', 'HEAD')
      }
      const seenBase = await advanceBase(1)
      gateway.baseSha = seenBase
      await asOwner((c) =>
        c.query(
          "UPDATE managed_ticket_task SET handoff=handoff || jsonb_build_object('merge_sync',$2::jsonb) WHERE id=$1",
          [
            task.taskId,
            JSON.stringify({
              count: 1,
              pure_base_sync_count: 1,
              conflict_sync_count: 0,
              seen_base_shas: [seenBase],
            }),
          ],
        ),
      )
      const firstTick = '2026-11-11T00:02:00.000Z'
      const blocked = await runActionGatewayOnce({
        push: new GitCliPushGateway(null),
        pullRequests: gateway,
        pullRequestStates: gateway,
        pullRequestMerge: gateway,
        now: () => firstTick,
      })
      expect(blocked).toMatchObject({ ok: true, value: { status: 'FAILED' } })
      expect((await getManagedTicketTask(task.taskId))?.status).toBe('PAUSED')

      if (guardMode === 'revoked_authority') {
        gateway.baseSha = await advanceBase(2)
        await asOwner((c) =>
          c.query('UPDATE repo SET authorization_epoch = authorization_epoch + 1 WHERE id=$1', [
            repo.repoId,
          ]),
        )
      } else if (guardMode === 'missing_check_proof') {
        gateway.baseSha = await advanceBase(2)
        // 远端 head 已前进且无对应 READY check_target，禁止凭空唤醒
        gateway.headSha = '9'.repeat(40)
      }

      const reads = vi.spyOn(gateway, 'getPullRequest')
      const revisit1 = await tickTianwenSupervisor(
        {
          now: () => '2026-11-11T00:12:00.000Z',
          pullRequestStates: gateway,
        },
        { taskId: task.taskId },
      )
      expect(revisit1).toMatchObject({ ok: true, value: null })
      expect((await getManagedTicketTask(task.taskId))?.status).toBe('PAUSED')

      if (guardMode === 'same_base_cooldown') {
        // 冷却窗口内即使注入真实 decide（如 keel serve 常驻监督），也不得重复只读或跌穿调用模型升人工
        reads.mockClear()
        const decide = vi.fn(async () => {
          throw new Error('冷却窗口内不应调用天问模型诊断')
        })
        const revisit2 = await tickTianwenSupervisor(
          {
            now: () => '2026-11-11T00:12:20.000Z',
            pullRequestStates: gateway,
            decide,
          },
          { taskId: task.taskId },
        )
        expect(revisit2).toMatchObject({ ok: true, value: null })
        expect(reads).not.toHaveBeenCalled()
        expect(decide).not.toHaveBeenCalled()
        expect((await getManagedTicketTask(task.taskId))?.status).toBe('PAUSED')
      }
    },
  )

  it('统一技术冷却策略按错误前缀严格绑定，PR_READY_STALLED 冷却期注入 decide 也不误调模型或升人工，到期恢复并忽略过期残留字段', async () => {
    const now = '2026-11-11T00:12:30.000Z'
    const future = '2026-11-11T00:13:00.000Z'
    const past = '2026-11-11T00:12:00.000Z'
    // 纯策略边界：前缀匹配 + 未来时间才生效；历史残留字段不屏蔽其他新故障
    expect(
      hasFutureTechnicalPauseCooldown(
        { pr_ready_stalled: { next_retry_at: future } },
        'PR_READY_STALLED: transient read error',
        now,
      ),
    ).toBe(true)
    expect(
      hasFutureTechnicalPauseCooldown(
        { pr_ready_stalled: { next_retry_at: future } },
        'EXECUTION_ERROR: unrelated failure',
        now,
      ),
    ).toBe(false)
    expect(
      hasFutureTechnicalPauseCooldown(
        { pr_ready_stalled: { next_retry_at: past } },
        'PR_READY_STALLED: expired cooldown',
        now,
      ),
    ).toBe(false)
    expect(
      hasFutureTechnicalPauseCooldown(
        { merge_sync_recovery: { next_check_at: future } },
        'MERGE_SYNC_OSCILLATION: repeated base',
        now,
      ),
    ).toBe(true)
    expect(
      hasFutureTechnicalPauseCooldown(
        { merge_sync_recovery: { next_check_at: future } },
        'ACTION_FAILED: unrelated error',
        now,
      ),
    ).toBe(false)

    const dir = await mkdtemp(join(tmpdir(), 'keel-resilience-pr-ready-cooldown-'))
    tempDirs.push(dir)
    const repo = await createRepoFixture({ baseDir: dir })
    const gateway = new StubPrFullGateway(655)
    gateway.baseSha = repo.initialBaseSha
    const list = vi.spyOn(gateway, 'listPullRequestFiles')
    list
      .mockResolvedValueOnce(err(makeError('HARNESS_UNAVAILABLE', '初次文件清单暂不可用')))
      .mockResolvedValueOnce(err(makeError('HARNESS_UNAVAILABLE', '复核文件清单仍暂不可用')))

    const task = await driveTicketToPrReady({
      baseDir: dir,
      repo,
      ticketFile: 'src/pr-ready-cooldown.ts',
      ticketContent: 'export const cooldownGuard = 1\n',
      gateway,
      ticketTitle: 'PR_READY_STALLED cooldown guard with decide',
    })
    const decide = vi.fn(async () => {
      throw new Error('冷却窗口内不应调用天问模型或建人工请求')
    })

    // 1. 超宽限复核失败 -> 进入 PAUSED (PR_READY_STALLED) 并写入 +60s 冷却
    const paused = await tickTianwenSupervisor(
      { now: () => '2026-11-11T00:12:00.000Z', pullRequestStates: gateway, decide },
      { taskId: task.taskId },
    )
    expect(paused).toMatchObject({
      ok: true,
      value: { action: 'pause_blocked_pr_ready', status: 'PAUSED' },
    })
    expect(decide).not.toHaveBeenCalled()

    // 2. 冷却期内（+30s）即使注入真实 decide 且不带 taskId 走全局 SQL 扫描，也不误唤模型、不升 WAITING_HUMAN
    const reads = vi.spyOn(gateway, 'getPullRequest')
    const duringCooldown = await tickTianwenSupervisor({
      now: () => '2026-11-11T00:12:30.000Z',
      pullRequestStates: gateway,
      decide,
    })
    expect(duringCooldown).toMatchObject({ ok: true, value: null })
    expect(decide).not.toHaveBeenCalled()
    expect(reads).not.toHaveBeenCalled()
    expect((await getManagedTicketTask(task.taskId))?.status).toBe('PAUSED')

    // 3. 冷却到期（+60s）且远端恢复 -> 确定性恢复至 MERGING，全程 0 次模型调用
    const recovered = await tickTianwenSupervisor({
      now: () => '2026-11-11T00:13:00.000Z',
      pullRequestStates: gateway,
      decide,
    })
    expect(recovered).toMatchObject({
      ok: true,
      value: { action: 'recheck_stalled_pr_ready', status: 'MERGING' },
    })
    expect(decide).not.toHaveBeenCalled()
    expect((await getManagedTicketTask(task.taskId))?.status).toBe('MERGING')
  })

  it('批量 delivery 隔离单仓/单任务故障不饿死其他健康 PR_READY 与红线降级，单任务调用与全批失败保持报错可见性', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-resilience-batch-delivery-'))
    tempDirs.push(dir)
    const badRepo = await createRepoFixture({ baseDir: join(dir, 'bad') })
    const goodRepo = await createRepoFixture({ baseDir: join(dir, 'good') })
    const redlineRepo = await createRepoFixture({ baseDir: join(dir, 'redline') })
    const badGw = new StubPrFullGateway(701)
    badGw.baseSha = badRepo.initialBaseSha
    const goodGw = new StubPrFullGateway(702)
    goodGw.baseSha = goodRepo.initialBaseSha
    const redlineGw = new StubPrFullGateway(703)
    redlineGw.baseSha = redlineRepo.initialBaseSha

    // 1) Repo A：最旧的 PR_READY 任务，仅通过 check gateway 不提前入队合并，确保排在批量 delivery 最前
    const badTask = await driveTicketToPrReady({
      baseDir: join(dir, 'bad'),
      repo: badRepo,
      ticketFile: 'src/bad-delivery.ts',
      ticketContent: 'export const badDelivery = 1\n',
      gateway: badGw,
      ticketTitle: 'Older failing repo candidate',
      skipChecks: true,
      actionNow: '2026-11-11T00:00:30.000Z',
    })
    expect(
      await runCheckGatewayOnce({ checks: badGw, now: () => '2026-11-11T00:01:00.000Z' }),
    ).toMatchObject({ ok: true, value: { taskId: badTask.taskId, status: 'READY' } })

    // 2) Repo B：较新的健康 PR_READY 任务（应直接进入 MERGING）
    const goodTask = await driveTicketToPrReady({
      baseDir: join(dir, 'good'),
      repo: goodRepo,
      ticketFile: 'src/good-delivery.ts',
      ticketContent: 'export const goodDelivery = 1\n',
      gateway: goodGw,
      ticketTitle: 'Healthy repo candidate',
      skipChecks: true,
      actionNow: '2026-11-11T00:01:10.000Z',
    })
    expect(
      await runCheckGatewayOnce({ checks: goodGw, now: () => '2026-11-11T00:02:00.000Z' }),
    ).toMatchObject({ ok: true, value: { taskId: goodTask.taskId, status: 'READY' } })

    // 3) Repo C：命中受保护红线路径的 PR_READY 任务（必须继续降级 WAITING_HUMAN，不可绕过红线）
    const redlineTask = await driveTicketToPrReady({
      baseDir: join(dir, 'redline'),
      repo: redlineRepo,
      ticketFile: 'src/redline-delivery.ts',
      ticketContent: 'export const redlineDelivery = 1\n',
      gateway: redlineGw,
      ticketTitle: 'Redline repo candidate',
      skipChecks: true,
      actionNow: '2026-11-11T00:01:20.000Z',
    })
    expect(
      await runCheckGatewayOnce({ checks: redlineGw, now: () => '2026-11-11T00:03:00.000Z' }),
    ).toMatchObject({ ok: true, value: { taskId: redlineTask.taskId, status: 'READY' } })

    const combinedStates: PullRequestStateGateway = {
      getPullRequest: async (input) => {
        if (input.repoId === badRepo.repoId) return badGw.getPullRequest(input)
        if (input.repoId === goodRepo.repoId) return goodGw.getPullRequest(input)
        return redlineGw.getPullRequest(input)
      },
      listPullRequestFiles: async (input) => {
        if (input.repoId === badRepo.repoId) {
          return err(makeError('HARNESS_UNAVAILABLE', 'Repo A 文件清单 API 503'))
        }
        if (input.repoId === redlineRepo.repoId) {
          return ok([
            {
              filename: '.github/workflows/ci.yml',
              previousFilename: null,
              status: 'modified',
            },
          ])
        }
        return ok([{ filename: 'src/good-delivery.ts', previousFilename: null, status: 'added' }])
      },
    }

    const batch = await evaluateAndQueueMergeForReadyTicket({
      pullRequestStates: combinedStates,
      now: () => '2026-11-11T00:04:00.000Z',
    })
    expect(batch.ok).toBe(true)
    if (!batch.ok) throw batch.error
    expect(batch.value.find((d) => d.taskId === badTask.taskId)).toMatchObject({
      taskId: badTask.taskId,
      outcome: 'SKIPPED',
      reasons: ['HARNESS_UNAVAILABLE'],
      error: { kind: 'HARNESS_UNAVAILABLE' },
    })
    expect(batch.value.find((d) => d.taskId === goodTask.taskId)).toMatchObject({
      taskId: goodTask.taskId,
      outcome: 'MERGING',
    })
    expect(batch.value.find((d) => d.taskId === redlineTask.taskId)).toMatchObject({
      taskId: redlineTask.taskId,
      outcome: 'WAITING_HUMAN',
    })
    expect((await getManagedTicketTask(badTask.taskId))?.status).toBe('PR_READY')
    expect((await getManagedTicketTask(goodTask.taskId))?.status).toBe('MERGING')
    expect((await getManagedTicketTask(redlineTask.taskId))?.status).toBe('WAITING_HUMAN')

    // 显式单任务调用仍直接返回错误（保持 stalled_pr_ready 精确检测语义）
    const single = await evaluateAndQueueMergeForReadyTicket({
      taskId: badTask.taskId,
      pullRequestStates: combinedStates,
      now: () => '2026-11-11T00:04:10.000Z',
    })
    expect(single).toMatchObject({
      ok: false,
      error: { kind: 'HARNESS_UNAVAILABLE' },
    })

    // 仅剩故障候选时，批量扫描诚实返回错误以暴露 DEGRADED 状态
    const onlyBadRemaining = await evaluateAndQueueMergeForReadyTicket({
      pullRequestStates: combinedStates,
      now: () => '2026-11-11T00:04:20.000Z',
    })
    expect(onlyBadRemaining).toMatchObject({
      ok: false,
      error: { kind: 'HARNESS_UNAVAILABLE' },
    })
  })
})
