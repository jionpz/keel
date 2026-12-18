import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { observeThenEvaluateDelivery } from '../../acceptance/delivery-step.js'
import { managedMain } from '../../cli/managed.js'
import { registerRepoMain } from '../../cli/register-repo.js'
import { makeError, ok, type Result } from '../../contracts/errors.js'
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
import { GitCliPushGateway } from '../../fact/git-push.js'
import type { DelegationPolicyVersion, JstackRoutePackage } from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'
import { HIGH_AUTONOMY_SENSITIVE_CODE_PATHS } from '../../shared/redline-policy.js'
import {
  fixtureReviewEvidence,
  fixtureRoutePackage,
  fixtureRoutePlan,
} from '../../test-support/route-test-utils.js'
import { authorizeAction } from './action-authorization.js'
import { runActionGatewayOnce } from './action-gateway.js'
import {
  buildHighAutonomyDelegationPolicy,
  HIGH_AUTONOMY_POLICY_ID,
  publishHighAutonomyPolicy,
} from './autonomy-policy.js'
import { runCheckGatewayOnce } from './check-gateway.js'
import { recoverFailedPrChecks } from './check-rework.js'
import { acceptDecision } from './decision-acceptor.js'
import { decisionRequestDigest } from './decision-protocol.js'
import { listDelegationPolicies, revokeDelegationPolicy } from './decision-store.js'
import { hasDelegatedScopeExpansionAuthority } from './escalation-policy.js'
import { getManagedTicket, type ManagedTicketWorker } from './ticket-runtime.js'
import {
  computeEffectiveScopeAuthority,
  evaluateAutoScopeExpansionAuthorizationInTx,
} from './ticket-scope.js'
import { diffDigest } from './ticket-workspace.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 30_000 })

const run = promisify(execFile)
const BASE_TIME = '2026-11-11T00:00:00.000Z'
const LATER = '2026-11-11T00:02:00.000Z'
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

class FakeAutonomyGitHubGateway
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
  prNumber = 77
  prUrl = 'https://github.com/acme/autonomy/pull/77'
  merged = false
  closed = false
  mergeSha: string | null = null
  mergeableState: string | null = 'clean'
  prFiles: readonly PullRequestFile[] = []
  checksMode: 'success' | 'not_triggered' | 'timeout' = 'success'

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
    if (this.checksMode === 'not_triggered') {
      return ok({
        repoId: input.repoId,
        repo: 'acme/autonomy',
        remoteUrl: input.remoteUrl,
        prNumber: input.prNumber,
        prUrl: this.prUrl,
        prState: 'open',
        prMergeable: true,
        prMergeableState: 'clean',
        headBranch: this.headBranch,
        baseBranch: 'main',
        headSha: this.headSha,
        observedAt: input.observedAt,
        checks: [],
      })
    }
    if (this.checksMode === 'timeout') {
      return ok({
        repoId: input.repoId,
        repo: 'acme/autonomy',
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
            conclusion: 'pending',
            externalId: `cr-pending-${this.headSha.slice(0, 8)}`,
            detailsUrl: 'https://github.com/acme/autonomy/runs/1',
          },
        ],
      })
    }
    return ok({
      repoId: input.repoId,
      repo: 'acme/autonomy',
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
          detailsUrl: 'https://github.com/acme/autonomy/runs/1',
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
      baseBranch: 'main',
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
    return ok(this.prFiles)
  }
}

async function runCliRegisterRepo(argv: readonly string[]): Promise<{
  readonly exitCode: number | undefined
  readonly stdout: string
  readonly stderr: string
}> {
  const stdout: string[] = []
  const stderr: string[] = []
  vi.spyOn(console, 'log').mockImplementation((...args) => {
    stdout.push(args.map(String).join(' '))
  })
  vi.spyOn(console, 'error').mockImplementation((...args) => {
    stderr.push(args.map(String).join(' '))
  })
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  process.exitCode = undefined
  try {
    await registerRepoMain(argv)
    return {
      exitCode: process.exitCode as number | undefined,
      stdout: stdout.join('\n'),
      stderr: stderr.join('\n'),
    }
  } finally {
    process.exitCode = undefined
    vi.restoreAllMocks()
  }
}

async function initGitFixture(baseDir: string) {
  const realBase = await realpath(baseDir)
  const remote = join(realBase, 'remote.git')
  const remoteUrl = `file://${remote}`
  const root = join(realBase, 'repo')
  const worktreeRoot = join(realBase, 'worktrees')
  await mkdir(worktreeRoot, { recursive: true })
  await run('git', ['init', '--bare', remote])
  await run('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
  await run('git', ['init', '-b', 'main', root])
  await git(root, 'config', 'user.name', 'Keel Test')
  await git(root, 'config', 'user.email', 'keel@example.test')
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFile(join(root, 'src', 'index.ts'), 'export const init = true\n')
  await git(root, 'add', '-A')
  await git(root, 'commit', '-m', 'initial')
  await git(root, 'remote', 'add', 'origin', remoteUrl)
  await git(root, 'push', '-u', 'origin', 'main')
  return { remote, remoteUrl, root, worktreeRoot }
}

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

describe('Autonomy First 统一风险授权策略 (#362 / #363)', () => {
  it('默认保持 conservative；high-autonomy 需显式 --owner --confirm，否则零写入', async () => {
    const base = await mkdtemp(join(tmpdir(), 'keel-autonomy-cli-'))
    const conservativeUrl = `https://github.com/acme/${randomUUID()}.git`
    const def = await runCliRegisterRepo([conservativeUrl])
    expect(def.exitCode).toBeUndefined()

    const defaultRow = (
      await asOwner((c) =>
        c.query<{
          autonomy_preset: string
          protected_paths: unknown
          max_auto_merge_files: number
        }>(
          'SELECT autonomy_preset, protected_paths, max_auto_merge_files FROM repo WHERE remote_url=$1',
          [conservativeUrl],
        ),
      )
    ).rows[0]
    expect(defaultRow).toEqual({
      autonomy_preset: 'conservative',
      protected_paths: null,
      max_auto_merge_files: 30,
    })

    const missingConfirmUrl = `https://github.com/acme/${randomUUID()}.git`
    const noOwner = await runCliRegisterRepo([
      missingConfirmUrl,
      '--autonomy-preset',
      'high-autonomy',
    ])
    expect(noOwner.exitCode).toBe(1)
    expect(noOwner.stderr).toContain('--owner')

    const noConfirm = await runCliRegisterRepo([
      missingConfirmUrl,
      '--autonomy-preset',
      'high-autonomy',
      '--owner',
      'alice',
    ])
    expect(noConfirm.exitCode).toBe(1)
    expect(noConfirm.stderr).toContain('--confirm')

    const countMissing = (
      await asOwner((c) =>
        c.query<{ c: number }>('SELECT count(*)::int AS c FROM repo WHERE remote_url=$1', [
          missingConfirmUrl,
        ]),
      )
    ).rows[0]?.c
    expect(countMissing).toBe(0)

    const { remoteUrl, root } = await initGitFixture(base)
    const enabled = await runCliRegisterRepo([
      remoteUrl,
      '--local-path',
      root,
      '--autonomy-preset',
      'high-autonomy',
      '--elevated-review-profile',
      'strong-reviewer',
      '--owner',
      'alice',
      '--confirm',
    ])
    expect(enabled.exitCode, enabled.stderr).toBeUndefined()

    const highRow = (
      await asOwner((c) =>
        c.query<{
          id: string
          autonomy_preset: string
          protected_paths: unknown
          max_auto_merge_files: number
          elevated_review: string
          elevated_paths: unknown
          elevated_review_profile: string | null
        }>(
          `SELECT id, autonomy_preset, protected_paths, max_auto_merge_files,
                  elevated_review, elevated_paths, elevated_review_profile
           FROM repo WHERE remote_url=$1`,
          [remoteUrl],
        ),
      )
    ).rows[0]
    expect(highRow).toMatchObject({
      autonomy_preset: 'high_autonomy',
      protected_paths: [],
      max_auto_merge_files: 0,
      elevated_review: 'on',
      elevated_paths: [...HIGH_AUTONOMY_SENSITIVE_CODE_PATHS],
      elevated_review_profile: 'strong-reviewer',
    })
    if (highRow === undefined) throw new Error('missing repo row')

    const policiesV1 = await listDelegationPolicies(highRow.id)
    expect(policiesV1).toHaveLength(1)
    expect(policiesV1[0]).toMatchObject({
      policy_id: HIGH_AUTONOMY_POLICY_ID,
      version: 1,
      approved_by_owner: 'alice',
    })

    const cliStdout: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...args) => {
      cliStdout.push(args.map(String).join(' '))
    })
    try {
      await managedMain([
        'policy-publish',
        '--preset',
        'high-autonomy',
        '--project',
        highRow.id,
        '--owner',
        'alice',
        '--confirm',
        '--required-checks',
        'ci/test',
      ])
    } finally {
      vi.restoreAllMocks()
    }
    const publishedV2 = JSON.parse(cliStdout.join('\n')) as DelegationPolicyVersion
    expect(publishedV2.version).toBe(2)
    expect(publishedV2.supersedes_id).toBe(policiesV1[0]?.id)
    expect(
      publishedV2.rules.find((rule) => rule.id === 'autonomy-merge-pr')?.required_checks,
    ).toEqual(['ci/test'])
  })

  it('high-autonomy 端到端闭环：敏感代码变更+workflow内扩圈+加审瞬态退避重试+0人工审批合并', async () => {
    const base = await mkdtemp(join(tmpdir(), 'keel-autonomy-e2e-'))
    const { remoteUrl, root, worktreeRoot } = await initGitFixture(base)

    const registered = await runCliRegisterRepo([
      remoteUrl,
      '--local-path',
      root,
      '--issue-writeback',
      'comment_and_close',
      '--autonomy-preset',
      'high-autonomy',
      '--elevated-review-profile',
      'strong-reviewer',
      '--owner',
      'alice',
      '--confirm',
    ])
    expect(registered.exitCode, registered.stderr).toBeUndefined()
    const repoId = (
      await asOwner((c) =>
        c.query<{ id: string }>('SELECT id FROM repo WHERE remote_url=$1', [remoteUrl]),
      )
    ).rows[0]?.id
    if (repoId === undefined) throw new Error('missing repoId')

    const published = await publishHighAutonomyPolicy({
      projectId: repoId,
      owner: 'alice',
      now: BASE_TIME,
      requiredChecks: ['ci/test'],
    })
    expect(published.ok).toBe(true)

    const routePkg = fixtureRoutePackage({
      completionTarget: 'merged',
    }) as unknown as JstackRoutePackage
    const packagePath = join(base, 'route-package.json')
    await writeFile(packagePath, JSON.stringify(routePkg))

    const created = await createManagedWorkflow(
      repoId,
      packagePath,
      '[Epic] Autonomy First 敏感代码交付',
      {
        scopePaths: ['.github', 'migrations', 'docs', 'src'],
        worktreeRoot,
        externalIssue: 'acme/autonomy#363',
      },
    )
    if (!created.ok) throw new Error(created.error.detail)

    let executeCalls = 0
    let elevatedCalls = 0
    let capturedElevatedPrompt = ''
    const gateway = new FakeAutonomyGitHubGateway()
    gateway.prFiles = [
      { filename: 'src/index.ts', previousFilename: null },
      { filename: 'migrations/046_test.sql', previousFilename: null },
      { filename: '.github/workflows/ci.yml', previousFilename: null },
      { filename: 'docs/schemas/autonomy.json', previousFilename: null },
    ]

    const piWorker: ManagedTicketWorker = {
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
      decide: async () => ({
        ok: true,
        value: {
          usage: { tokens_in: 30, tokens_out: 15, cost_usd: 0.002, cost_basis: 'billed' },
          output: {
            recommendation: 'answer',
            answer_option_id: 'option-1',
            rationale: '工作流总范围与高自治委托策略覆盖此次可逆扩圈。',
            basis_refs: [
              {
                kind: 'delegation_policy',
                id: published.ok ? published.value.id : '',
                version: published.ok ? published.value.version : 1,
              },
            ],
            observed_fact_refs: [],
            assumptions: ['迁移与 CI 改动将继续经过 verify、required checks 与加审门禁'],
            alternatives: [],
            rollback_plan: '回退当前分支至 baseline_commit',
            validation_plan: '执行 verify、远端 required checks 与独立加审',
            unresolved_conflicts: [],
            missing_authority: [],
          },
        },
      }),
      run: async (input) => {
        if (input.stage === 'execute') {
          executeCalls += 1
          if (executeCalls === 1) {
            return {
              ok: true,
              value: {
                usage: { tokens_in: 40, tokens_out: 20, cost_usd: 0.003, cost_basis: 'billed' },
                output: {
                  schema_version: '1.0',
                  stage: 'execute',
                  status: 'blocked',
                  summary: '需要同步修改 migrations、workflows 与 schemas',
                  decision: {
                    decision_key: 'ticket.execute.scope_expansion',
                    kind: 'design',
                    question: '是否允许在工作流范围内扩圈至敏感代码目录？',
                    options: ['批准扩展范围', '停止'],
                    action_category: 'workflow_scope_expansion',
                    impact: {
                      environment: 'local',
                      reversibility: 'partially_reversible',
                      affected_resources: [
                        'migrations/046_test.sql',
                        '.github/workflows/ci.yml',
                        'docs/schemas/autonomy.json',
                      ],
                    },
                  },
                },
              },
            }
          }
          await mkdir(join(input.workspace_path, 'migrations'), { recursive: true })
          await mkdir(join(input.workspace_path, '.github', 'workflows'), { recursive: true })
          await mkdir(join(input.workspace_path, 'docs', 'schemas'), { recursive: true })
          await writeFile(join(input.workspace_path, 'src', 'index.ts'), 'export const init = 2\n')
          await writeFile(
            join(input.workspace_path, 'migrations', '046_test.sql'),
            '-- Up Migration\n-- Down Migration\n',
          )
          await writeFile(
            join(input.workspace_path, '.github', 'workflows', 'ci.yml'),
            'name: ci\n',
          )
          await writeFile(join(input.workspace_path, 'docs', 'schemas', 'autonomy.json'), '{}\n')
          await git(input.workspace_path, 'add', '-A')
          await git(input.workspace_path, 'commit', '-m', 'feat: sensitive files under autonomy')
          const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
          return {
            ok: true,
            value: {
              usage: { tokens_in: 80, tokens_out: 40, cost_usd: 0.005, cost_basis: 'billed' },
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: 'completed changes across sensitive paths cleanly',
                commit: sha,
              },
            },
          }
        }
        if (input.stage === 'verify') {
          return {
            ok: true,
            value: {
              usage: { tokens_in: 50, tokens_out: 25, cost_usd: 0.004, cost_basis: 'billed' },
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'all checks green',
                worktree_head: input.input_commit,
                checks: [
                  {
                    command: 'pnpm run check',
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
          if (input.model_profile_override !== undefined) {
            elevatedCalls += 1
            capturedElevatedPrompt =
              input.context.sections.find((section) => section.id === 'elevated_review')?.content ??
              ''
            if (elevatedCalls === 1) {
              return {
                ok: false,
                error: makeError('HARNESS_UNAVAILABLE', '加审模型短暂限流'),
                usage: { tokens_in: 0, tokens_out: 0, cost_usd: 0, cost_basis: 'billed' },
              }
            }
          }
          const digest = await diffDigest(
            input.workspace_path,
            input.baseline_commit,
            input.input_commit,
          )
          if (!digest.ok) throw new Error(digest.error.detail)
          return {
            ok: true,
            value: {
              usage: { tokens_in: 60, tokens_out: 30, cost_usd: 0.01, cost_basis: 'billed' },
              output: {
                schema_version: '1.0',
                stage: 'review',
                obligation_verifications: fixtureReviewEvidence(input.context),
                status: 'completed',
                summary: '0 findings after sensitive review checklist',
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
          ok: true,
          value: {
            usage: { tokens_in: 30, tokens_out: 15, cost_usd: 0.002, cost_basis: 'billed' },
            output: {
              schema_version: '1.0',
              stage: 'land',
              status: 'completed',
              summary: 'ready for autonomous push_and_pr',
              land: {
                commit: input.input_commit,
                branch,
                action_intent: {
                  kind: 'push_and_pr',
                  remote: 'origin',
                  pr_title: 'Autonomy First E2E',
                  pr_body: 'Autonomy First E2E body',
                },
              },
            },
          },
        }
      },
    }

    const claudeReview: ManagedTicketWorker = {
      ...piWorker,
      harness: 'claude-code',
      toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
    }

    const wfWorker: ManagedWorkflowWorker = {
      ...piWorker,
      selectStage: (stage) => (stage === 'review' ? claudeReview : piWorker),
      pullRequests: gateway,
      plan: async () => ({
        ok: true,
        value: {
          usage: { tokens_in: 30, tokens_out: 15, cost_usd: 0.002, cost_basis: 'billed' },
          output: {
            ...fixtureRoutePlan('XS', 1),
            tickets: [
              {
                key: 'ticket-1',
                ticket_id: 'JT-AUTO-1',
                title: 'Autonomy Sensitive Paths',
                size: 'XS',
                depends_on: [],
                scope_paths: ['src'],
                acceptance: ['sensitive code reviewed and merged automatically'],
              },
            ],
          },
        },
      }),
    }

    for (let i = 0; i < 12; i++) {
      const step = await tickManagedWorkflow(wfWorker, created.value)
      expect(step.ok).toBe(true)
      if (!step.ok) return
      expect(step.value?.status).not.toBe('WAITING_HUMAN')
      expect(step.value?.status).not.toBe('PAUSED')
      expect(step.value?.status).not.toBe('FAILED')
      if (step.value?.status === 'WAITING_GATEWAY') break
    }

    expect(elevatedCalls).toBe(2)
    expect(capturedElevatedPrompt).toContain('migrations/**')
    expect(capturedElevatedPrompt).toContain('.github/workflows/**')
    expect(capturedElevatedPrompt).toContain('docs/schemas/**')

    const push = new GitCliPushGateway(null)
    const actionDeps = {
      push,
      pullRequests: gateway,
      pullRequestStates: gateway,
      pullRequestMerge: gateway,
      now: () => LATER,
    }
    const pushRes = await runActionGatewayOnce(actionDeps)
    expect(pushRes).toMatchObject({ ok: true, value: { status: 'SUCCEEDED' } })

    const checkRes = await observeThenEvaluateDelivery(
      {
        checks: gateway,

        now: () => LATER,
      },
      { pullRequestStates: gateway },
    )
    expect(checkRes).toMatchObject({ ok: true, value: { status: 'READY' } })

    const mergeRes = await runActionGatewayOnce(actionDeps)
    expect(mergeRes).toMatchObject({ ok: true, value: { status: 'SUCCEEDED' } })
    expect(gateway.mergeCalls).toHaveLength(1)

    const archived = await tickManagedWorkflow(wfWorker, created.value)
    expect(archived).toMatchObject({ ok: true, value: { status: 'DONE' } })
  })

  it('保留硬红线并支持即时撤销：must_stop、工作流外扩圈、显式 protected_paths、预算上限与 policy-revoke 全部拦截', async () => {
    const base = await mkdtemp(join(tmpdir(), 'keel-autonomy-redline-'))
    const { remoteUrl, root, worktreeRoot } = await initGitFixture(base)

    const reg = await runCliRegisterRepo([
      remoteUrl,
      '--local-path',
      root,
      '--autonomy-preset',
      'high-autonomy',
      '--protected-paths',
      'deploy/**',
      '--owner',
      'alice',
      '--confirm',
    ])
    expect(reg.exitCode, reg.stderr).toBeUndefined()
    const repoId = (
      await asOwner((c) =>
        c.query<{ id: string }>('SELECT id FROM repo WHERE remote_url=$1', [remoteUrl]),
      )
    ).rows[0]?.id
    if (repoId === undefined) throw new Error('missing repoId')

    const published = await publishHighAutonomyPolicy({
      projectId: repoId,
      owner: 'alice',
      now: BASE_TIME,
      requiredChecks: ['ci/test'],
      maxTokens: 1000,
      maxCostUsd: 1,
    })
    if (!published.ok) throw new Error(published.error.detail)

    // 1. 预算上限与 deny 规则强制拦截
    const overBudgetAuth = authorizeAction(
      {
        project_id: repoId,
        action: 'push_and_pr',
        environment: 'production',
        reversibility: 'reversible',
        affected_resources: [remoteUrl, 'branch:ai/1', 'base:main'],
        attempts: 1,
        usage: { tokens: 2000, cost_usd: 0.5 },
        available_evidence: ['diff', 'verify', 'review'],
        now: LATER,
      },
      [published.value],
    )
    expect(overBudgetAuth.ok).toBe(false)

    // 2. must_stop 与工作流外 scope 扩圈即使在 high-autonomy 下也停在 WAITING_HUMAN
    const routePkg = fixtureRoutePackage({
      completionTarget: 'merged',
      mustStopActions: [{ action: 'git push --force', hook: 'force-push' }],
    }) as unknown as JstackRoutePackage
    const pkgPath = join(base, 'route-must-stop.json')
    await writeFile(pkgPath, JSON.stringify(routePkg))

    const wfCreated = await createManagedWorkflow(repoId, pkgPath, '保留红线验证', {
      scopePaths: ['src'],
      worktreeRoot,
    })
    if (!wfCreated.ok) throw new Error(wfCreated.error.detail)

    let mode: 'must_stop' | 'outside_scope' = 'outside_scope'
    const baseRedlineTicketWorker: ManagedTicketWorker = {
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
      decide: async () => ({
        ok: true,
        value: {
          usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.001, cost_basis: 'billed' },
          output: {
            recommendation: 'answer',
            answer_option_id: 'option-1',
            rationale: '尝试自动代决',
            basis_refs: [
              {
                kind: 'delegation_policy',
                id: published.value.id,
                version: published.value.version,
              },
            ],
            observed_fact_refs: [],
            assumptions: ['可逆改动'],
            alternatives: [],
            rollback_plan: '回退工作树改动',
            validation_plan: '运行验证检查',
            unresolved_conflicts: [],
            missing_authority: [],
          },
        },
      }),
      run: async () => ({
        ok: true,
        value: {
          usage: { tokens_in: 20, tokens_out: 10, cost_usd: 0.001, cost_basis: 'billed' },
          output:
            mode === 'outside_scope'
              ? {
                  schema_version: '1.0',
                  stage: 'execute',
                  status: 'blocked',
                  summary: '想改动工作流外路径',
                  decision: {
                    decision_key: 'ticket.execute.scope_expansion',
                    kind: 'design',
                    question: '需要改 secrets/key.txt',
                    options: ['扩圈', '停止并等待人工处理'],
                    action_category: 'workflow_scope_expansion',
                    impact: {
                      environment: 'local',
                      reversibility: 'partially_reversible',
                      affected_resources: ['secrets/key.txt'],
                    },
                  },
                }
              : {
                  schema_version: '1.0',
                  stage: 'execute',
                  status: 'must_stop',
                  summary: '请求强制推送',
                  requested_action: {
                    action: 'git push --force',
                    reason: '强推覆盖远端历史',
                  },
                },
        },
      }),
    }
    const wfWorker: ManagedWorkflowWorker = {
      ...baseRedlineTicketWorker,
      plan: async () => ({
        ok: true,
        value: {
          usage: { tokens_in: 10, tokens_out: 5, cost_usd: 0.001, cost_basis: 'billed' },
          output: fixtureRoutePlan('XS', 1),
        },
      }),
    }

    await tickManagedWorkflow(wfWorker, wfCreated.value)
    await tickManagedWorkflow(wfWorker, wfCreated.value)
    const outsideStep = await tickManagedWorkflow(wfWorker, wfCreated.value)
    expect(outsideStep).toMatchObject({ ok: true, value: { status: 'WAITING_HUMAN' } })

    mode = 'must_stop'
    const wfMustStop = await createManagedWorkflow(repoId, pkgPath, 'must_stop 验证', {
      scopePaths: ['src'],
      worktreeRoot,
    })
    if (!wfMustStop.ok) throw new Error(wfMustStop.error.detail)
    await tickManagedWorkflow(wfWorker, wfMustStop.value)
    await tickManagedWorkflow(wfWorker, wfMustStop.value)
    const mustStopStep = await tickManagedWorkflow(wfWorker, wfMustStop.value)
    expect(mustStopStep).toMatchObject({ ok: true, value: { status: 'WAITING_HUMAN' } })

    // 3. 策略撤销（policy-revoke）立即拦截待决与动作授权
    const policyRes = await publishHighAutonomyPolicy({
      projectId: repoId,
      owner: 'alice',
      now: BASE_TIME,
      requiredChecks: ['ci/test'],
    })
    expect(policyRes.ok).toBe(true)
    if (!policyRes.ok) return
    const policy = policyRes.value

    const requestId = randomUUID()
    const baseDecisionRequest = {
      schema_version: '1.0' as const,
      id: requestId,
      revision: 1,
      idempotency_key: `autonomy-revoke-${requestId}`,
      project_id: repoId,
      repo_id: repoId,
      decision_key: 'ticket.design.ab',
      kind: 'design' as const,
      question: '选择实现策略 A/B？',
      options: [
        { id: 'option-1', text: '选择策略 A' },
        { id: 'option-2', text: '选择策略 B' },
      ],
      constraints: [],
      missing_information: [],
      impact: {
        environment: 'local' as const,
        reversibility: 'reversible' as const,
        affected_resources: ['src/index.ts'],
      },
      action_category: 'architecture_choice',
      input_digest: '',
      status: 'OPEN' as const,
      created_at: BASE_TIME,
      expires_at: '2026-12-01T00:00:00.000Z',
    }
    const inputDigest = decisionRequestDigest(baseDecisionRequest)
    const fullRequest = { ...baseDecisionRequest, input_digest: inputDigest }
    const designProposal = {
      schema_version: '1.0' as const,
      request_id: requestId,
      request_revision: 1,
      input_digest: inputDigest,
      recommendation: 'answer' as const,
      answer_option_id: 'option-1',
      rationale: '策略 A 可逆且满足高自治委托',
      claimed_evidence_grade: 'E0' as const,
      basis_refs: [{ kind: 'delegation_policy' as const, id: policy.id, version: policy.version }],
      observed_fact_refs: [],
      assumptions: ['可逆设计选型'],
      alternatives: [],
      rollback_plan: '切换回备选方案 B',
      validation_plan: '运行单元测试',
      unresolved_conflicts: [],
      missing_authority: [],
    }
    const evalBeforeRevoke = acceptDecision({
      request: fullRequest,
      proposal: designProposal,
      resolution_id: randomUUID(),
      policies: [policy],
      decisions: [],
      observed_facts: [],
      budget_usage: { attempts: 1, tokens: 10, cost_usd: 0.01 },
      authenticated_caller: {
        actor_type: 'tianwen',
        authenticated_id: 'tianwen',
        source: 'model_proposal',
      },
      control: { state: 'active', task_active: true, budget_available: true },
      now: LATER,
    })
    expect(evalBeforeRevoke.ok && evalBeforeRevoke.value.disposition).toBe('delegated')

    // 先利用未撤销策略让改动 deploy/prod.yaml 的 workflow 走到 merge_pr 门禁并验证显式 protected_paths 降级
    const deployGateway = new FakeAutonomyGitHubGateway()
    deployGateway.prNumber = 88
    deployGateway.prUrl = 'https://github.com/acme/autonomy/pull/88'
    deployGateway.prFiles = [{ filename: 'deploy/prod.yaml', previousFilename: null }]
    const deployTicketWorker: ManagedTicketWorker = {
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
          await mkdir(join(input.workspace_path, 'deploy'), { recursive: true })
          await writeFile(join(input.workspace_path, 'deploy', 'prod.yaml'), 'env: prod\n')
          await git(input.workspace_path, 'add', '-A')
          await git(input.workspace_path, 'commit', '-m', 'chore: deploy config')
          const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
          return {
            ok: true,
            value: {
              usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.001, cost_basis: 'billed' },
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: 'wrote deploy/prod.yaml',
                commit: sha,
              },
            },
          }
        }
        if (input.stage === 'verify') {
          return {
            ok: true,
            value: {
              usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.001, cost_basis: 'billed' },
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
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
            ok: true,
            value: {
              usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.001, cost_basis: 'billed' },
              output: {
                schema_version: '1.0',
                stage: 'review',
                status: 'completed',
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
          ok: true,
          value: {
            usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.001, cost_basis: 'billed' },
            output: {
              schema_version: '1.0',
              stage: 'land',
              status: 'completed',
              summary: 'push deploy PR',
              land: {
                commit: input.input_commit,
                branch,
                action_intent: {
                  kind: 'push_and_pr',
                  remote: 'origin',
                  pr_title: 'Deploy fixture',
                  pr_body: 'Deploy fixture body',
                },
              },
            },
          },
        }
      },
    }
    const wfDeploy = await createManagedWorkflow(repoId, pkgPath, '显式 protected_paths 拦截', {
      scopePaths: ['deploy', 'src'],
      worktreeRoot,
    })
    if (!wfDeploy.ok) throw new Error(wfDeploy.error.detail)
    const wfDeployWorker: ManagedWorkflowWorker = {
      ...deployTicketWorker,
      pullRequests: deployGateway,
      plan: async () => ({
        ok: true,
        value: {
          usage: { tokens_in: 10, tokens_out: 5, cost_usd: 0.001, cost_basis: 'billed' },
          output: {
            ...fixtureRoutePlan('XS', 1),
            tickets: [
              {
                key: 'ticket-1',
                ticket_id: 'JT-DEPLOY-1',
                title: 'Protected deploy change',
                size: 'XS',
                depends_on: [],
                scope_paths: ['deploy', 'src'],
                acceptance: ['triggers explicit protected_paths downgrade'],
              },
            ],
          },
        },
      }),
    }
    for (let i = 0; i < 8; i++) {
      const step = await tickManagedWorkflow(wfDeployWorker, wfDeploy.value)
      if (!step.ok) throw new Error(step.error.detail)
      if (step.value?.status === 'WAITING_GATEWAY') break
    }
    await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: deployGateway,
      now: () => LATER,
    })
    await observeThenEvaluateDelivery(
      {
        checks: deployGateway,

        now: () => LATER,
      },
      { pullRequestStates: deployGateway },
    )
    expect(deployGateway.mergeCalls).toHaveLength(0)
    const deployTaskId = (
      await asOwner((c) =>
        c.query<{ id: string }>(
          'SELECT ticket_task_id AS id FROM managed_workflow_node WHERE workflow_id=$1 LIMIT 1',
          [wfDeploy.value],
        ),
      )
    ).rows[0]?.id
    if (deployTaskId === undefined) throw new Error('missing deployTaskId')
    const deployTask = await getManagedTicket(deployTaskId)
    expect(deployTask.ok && deployTask.value.status).toBe('WAITING_HUMAN')
    expect(deployTask.ok && deployTask.value.last_error).toContain('REDLINE_DOWNGRADE')

    // 撤销策略后：动作授权与待决评估均立即失效
    const revoked = await revokeDelegationPolicy(policy.id, 'alice', '临时收紧授权', LATER)
    expect(revoked.ok).toBe(true)

    const revokedList = await listDelegationPolicies(repoId)
    const afterRevokeAuth = authorizeAction(
      {
        project_id: repoId,
        action: 'merge_pr',
        environment: 'production',
        reversibility: 'partially_reversible',
        affected_resources: [remoteUrl, 'base:main'],
        attempts: 1,
        usage: { tokens: 100, cost_usd: 0.01 },
        available_evidence: ['diff', 'verify', 'review', 'checks'],
        now: LATER,
      },
      revokedList,
    )
    expect(afterRevokeAuth.ok).toBe(false)

    const evalAfterRevoke = acceptDecision({
      request: fullRequest,
      proposal: designProposal,
      resolution_id: randomUUID(),
      policies: revokedList,
      decisions: [],
      observed_facts: [],
      budget_usage: { attempts: 1, tokens: 10, cost_usd: 0.01 },
      authenticated_caller: {
        actor_type: 'tianwen',
        authenticated_id: 'tianwen',
        source: 'model_proposal',
      },
      control: { state: 'active', task_active: true, budget_available: true },
      now: LATER,
    })
    expect(evalAfterRevoke.ok && evalAfterRevoke.value.disposition).toBe('owner_required')

    const mustStopTask = await asOwner((c) =>
      c.query<{ id: string }>(
        `SELECT ticket_task_id AS id FROM managed_workflow_node WHERE workflow_id=$1 LIMIT 1`,
        [wfMustStop.value],
      ),
    )
    const mustStopTaskId = mustStopTask.rows[0]?.id
    if (mustStopTaskId === undefined) throw new Error('missing mustStopTaskId')
    const got = await getManagedTicket(mustStopTaskId)
    expect(got.ok && got.value.status).toBe('WAITING_HUMAN')
  })

  it('MT-059 AutoReobserve：CHECK_NOT_TRIGGERED / CHECK_TIMEOUT 自动重观测一次，二次仍失败升级 WAITING_HUMAN', async () => {
    const base = await mkdtemp(join(tmpdir(), 'keel-autonomy-reobserve-'))
    const { remoteUrl, root, worktreeRoot } = await initGitFixture(base)

    await runCliRegisterRepo([
      remoteUrl,
      '--local-path',
      root,
      '--autonomy-preset',
      'high-autonomy',
      '--owner',
      'alice',
      '--confirm',
    ])
    const repoId = (
      await asOwner((c) =>
        c.query<{ id: string }>('SELECT id FROM repo WHERE remote_url=$1', [remoteUrl]),
      )
    ).rows[0]?.id
    if (repoId === undefined) throw new Error('missing repoId')
    await publishHighAutonomyPolicy({
      projectId: repoId,
      owner: 'alice',
      now: BASE_TIME,
      requiredChecks: ['ci/test'],
    })

    const routePkg = fixtureRoutePackage({
      completionTarget: 'pr_ready',
    })
    const pkgPath = join(base, 'route-pr.json')
    await writeFile(pkgPath, JSON.stringify(routePkg))

    const created = await createManagedWorkflow(repoId, pkgPath, '自动重观测闭环验证', {
      scopePaths: ['src'],
      worktreeRoot,
    })
    if (!created.ok) throw new Error(created.error.detail)

    const gateway = new FakeAutonomyGitHubGateway()
    gateway.checksMode = 'not_triggered'
    const baseReobserveTicketWorker: ManagedTicketWorker = {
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
          await writeFile(join(input.workspace_path, 'src', 'index.ts'), 'export const v = 2\n')
          await git(input.workspace_path, 'add', '-A')
          await git(input.workspace_path, 'commit', '-m', 'feat: check reobserve fixture')
          const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
          return {
            ok: true,
            value: {
              usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.001, cost_basis: 'billed' },
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: 'done',
                commit: sha,
              },
            },
          }
        }
        if (input.stage === 'verify') {
          return {
            ok: true,
            value: {
              usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.001, cost_basis: 'billed' },
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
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
            ok: true,
            value: {
              usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.001, cost_basis: 'billed' },
              output: {
                schema_version: '1.0',
                stage: 'review',
                status: 'completed',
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
          ok: true,
          value: {
            usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.001, cost_basis: 'billed' },
            output: {
              schema_version: '1.0',
              stage: 'land',
              status: 'completed',
              summary: 'push',
              land: {
                commit: input.input_commit,
                branch,
                action_intent: {
                  kind: 'push_and_pr',
                  remote: 'origin',
                  pr_title: 'Reobserve test',
                  pr_body: 'Reobserve body',
                },
              },
            },
          },
        }
      },
    }
    const worker: ManagedWorkflowWorker = {
      ...baseReobserveTicketWorker,
      pullRequests: gateway,
      plan: async () => ({
        ok: true,
        value: {
          usage: { tokens_in: 10, tokens_out: 5, cost_usd: 0.001, cost_basis: 'billed' },
          output: fixtureRoutePlan('XS', 1),
        },
      }),
    }

    for (let i = 0; i < 8; i++) {
      const step = await tickManagedWorkflow(worker, created.value)
      if (!step.ok) throw new Error(step.error.detail)
      if (step.value?.status === 'WAITING_GATEWAY') break
    }
    const push = new GitCliPushGateway(null)
    await runActionGatewayOnce({
      push,
      pullRequests: gateway,
      now: () => BASE_TIME,
      checkTimeoutMs: 300_000,
    })

    const taskId = (
      await asOwner((c) =>
        c.query<{ ticket_task_id: string }>(
          'SELECT ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1 LIMIT 1',
          [created.value],
        ),
      )
    ).rows[0]?.ticket_task_id
    if (taskId === undefined) throw new Error('missing taskId')

    // 首次 check 观测与超时 -> PR_CHECKS_FAILED (CHECK_NOT_TRIGGERED)
    await runCheckGatewayOnce({
      checks: gateway,
      pollIntervalMs: 1_000,
      untriggeredTimeoutMs: 60_000,
      now: () => '2026-11-11T00:00:10.000Z',
    })
    const untriggered = await runCheckGatewayOnce({
      checks: gateway,
      pollIntervalMs: 1_000,
      untriggeredTimeoutMs: 60_000,
      now: () => '2026-11-11T00:01:20.000Z',
    })
    expect(untriggered.ok && untriggered.value?.status).toBe('FAILED')

    // 第 1 次恢复：MT-059 AutoReobserve 将 task 转回 CHECKING，并记录 ManagedCheckAutoReobserved
    const firstRecover = await recoverFailedPrChecks({
      taskId,
      pullRequestStates: gateway,
      now: () => '2026-11-11T00:01:30.000Z',
    })
    expect(firstRecover).toEqual({ ok: true, value: { taskId, status: 'CHECKING', stage: 'land' } })

    const reobservedEvent = (
      await asRole('keel_control', (c) =>
        c.query<{ type: string }>(
          `SELECT type FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedCheckAutoReobserved'`,
          [taskId],
        ),
      )
    ).rowCount
    expect(reobservedEvent).toBe(1)

    // 第 2 次继续超时 -> 消耗完单次自动重观测额度：high_autonomy 授权仍有效时转受控冷却 PAUSED（非 WAITING_HUMAN），
    // 并记录 non_business_exit；若授权撤销，则仍按红线升级 WAITING_HUMAN
    gateway.checksMode = 'timeout'
    const secondFail = await runCheckGatewayOnce({
      checks: gateway,
      now: () => '2026-11-11T00:10:00.000Z',
    })
    expect(secondFail.ok && secondFail.value?.status).toBe('FAILED')

    const secondRecover = await recoverFailedPrChecks({
      taskId,
      pullRequestStates: gateway,
      now: () => '2026-11-11T00:10:10.000Z',
    })
    expect(secondRecover).toEqual({
      ok: true,
      value: { taskId, status: 'PAUSED', stage: 'land' },
    })

    const finalTask = await getManagedTicket(taskId)
    expect(finalTask.ok && finalTask.value.status).toBe('PAUSED')
    expect(finalTask.ok && finalTask.value.pending_decision_id).toBeNull()
    expect(finalTask.ok && finalTask.value.last_error).toContain('CHECK_REOBSERVE_EXHAUSTED')
    expect(
      finalTask.ok &&
        (
          finalTask.value.handoff as {
            supervision?: { non_business_exit?: { code?: string; attribution?: string } }
          }
        )?.supervision?.non_business_exit,
    ).toMatchObject({
      code: 'CHECK_REOBSERVE_EXHAUSTED',
      attribution: 'transient_resource_unavailable',
    })

    // 撤销策略使 authValid=false 后若再次检查失败，必须走 WAITING_HUMAN（AUTHORIZATION_UNAVAILABLE）
    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_delegation_policy
         SET revoked_at='2026-11-11T00:11:00.000Z', revoked_by='alice', revocation_reason='test'
         WHERE project_id=$1 AND revoked_at IS NULL AND superseded_by IS NULL`,
        [repoId],
      )
      await c.query(
        `UPDATE managed_check_target SET status='FAILED', failure_kind='CHECK_TIMEOUT', updated_at='2026-11-11T00:11:05.000Z'
         WHERE task_id=$1`,
        [taskId],
      )
      await c.query(
        `UPDATE managed_ticket_task SET status='PR_CHECKS_FAILED', updated_at='2026-11-11T00:11:05.000Z'
         WHERE id=$1`,
        [taskId],
      )
    })
    const invalidAuthRecover = await recoverFailedPrChecks({
      taskId,
      pullRequestStates: gateway,
      now: () => '2026-11-11T00:11:10.000Z',
    })
    expect(invalidAuthRecover).toEqual({
      ok: true,
      value: { taskId, status: 'WAITING_HUMAN', stage: 'land' },
    })
    const authEscalated = await getManagedTicket(taskId)
    expect(authEscalated.ok && authEscalated.value.status).toBe('WAITING_HUMAN')
    expect(authEscalated.ok && authEscalated.value.last_error).toContain(
      'AUTHORIZATION_UNAVAILABLE',
    )
  })

  it('8. #502 区分仓库授权与规划 scope_paths：全仓高自治允许跨目录原位交付，窄授权/deny/保护路径/符号链接逃逸/撤销/conservative 仍拦截', async () => {
    const base = await mkdtemp(join(tmpdir(), 'keel-502-scope-'))
    const { remoteUrl, root, worktreeRoot } = await initGitFixture(base)
    await mkdir(join(root, 'src/backend'), { recursive: true })
    await mkdir(join(root, '.github/workflows'), { recursive: true })
    await writeFile(join(root, 'src/backend/api.ts'), 'export const api = 1\n')
    await writeFile(join(root, '.github/workflows/ci.yml'), 'name: ci\n')
    await git(root, 'add', '-A')
    await git(root, 'commit', '-m', 'seed backend and workflow')
    await git(root, 'push', 'origin', 'main')

    const register = await runCliRegisterRepo([
      remoteUrl,
      '--local-path',
      root,
      '--autonomy-preset',
      'high-autonomy',
      '--elevated-review-profile',
      'strong-reviewer',
      '--owner',
      'alice',
      '--confirm',
    ])
    expect(register.exitCode).toBeUndefined()

    const repoId = (
      await asOwner((c) =>
        c.query<{ id: string }>('SELECT id FROM repo WHERE remote_url=$1', [remoteUrl]),
      )
    ).rows[0]?.id
    if (repoId === undefined) throw new Error('missing repoId')

    // 验证纯函数来源矩阵区分 repo_default_unrestricted / repo_owner_narrow / legacy_unknown
    expect(
      computeEffectiveScopeAuthority({
        origin: 'repo_default_unrestricted',
        workflowScopePaths: ['*'],
        nodeScopePaths: ['src/backend'],
        liveRepoDefaultScopePaths: null,
      }).ownerCeilingPaths,
    ).toEqual(['*'])
    expect(
      computeEffectiveScopeAuthority({
        origin: 'repo_owner_narrow',
        workflowScopePaths: ['src/backend', 'tests'],
        nodeScopePaths: ['src/backend'],
        liveRepoDefaultScopePaths: ['src/backend'],
      }).ownerCeilingPaths,
    ).toEqual(['src/backend'])
    expect(
      computeEffectiveScopeAuthority({
        origin: 'legacy_unknown',
        workflowScopePaths: ['src/backend'],
        nodeScopePaths: ['src/backend'],
        liveRepoDefaultScopePaths: null,
      }).ownerCeilingPaths,
    ).toEqual(['src/backend'])

    // 验证 deny > delegated：即便 deny 规则仅覆盖单路径、max_affected_resources=1、reversibility=reversible，仍否决包含该路径的批量扩圈
    const activePolicies = await listDelegationPolicies(repoId)
    const liveNow = new Date(Date.now() + 1000).toISOString()
    expect(
      hasDelegatedScopeExpansionAuthority(
        repoId,
        ['web/client.ts', 'tests/api.test.ts'],
        liveNow,
        activePolicies,
      ),
    ).toBe(true)
    const denyVetoPolicy: DelegationPolicyVersion = {
      schema_version: '1.0',
      id: randomUUID(),
      policy_id: 'deny-web-scope',
      version: 1,
      project_id: repoId,
      approved_by_owner: 'alice',
      approved_at: liveNow,
      valid_from: liveNow,
      created_at: liveNow,
      rules: [
        {
          id: 'deny-web',
          decision_kinds: ['design'],
          actions: ['*'],
          resource_selectors: ['scope:web/*'],
          environments: ['local'],
          reversibility: 'reversible',
          impact_limits: {
            environments: ['local'],
            reversibilities: ['reversible'],
            max_affected_resources: 1,
          },
          budget_limits: {},
          required_evidence: [],
          required_checks: [],
          mode: 'deny',
        },
      ],
    }
    expect(
      hasDelegatedScopeExpansionAuthority(repoId, ['web/client.ts', 'tests/api.test.ts'], liveNow, [
        ...activePolicies,
        denyVetoPolicy,
      ]),
    ).toBe(false)

    // 正例：planner 预估 scope_paths=['src/backend']，高自治全仓接入下同时改 src/backend + web/src + tests -> 零子工作流、零人工交付
    const routePkg = fixtureRoutePackage({
      completionTarget: 'merged',
    }) as unknown as JstackRoutePackage
    const pkgPath = join(base, 'route-package.json')
    await writeFile(pkgPath, JSON.stringify(routePkg))

    const wfCreated = await createManagedWorkflow(
      repoId,
      pkgPath,
      '[Epic] 后端需求需同步前端与测试',
      {
        scopePaths: ['*'],
        scopeOrigin: 'repo_default_unrestricted',
        ownerAuthorizedScopePaths: ['*'],
        worktreeRoot,
        externalIssue: 'acme/app#502',
      },
    )
    if (!wfCreated.ok) throw new Error(wfCreated.error.detail)

    const gateway = new FakeAutonomyGitHubGateway()
    gateway.prFiles = [
      { filename: 'src/backend/api.ts', previousFilename: null },
      { filename: 'web/src/client.ts', previousFilename: null },
      { filename: 'tests/api.test.ts', previousFilename: null },
    ]
    const baseTicketWorker: ManagedTicketWorker = {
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
          await mkdir(join(input.workspace_path, 'web/src'), { recursive: true })
          await mkdir(join(input.workspace_path, 'tests'), { recursive: true })
          await writeFile(
            join(input.workspace_path, 'src/backend/api.ts'),
            'export const api = 2\n',
          )
          await writeFile(
            join(input.workspace_path, 'web/src/client.ts'),
            'export const ui = true\n',
          )
          await writeFile(
            join(input.workspace_path, 'tests/api.test.ts'),
            'export const tested = true\n',
          )
          await git(input.workspace_path, 'add', '-A')
          await git(input.workspace_path, 'commit', '-m', 'feat: cross-dir api, web & tests')
          const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
          return {
            ok: true,
            value: {
              usage: { tokens_in: 20, tokens_out: 10, cost_usd: 0.002, cost_basis: 'billed' },
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: '已联动更新后端、前端契约与测试',
                commit: sha,
              },
            },
          }
        }
        if (input.stage === 'verify') {
          return {
            ok: true,
            value: {
              usage: { tokens_in: 10, tokens_out: 5, cost_usd: 0.001, cost_basis: 'billed' },
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'all checks green',
                worktree_head: input.input_commit,
                checks: [
                  {
                    command: 'pnpm run check',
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
            ok: true,
            value: {
              usage: { tokens_in: 10, tokens_out: 5, cost_usd: 0.001, cost_basis: 'billed' },
              output: {
                schema_version: '1.0',
                stage: 'review',
                obligation_verifications: fixtureReviewEvidence(input.context),
                status: 'completed',
                summary: '0 findings',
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
          ok: true,
          value: {
            usage: { tokens_in: 10, tokens_out: 5, cost_usd: 0.001, cost_basis: 'billed' },
            output: {
              schema_version: '1.0',
              stage: 'land',
              status: 'completed',
              summary: 'ready for autonomous push_and_pr',
              land: {
                commit: input.input_commit,
                branch,
                action_intent: {
                  kind: 'push_and_pr',
                  remote: 'origin',
                  pr_title: 'Cross-dir scope #502',
                  pr_body: 'Cross-dir scope #502 body',
                },
              },
            },
          },
        }
      },
    }
    const reviewTicketWorker: ManagedTicketWorker = {
      ...baseTicketWorker,
      harness: 'claude-code',
      toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
    }
    const worker: ManagedWorkflowWorker = {
      ...baseTicketWorker,
      selectStage: (stage) => (stage === 'review' ? reviewTicketWorker : baseTicketWorker),
      pullRequests: gateway,
      plan: async () => ({
        ok: true,
        value: {
          usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.001, cost_basis: 'billed' },
          output: {
            ...fixtureRoutePlan('XS', 1),
            tickets: [
              {
                key: 'api',
                ticket_id: 'GH-502',
                title: '实现后端接口',
                size: 'XS',
                depends_on: [],
                scope_paths: ['src/backend'],
                acceptance: ['接口与前端测试全部通过'],
              },
            ],
          },
        },
      }),
    }

    let lastStepStatus: string | undefined
    for (let i = 0; i < 12; i += 1) {
      const step = await tickManagedWorkflow(worker, wfCreated.value)
      expect(step.ok).toBe(true)
      if (!step.ok) return
      lastStepStatus = step.value?.status
      expect(step.value?.status).not.toBe('WAITING_HUMAN')
      expect(step.value?.status).not.toBe('PAUSED')
      expect(step.value?.status).not.toBe('FAILED')
      if (step.value?.status === 'WAITING_GATEWAY') break
    }
    expect(lastStepStatus).toBe('WAITING_GATEWAY')
    const actionDeps = {
      push: new GitCliPushGateway(null),
      pullRequests: gateway,
      pullRequestStates: gateway,
      pullRequestMerge: gateway,
      now: () => liveNow,
    }
    expect(await runActionGatewayOnce(actionDeps)).toMatchObject({
      ok: true,
      value: { status: 'SUCCEEDED' },
    })
    expect(
      await observeThenEvaluateDelivery(
        {
          checks: gateway,

          now: () => liveNow,
        },
        { pullRequestStates: gateway },
      ),
    ).toMatchObject({ ok: true, value: { status: 'READY' } })
    expect(await runActionGatewayOnce(actionDeps)).toMatchObject({
      ok: true,
      value: { status: 'SUCCEEDED' },
    })
    expect(await tickManagedWorkflow(worker, wfCreated.value)).toMatchObject({
      ok: true,
      value: { status: 'DONE' },
    })

    const stats = await asOwner(async (c) => ({
      wfCount: (await c.query<{ n: number }>('SELECT count(*)::int AS n FROM managed_workflow'))
        .rows[0]?.n,
      wfStatus: (
        await c.query<{ status: string }>('SELECT status FROM managed_workflow WHERE id=$1', [
          wfCreated.value,
        ])
      ).rows[0]?.status,
      decisions: (
        await c.query<{ n: number }>('SELECT count(*)::int AS n FROM managed_decision_request')
      ).rows[0]?.n,
      expandEvents: (
        await c.query<{ payload: { reason?: string; addedPaths?: string[] } }>(
          `SELECT payload FROM managed_ticket_event WHERE type='ManagedTicketScopeExpanded'`,
        )
      ).rows,
      taskRow: (
        await c.query<{ id: string; status: string }>(
          `SELECT t.id, t.status
           FROM managed_ticket_task t
           JOIN managed_workflow_node n ON n.ticket_task_id=t.id
           WHERE n.workflow_id=$1`,
          [wfCreated.value],
        )
      ).rows[0],
    }))
    expect(stats.wfCount).toBe(1)
    expect(stats.wfStatus).toBe('DONE')
    expect(stats.decisions).toBe(0)
    expect(stats.expandEvents.length).toBe(1)
    expect(stats.expandEvents[0]?.payload.reason).toBe('repo_delegated_scope_auto_expand')
    expect(stats.expandEvents[0]?.payload.addedPaths).toEqual(
      expect.arrayContaining(['web/src/client.ts', 'tests/api.test.ts']),
    )

    // 反例矩阵校验：同一 workflow 切换所有者窄范围 / explicit protected_paths / 撤销策略 / conservative，以及 legacy_unknown 历史工作流
    const nodeRow = (
      await asOwner((c) =>
        c.query<{ id: string }>('SELECT id FROM managed_workflow_node WHERE workflow_id=$1', [
          wfCreated.value,
        ]),
      )
    ).rows[0]
    const taskRow = stats.taskRow
    if (taskRow === undefined || nodeRow === undefined) throw new Error('missing task/node')

    // 先撤销策略并还原为只读校验基线（narrow node_scope = ['src/backend']）
    await asOwner(async (c) => {
      await c.query(`UPDATE repo SET default_scope_paths='["src/backend"]'::jsonb WHERE id=$1`, [
        repoId,
      ])
    })
    const narrowVerdict = await asRole('keel_control', (c) =>
      evaluateAutoScopeExpansionAuthorizationInTx(c, {
        task: {
          id: taskRow.id,
          repo_id: repoId,
          workflow_id: wfCreated.value,
          node_id: nodeRow.id,
        } as unknown as Parameters<typeof evaluateAutoScopeExpansionAuthorizationInTx>[1]['task'],
        workflowNode: {
          id: nodeRow.id,
          workflow_id: wfCreated.value,
          graph_version: 1,
          route_size: 'S',
          ticket_id: 'GH-502',
          scope_paths: ['src/backend'],
          workflow_scope_paths: ['*'],
          acceptance: ['ok'],
          external_issue: null,
        },
        repoBinding: {
          id: repoId,
          default_scope_paths: ['src/backend'],
          autonomy_preset: 'high_autonomy',
          protected_paths: [],
        } as unknown as Parameters<
          typeof evaluateAutoScopeExpansionAuthorizationInTx
        >[1]['repoBinding'],
        candidatePaths: ['web/src/client.ts'],
        now: liveNow,
      }),
    )
    expect(narrowVerdict.allowed).toBe(false)
    expect(narrowVerdict.blockedReason).toBe('OUTSIDE_OWNER_SCOPE')

    // 显式 protected_paths（含默认 null 回退 .github/workflows/**）与 conservative 均拦
    const protectedNullVerdict = await asRole('keel_control', (c) =>
      evaluateAutoScopeExpansionAuthorizationInTx(c, {
        task: {
          id: taskRow.id,
          repo_id: repoId,
        } as unknown as Parameters<typeof evaluateAutoScopeExpansionAuthorizationInTx>[1]['task'],
        workflowNode: {
          id: nodeRow.id,
          workflow_id: wfCreated.value,
          graph_version: 1,
          route_size: 'S',
          ticket_id: 'GH-502',
          scope_paths: ['src/backend'],
          workflow_scope_paths: ['*'],
          acceptance: ['ok'],
          external_issue: null,
        },
        repoBinding: {
          id: repoId,
          default_scope_paths: ['*'],
          autonomy_preset: 'high_autonomy',
          protected_paths: null,
        } as unknown as Parameters<
          typeof evaluateAutoScopeExpansionAuthorizationInTx
        >[1]['repoBinding'],
        candidatePaths: ['.github/workflows/ci.yml'],
        now: liveNow,
      }),
    )
    expect(protectedNullVerdict.allowed).toBe(false)
    expect(protectedNullVerdict.blockedReason).toBe('PROTECTED_PATH_TOUCHED')

    const conservativeVerdict = await asRole('keel_control', (c) =>
      evaluateAutoScopeExpansionAuthorizationInTx(c, {
        task: {
          id: taskRow.id,
          repo_id: repoId,
        } as unknown as Parameters<typeof evaluateAutoScopeExpansionAuthorizationInTx>[1]['task'],
        workflowNode: {
          id: nodeRow.id,
          workflow_id: wfCreated.value,
          graph_version: 1,
          route_size: 'S',
          ticket_id: 'GH-502',
          scope_paths: ['src/backend'],
          workflow_scope_paths: ['*'],
          acceptance: ['ok'],
          external_issue: null,
        },
        repoBinding: {
          id: repoId,
          default_scope_paths: ['*'],
          autonomy_preset: 'conservative',
          protected_paths: [],
        } as unknown as Parameters<
          typeof evaluateAutoScopeExpansionAuthorizationInTx
        >[1]['repoBinding'],
        candidatePaths: ['web/src/client.ts'],
        now: liveNow,
      }),
    )
    expect(conservativeVerdict.allowed).toBe(false)
    expect(conservativeVerdict.blockedReason).toBe('CONSERVATIVE_MODE_REQUIRES_APPROVAL')

    // 策略撤销后立刻拒绝自动扩圈
    const policy = activePolicies[0]
    if (policy === undefined) throw new Error('missing policy')
    const revoked = await revokeDelegationPolicy(policy.id, 'alice', 'revoke scope', liveNow)
    expect(revoked.ok).toBe(true)
    const afterRevokeVerdict = await asRole('keel_control', (c) =>
      evaluateAutoScopeExpansionAuthorizationInTx(c, {
        task: {
          id: taskRow.id,
          repo_id: repoId,
        } as unknown as Parameters<typeof evaluateAutoScopeExpansionAuthorizationInTx>[1]['task'],
        workflowNode: {
          id: nodeRow.id,
          workflow_id: wfCreated.value,
          graph_version: 1,
          route_size: 'S',
          ticket_id: 'GH-502',
          scope_paths: ['src/backend'],
          workflow_scope_paths: ['*'],
          acceptance: ['ok'],
          external_issue: null,
        },
        repoBinding: {
          id: repoId,
          default_scope_paths: ['*'],
          autonomy_preset: 'high_autonomy',
          protected_paths: [],
        } as unknown as Parameters<
          typeof evaluateAutoScopeExpansionAuthorizationInTx
        >[1]['repoBinding'],
        candidatePaths: ['web/src/client.ts'],
        now: liveNow,
      }),
    )
    expect(afterRevokeVerdict.allowed).toBe(false)
    expect(afterRevokeVerdict.blockedReason).toBe('POLICY_MISSING_OR_REVOKED')

    // #509: high_autonomy 内部本地规则不设默认 max_affected_resources，支持 >64 本地资源并允许显式上限覆盖
    const unlimitedPolicy = buildHighAutonomyDelegationPolicy({
      projectId: repoId,
      remoteUrl: 'https://github.com/acme/repo-509.git',
      defaultBranch: 'main',
      owner: 'alice',
      now: liveNow,
    })
    const localRuleIds = new Set([
      'autonomy-reversible-decisions',
      'autonomy-scope-expansion',
      'autonomy-verify-targeted-rework',
      'autonomy-supervisory-recovery',
    ])
    for (const r of unlimitedPolicy.rules) {
      if (localRuleIds.has(r.id)) {
        expect(r.impact_limits.max_affected_resources).toBeUndefined()
      } else {
        expect(r.impact_limits.max_affected_resources).toBeTypeOf('number')
      }
    }
    const scopes65 = Array.from({ length: 65 }, (_, i) => `packages/pkg-${i}/src`)
    expect(hasDelegatedScopeExpansionAuthority(repoId, scopes65, liveNow, [unlimitedPolicy])).toBe(
      true,
    )

    const ownerCappedPolicy = buildHighAutonomyDelegationPolicy({
      projectId: repoId,
      remoteUrl: 'https://github.com/acme/repo-509.git',
      defaultBranch: 'main',
      owner: 'alice',
      now: liveNow,
      maxLocalAffectedResources: 10,
    })
    expect(
      hasDelegatedScopeExpansionAuthority(repoId, scopes65, liveNow, [ownerCappedPolicy]),
    ).toBe(false)
  })
})
