import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { observeThenEvaluateDelivery } from '../../acceptance/delivery-step.js'
import { registerRepoMain } from '../../cli/register-repo.js'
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
import type { ManagedTicketDecisionRunner } from '../../contracts/managed.js'
import type {
  PullRequestCommitInput,
  PullRequestCommitProvenance,
  PullRequestFile,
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
import { CLAUDE_TOOL_INVENTORY_2_1_314 } from '../../execution/adapters/claude-code.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import type { JstackRoutePackage, TianwenDecision } from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { reconcileUncertainActions, runActionGatewayOnce } from './action-gateway.js'
import { evaluateAutonomyProductionReadiness } from './autonomy-evaluation.js'
import { publishHighAutonomyPolicy } from './autonomy-policy.js'
import { runCheckGatewayOnce } from './check-gateway.js'
import { recoverFailedPrChecks } from './check-rework.js'
import { tickTianwenSupervisor } from './tianwen-supervisor.js'
import { getManagedTicket, tickManagedTicket } from './ticket-runtime.js'
import { ticketEvent } from './ticket-store.js'
import { diffDigest } from './ticket-workspace.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 90_000 })

const run = promisify(execFile)

const TEST_USAGE = {
  tokens_in: 120,
  tokens_out: 60,
  cost_usd: 0.01,
  cost_basis: 'billed' as const,
}

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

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
  await writeFile(join(root, 'src', 'index.ts'), 'export const value = 1\n')
  await git(root, 'add', '-A')
  await git(root, 'commit', '-m', 'initial')
  await git(root, 'remote', 'add', 'origin', remoteUrl)
  await git(root, 'push', '-u', 'origin', 'main')
  return { remote, remoteUrl, root, worktreeRoot }
}

interface FakePrEntry {
  readonly number: number
  readonly url: string
  readonly headBranch: string
  headSha: string
  merged: boolean
  mergeSha: string | null
  checksMode: 'success' | 'not_triggered' | 'failure'
  files: readonly PullRequestFile[]
}

/**
 * 按 PR 编号和分支严格隔离的多任务远端 GitHub 网关模拟器，避免 10 个故障回放场景相互串扰。
 */
class FakeReplayGitHubGateway
  implements
    PullRequestGateway,
    PullRequestStateGateway,
    PullRequestMergeGateway,
    RequiredCheckGateway
{
  private nextPrNumber = 100
  private readonly byBranch = new Map<string, FakePrEntry>()
  private readonly byNumber = new Map<number, FakePrEntry>()
  readonly createCalls: PullRequestInput[] = []
  readonly mergeCalls: PullRequestMergeInput[] = []
  readonly deletedBranches: string[] = []
  failNextCreatePrAfterRecordingBranch: string | null = null

  constructor(private readonly bareRemotePath: string) {}

  uniquePrCount(): number {
    return this.byNumber.size
  }

  private async remoteHeadSha(branch: string): Promise<string | null> {
    try {
      return await run(
        'git',
        [
          '--git-dir',
          this.bareRemotePath,
          'rev-parse',
          '--verify',
          `refs/heads/${branch}^{commit}`,
        ],
        { encoding: 'utf8' },
      ).then((r) => r.stdout.trim())
    } catch {
      return null
    }
  }

  getByBranch(branch: string): FakePrEntry | undefined {
    return this.byBranch.get(branch)
  }

  setChecksMode(branch: string, mode: 'success' | 'not_triggered' | 'failure'): void {
    const entry = this.byBranch.get(branch)
    if (entry !== undefined) entry.checksMode = mode
  }

  setFiles(branch: string, files: readonly PullRequestFile[]): void {
    const entry = this.byBranch.get(branch)
    if (entry !== undefined) entry.files = files
  }

  recordExistingRemotePr(headBranch: string, headSha: string): FakePrEntry {
    const existing = this.byBranch.get(headBranch)
    if (existing !== undefined) {
      existing.headSha = headSha
      return existing
    }
    const number = this.nextPrNumber++
    const entry: FakePrEntry = {
      number,
      url: `https://github.com/acme/autonomy/pull/${number}`,
      headBranch,
      headSha,
      merged: false,
      mergeSha: null,
      checksMode: 'success',
      files: [],
    }
    this.byBranch.set(headBranch, entry)
    this.byNumber.set(number, entry)
    return entry
  }

  async createPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo>> {
    this.createCalls.push(input)
    const remoteSha = (await this.remoteHeadSha(input.headBranch)) ?? ''
    const existing = this.byBranch.get(input.headBranch)
    if (existing !== undefined) {
      existing.headSha = remoteSha
      if (this.failNextCreatePrAfterRecordingBranch === input.headBranch) {
        this.failNextCreatePrAfterRecordingBranch = null
        return err(
          makeError('HARNESS_UNAVAILABLE', 'simulated gateway timeout after remote PR creation'),
        )
      }
      return ok({ number: existing.number, url: existing.url, created: false })
    }
    const entry = this.recordExistingRemotePr(input.headBranch, remoteSha)
    if (this.failNextCreatePrAfterRecordingBranch === input.headBranch) {
      this.failNextCreatePrAfterRecordingBranch = null
      return err(
        makeError('HARNESS_UNAVAILABLE', 'simulated gateway timeout after remote PR creation'),
      )
    }
    return ok({ number: entry.number, url: entry.url, created: true })
  }

  async findExistingPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo | null>> {
    const entry = this.byBranch.get(input.headBranch)
    if (entry === undefined) return ok(null)
    if (input.expectedHeadSha !== undefined && entry.headSha !== input.expectedHeadSha)
      return err(makeError('CONFLICT', 'synthetic PR head differs from the intent'))
    return ok({ number: entry.number, url: entry.url, created: false })
  }

  async findOpenPullRequest(input: {
    readonly remoteUrl: string
    readonly baseBranch: string
    readonly headBranch: string
  }): Promise<Result<PullRequestInfo | null>> {
    const entry = this.byBranch.get(input.headBranch)
    if (entry === undefined || entry.merged) return ok(null)
    return ok({ number: entry.number, url: entry.url, created: false })
  }

  async getPullRequest(input: PullRequestStateInput): Promise<Result<PullRequestState>> {
    const entry = this.byNumber.get(input.number)
    if (entry === undefined) return err(makeError('NOT_FOUND', `missing PR #${input.number}`))
    const liveSha = (await this.remoteHeadSha(entry.headBranch)) ?? entry.headSha
    return ok({
      number: entry.number,
      url: entry.url,
      state: entry.merged ? 'closed' : 'open',
      merged: entry.merged,
      mergedAt: entry.merged ? new Date().toISOString() : null,
      mergeSha: entry.mergeSha,
      closedAt: entry.merged ? new Date().toISOString() : null,
      headSha: liveSha,
      headBranch: entry.headBranch,
      baseBranch: 'main',
      mergeableState: 'clean',
    })
  }

  async listPullRequestFiles(
    input: PullRequestStateInput,
  ): Promise<Result<readonly PullRequestFile[]>> {
    const entry = this.byNumber.get(input.number)
    return ok(entry?.files ?? [])
  }

  async inspectCommit(input: PullRequestCommitInput): Promise<Result<PullRequestCommitProvenance>> {
    return ok({
      sha: input.sha,
      authorLogin: 'keel-executor',
      committerLogin: 'keel-executor',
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
    const entry = this.byNumber.get(input.prNumber)
    if (entry === undefined) return err(makeError('NOT_FOUND', `missing PR #${input.prNumber}`))
    const actualHead = (await this.remoteHeadSha(entry.headBranch)) ?? entry.headSha
    if (input.expectedHeadSha !== undefined && actualHead !== input.expectedHeadSha) {
      return err(
        makeError(
          'CONFLICT',
          `PR_HEAD_DRIFT: PR #${input.prNumber} head SHA ${actualHead} 与目标 SHA ${input.expectedHeadSha} 不一致`,
        ),
      )
    }
    const sha = actualHead
    if (entry.checksMode === 'not_triggered') {
      return ok({
        repoId: input.repoId,
        repo: 'acme/autonomy',
        remoteUrl: input.remoteUrl,
        prNumber: input.prNumber,
        prUrl: entry.url,
        prState: 'open',
        prMergeable: true,
        prMergeableState: 'clean',
        headBranch: entry.headBranch,
        baseBranch: 'main',
        headSha: sha,
        observedAt: input.observedAt,
        checks: [],
      })
    }
    const checks: readonly RequiredCheckFact[] = [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: entry.checksMode === 'failure' ? 'failure' : 'success',
        externalId: `cr-${sha.slice(0, 8)}`,
        detailsUrl: 'https://github.com/acme/autonomy/runs/1',
      },
    ]
    return ok({
      repoId: input.repoId,
      repo: 'acme/autonomy',
      remoteUrl: input.remoteUrl,
      prNumber: input.prNumber,
      prUrl: entry.url,
      prState: 'open',
      prMergeable: true,
      prMergeableState: 'clean',
      headBranch: entry.headBranch,
      baseBranch: 'main',
      headSha: sha,
      observedAt: input.observedAt,
      checks,
    })
  }

  async mergePullRequest(input: PullRequestMergeInput): Promise<Result<PullRequestMergeResult>> {
    this.mergeCalls.push(input)
    const entry = this.byNumber.get(input.prNumber)
    if (entry !== undefined) {
      entry.merged = true
      entry.mergeSha = 'e'.repeat(40)
    }
    return ok({
      merged: true,
      sha: 'e'.repeat(40),
      message: 'Pull Request successfully merged',
    })
  }

  async deleteBranch(input: DeleteBranchInput): Promise<Result<boolean>> {
    this.deletedBranches.push(input.branch)
    return ok(true)
  }
}

function makeSupervisorDecideMock(input: {
  readonly policyId: string
  readonly policyVersion: number
  readonly action: 'rework' | 'reset_worktree'
}): ManagedTicketDecisionRunner {
  return async (req) => {
    const parsed = JSON.parse(
      req.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
    ) as {
      request: { options: readonly { readonly id: string; readonly text: string }[] }
    }
    const opt = parsed.request.options.find((o) => o.text.startsWith(`${input.action}:`))
    return {
      ok: true,
      value: {
        usage: TEST_USAGE,
        output: {
          recommendation: 'answer',
          ...(opt === undefined ? {} : { answer_option_id: opt.id }),
          operator_summary: `天问建议通过 ${input.action} 恢复当前任务。`,
          rationale: `基于当前授权策略与现场事实，推荐 ${input.action}。`,
          basis_refs: [
            { kind: 'delegation_policy', id: input.policyId, version: input.policyVersion },
          ],
          assumptions: ['恢复动作符合项目授权与工作区隔离边界'],
          alternatives: ['升级人工确认并手工处理'],
          unresolved_conflicts: [],
          missing_authority: [],
          validation_plan: '恢复后运行既定 stage 与门禁验证结果',
          rollback_plan: '保留 refs/keel/backups/ 与基线提交可回退',
          supervision_plan: {
            fault_class:
              input.action === 'reset_worktree' ? 'worktree_anomaly' : 'stalled_execution',
            root_cause_code: `replay.${input.action}`,
            diagnosis: '隔离故障回放触发自愈恢复',
            guidance: '严格输出合法 stage JSON 并完成干净提交，推进 verify/review/land',
            expected_effect: '恢复自动执行至 DONE',
            rescue_budget: { max_rescue_attempts: 2, max_extra_stage_attempts: 2 },
            rollback_method: '保留 refs/keel/backups/ 与基线提交可回退',
            recommended_action: input.action,
          },
        } as unknown as TianwenDecision,
      },
    }
  }
}

function createScenarioWorker(input: {
  readonly fileRelPath: string
  readonly gateway: FakeReplayGitHubGateway
  readonly scopes?: readonly string[]
  readonly failFirstExecuteWithProtocolError?: boolean
  readonly fixSuffixOnSecondExecute?: boolean
}): ManagedWorkflowWorker {
  let executeCalls = 0
  return {
    harness: 'claude-code',
    toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
    verifyTimeoutMs: 5_000,
    maxRunMs: 15_000,
    pullRequests: input.gateway,
    plan: async () => {
      const base = fixtureRoutePlan('XS', 1)
      const first = base.tickets[0]
      if (first === undefined) throw new Error('missing ticket')
      return {
        ok: true,
        value: {
          usage: TEST_USAGE,
          output: {
            ...base,
            tickets: [
              {
                ...first,
                title: `场景任务 ${input.fileRelPath}`,
                scope_paths: [...(input.scopes ?? ['src'])],
              },
            ],
          },
        },
      }
    },
    run: async (stageInput) => {
      if (stageInput.stage === 'execute') {
        executeCalls += 1
        if (input.failFirstExecuteWithProtocolError === true && executeCalls === 1) {
          return {
            ok: true,
            value: {
              usage: TEST_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'simulated mismatched stage protocol envelope',
                worktree_head: stageInput.input_commit,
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
        const targetAbs = join(stageInput.workspace_path, input.fileRelPath)
        await mkdir(dirname(targetAbs), { recursive: true })
        await writeFile(targetAbs, `export const scenario_${executeCalls} = "${Date.now()}"\n`)
        await git(stageInput.workspace_path, 'add', '-A')
        await git(
          stageInput.workspace_path,
          '-c',
          'user.name=Keel Test',
          '-c',
          'user.email=keel@example.test',
          'commit',
          '-m',
          `feat: replay execute #${executeCalls}`,
        )
        const head = await git(stageInput.workspace_path, 'rev-parse', 'HEAD')
        return {
          ok: true,
          value: {
            usage: TEST_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'execute',
              status: 'completed',
              summary: '提交场景变更',
              commit: head,
              worktree_head: head,
            },
          },
        }
      }
      if (stageInput.stage === 'verify') {
        return {
          ok: true,
          value: {
            usage: TEST_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'verify',
              status: 'completed',
              summary: '验证通过',
              worktree_head: stageInput.input_commit,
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
      if (stageInput.stage === 'review') {
        const digest = await diffDigest(
          stageInput.workspace_path,
          stageInput.baseline_commit,
          stageInput.input_commit,
        )
        if (!digest.ok) throw new Error(digest.error.detail)
        return {
          ok: true,
          value: {
            usage: TEST_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'review',
              status: 'completed',
              summary: '评审通过',
              review: {
                reviewed_commit: stageInput.input_commit,
                diff_digest: digest.value,
                findings: [],
              },
            },
          },
        }
      }
      const branch = await git(stageInput.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
      return {
        ok: true,
        value: {
          usage: TEST_USAGE,
          output: {
            schema_version: '1.0',
            stage: 'land',
            status: 'completed',
            summary: '交付推送 PR',
            land: {
              branch,
              commit: stageInput.input_commit,
              action_intent: {
                kind: 'push_and_pr',
                remote: 'origin',
                pr_title: `Replay ${input.fileRelPath}`,
                pr_body: `Replay scenario for ${input.fileRelPath}`,
              },
            },
          },
        },
      }
    },
  }
}

async function materializeSingleWorkflow(input: {
  readonly dir: string
  readonly repoId: string
  readonly pkgPath: string
  readonly worktreeRoot: string
  readonly title: string
  readonly worker: ManagedWorkflowWorker
  readonly scopes?: readonly string[]
}): Promise<{ readonly workflowId: string; readonly taskId: string; readonly branch: string }> {
  const created = await createManagedWorkflow(input.repoId, input.pkgPath, input.title, {
    scopePaths: [...(input.scopes ?? ['src'])],
    worktreeRoot: input.worktreeRoot,
  })
  if (!created.ok) throw new Error(created.error.detail)
  const workflowId = created.value
  await tickManagedWorkflow(input.worker, workflowId, { inlineTicket: false })
  await tickManagedWorkflow(input.worker, workflowId, { inlineTicket: false })
  const node = (
    await asOwner((c) =>
      c.query<{ ticket_task_id: string }>(
        'SELECT ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1 LIMIT 1',
        [workflowId],
      ),
    )
  ).rows[0]
  if (node?.ticket_task_id === undefined) throw new Error('missing ticket task id')
  const task = await getManagedTicket(node.ticket_task_id)
  if (!task.ok) throw new Error(task.error.detail)
  const branch = await git(task.value.worktree_path, 'rev-parse', '--abbrev-ref', 'HEAD')
  return { workflowId, taskId: node.ticket_task_id, branch }
}

async function driveTaskUntilStatus(
  workflowId: string,
  worker: ManagedWorkflowWorker,
  stopStatuses: ReadonlySet<string>,
  maxTicks = 10,
): Promise<string> {
  let lastStatus = 'UNKNOWN'
  for (let i = 0; i < maxTicks; i++) {
    const res = await tickManagedWorkflow(worker, workflowId, { inlineTicket: true })
    if (!res.ok) throw new Error(res.error.detail)
    lastStatus = res.value?.status ?? lastStatus
    if (stopStatuses.has(lastStatus)) return lastStatus
  }
  return lastStatus
}

async function finishPrToDone(input: {
  readonly workflowId: string
  readonly taskId: string
  readonly worker: ManagedWorkflowWorker
  readonly gateway: FakeReplayGitHubGateway
  readonly nowOffsetMs?: number
}): Promise<string> {
  const push = new GitCliPushGateway(null)
  const t0 = new Date(Date.now() - (input.nowOffsetMs ?? 20_000)).toISOString()
  const actionRes = await runActionGatewayOnce({
    push,
    pullRequests: input.gateway,
    now: () => t0,
    checkTimeoutMs: 60_000,
  })
  if (!actionRes.ok) throw new Error(actionRes.error.detail)

  const checkRes = await observeThenEvaluateDelivery(
    {
      checks: input.gateway,

      pollIntervalMs: 1_000,
      now: () => new Date(Date.now() - 10_000).toISOString(),
    },
    { pullRequestStates: input.gateway },
  )
  if (!checkRes.ok) throw new Error(checkRes.error.detail)

  const afterCheck = await getManagedTicket(input.taskId)
  if (!afterCheck.ok) throw new Error(afterCheck.error.detail)
  if (afterCheck.value.status === 'WAITING_HUMAN') {
    return 'WAITING_HUMAN'
  }

  // runActionGatewayOnce executes queued merge_pr -> MERGED
  const mergeRes = await runActionGatewayOnce({
    push,
    pullRequests: input.gateway,
    now: () => new Date(Date.now() - 5_000).toISOString(),
  })
  if (!mergeRes.ok) throw new Error(mergeRes.error.detail)

  const archived = await tickManagedWorkflow(input.worker, input.workflowId)
  if (!archived.ok) throw new Error(archived.error.detail)
  const finalTask = await getManagedTicket(input.taskId)
  if (!finalTask.ok) throw new Error(finalTask.error.detail)
  if (finalTask.value.status === 'PAUSED') {
    throw new Error(`unexpected PAUSED (${input.taskId}): ${finalTask.value.last_error}`)
  }
  return finalTask.value.status
}

describe('10 大故障类型隔离 E2E 回放与 99% 评测验证 (#365)', () => {
  it('覆盖正常交付 + 8 类可恢复故障全部无人恢复至 DONE + 1 类真实红线精确停在 WAITING_HUMAN', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-fault-replay-'))
    const fixture = await initGitFixture(dir)

    const BASE_TIME = new Date(Date.now() - 600_000).toISOString()

    // 1. 注册 high-autonomy 仓库（valid_from 设在 10 分钟前，确保过去相对检查时间与当前时钟均在授权期内）
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await registerRepoMain([
      fixture.remoteUrl,
      '--default-branch',
      'main',
      '--local-path',
      fixture.root,
    ])
    vi.restoreAllMocks()
    process.exitCode = undefined

    const repoRow = (
      await asOwner((c) =>
        c.query<{ id: string }>('SELECT id FROM repo WHERE remote_url=$1', [fixture.remoteUrl]),
      )
    ).rows[0]
    if (repoRow === undefined) throw new Error('missing repo')
    const repoId = repoRow.id
    await asOwner((c) =>
      c.query(
        `UPDATE repo
         SET autonomy_preset='high_autonomy',
             protected_paths='[".github/workflows/**"]'::jsonb
         WHERE id=$1`,
        [repoId],
      ),
    )

    const published = await publishHighAutonomyPolicy({
      projectId: repoId,
      owner: 'owner-replay',
      now: BASE_TIME,
      requiredChecks: ['ci/test'],
    })
    if (!published.ok) throw new Error(published.error.detail)
    const policy = published.value

    const pkg = fixtureRoutePackage({ completionTarget: 'merged' }) as unknown as JstackRoutePackage
    const pkgPath = join(dir, 'route-pkg.json')
    await writeFile(pkgPath, JSON.stringify(pkg))

    const gateway = new FakeReplayGitHubGateway(fixture.remote)
    const push = new GitCliPushGateway(null)

    // ── 场景 1: 正常 high-autonomy 任务无人工直达 DONE ──
    const w1 = createScenarioWorker({ fileRelPath: 'src/s1-normal.ts', gateway })
    const s1 = await materializeSingleWorkflow({
      dir,
      repoId,
      pkgPath,
      worktreeRoot: fixture.worktreeRoot,
      title: '场景1 正常无人值守交付',
      worker: w1,
    })
    await driveTaskUntilStatus(s1.workflowId, w1, new Set(['WAITING_GATEWAY']))
    expect(
      await finishPrToDone({ workflowId: s1.workflowId, taskId: s1.taskId, worker: w1, gateway }),
    ).toBe('DONE')

    // ── 场景 2: 安全 PR 分支 head drift (#361 MT-056) -> 自动对账重验证 -> DONE ──
    const w2 = createScenarioWorker({ fileRelPath: 'src/s2-head-drift.ts', gateway })
    const s2 = await materializeSingleWorkflow({
      dir,
      repoId,
      pkgPath,
      worktreeRoot: fixture.worktreeRoot,
      title: '场景2 PR 分支安全前移漂移',
      worker: w2,
    })
    await driveTaskUntilStatus(s2.workflowId, w2, new Set(['WAITING_GATEWAY']))
    const push2 = await runActionGatewayOnce({
      push,
      pullRequests: gateway,
      now: () => new Date(Date.now() - 60_000).toISOString(),
    })
    if (!push2.ok) throw new Error(push2.error.detail)
    // 远端协作分支安全追加一个 scope 内 commit，触发 PR_HEAD_DRIFT
    const clone2 = join(dir, 'remote-clone-2')
    await run('git', ['clone', '--branch', s2.branch, fixture.remoteUrl, clone2])
    await writeFile(join(clone2, 'src', 's2-colleague.ts'), 'export const drifted = true\n')
    await git(clone2, 'add', 'src/s2-colleague.ts')
    await git(
      clone2,
      '-c',
      'user.name=Keel Managed Executor',
      '-c',
      'user.email=keel-managed@invalid',
      'commit',
      '-m',
      'fix: colleague fast-forward commit',
    )
    await git(clone2, 'push', 'origin', s2.branch)
    await observeThenEvaluateDelivery(
      {
        checks: gateway,

        pollIntervalMs: 1_000,
        now: () => new Date(Date.now() - 50_000).toISOString(),
      },
      { pullRequestStates: gateway },
    )
    const driftObs = await observeThenEvaluateDelivery(
      {
        checks: gateway,

        pollIntervalMs: 1_000,
        now: () => new Date(Date.now() - 40_000).toISOString(),
      },
      { pullRequestStates: gateway },
    )
    expect(driftObs.ok && driftObs.value?.status).toBe('FAILED')
    const driftRecover = await recoverFailedPrChecks({
      taskId: s2.taskId,
      pullRequestStates: gateway,
      now: () => new Date(Date.now() - 30_000).toISOString(),
    })
    expect(driftRecover.ok && driftRecover.value?.status).toBe('READY')
    await driveTaskUntilStatus(s2.workflowId, w2, new Set(['WAITING_GATEWAY']))
    expect(
      await finishPrToDone({ workflowId: s2.workflowId, taskId: s2.taskId, worker: w2, gateway }),
    ).toBe('DONE')

    // ── 场景 3: CI CHECK_NOT_TRIGGERED -> MT-059 单次自动重观测 -> checks pass -> DONE ──
    const w3 = createScenarioWorker({ fileRelPath: 'src/s3-ci-untriggered.ts', gateway })
    const s3 = await materializeSingleWorkflow({
      dir,
      repoId,
      pkgPath,
      worktreeRoot: fixture.worktreeRoot,
      title: '场景3 CI 偶发未触发自动重观测',
      worker: w3,
    })
    await driveTaskUntilStatus(s3.workflowId, w3, new Set(['WAITING_GATEWAY']))
    await runActionGatewayOnce({
      push,
      pullRequests: gateway,
      now: () => new Date(Date.now() - 180_000).toISOString(),
    })
    gateway.setChecksMode(s3.branch, 'not_triggered')
    await runCheckGatewayOnce({
      checks: gateway,
      pollIntervalMs: 1_000,
      untriggeredTimeoutMs: 60_000,
      now: () => new Date(Date.now() - 160_000).toISOString(),
    })
    const untriggeredFail = await runCheckGatewayOnce({
      checks: gateway,
      pollIntervalMs: 1_000,
      untriggeredTimeoutMs: 60_000,
      now: () => new Date(Date.now() - 80_000).toISOString(),
    })
    expect(untriggeredFail.ok && untriggeredFail.value?.status).toBe('FAILED')
    const reobserve = await recoverFailedPrChecks({
      taskId: s3.taskId,
      pullRequestStates: gateway,
      now: () => new Date(Date.now() - 70_000).toISOString(),
    })
    expect(reobserve).toEqual({
      ok: true,
      value: { taskId: s3.taskId, status: 'CHECKING', stage: 'land' },
    })
    gateway.setChecksMode(s3.branch, 'success')
    await observeThenEvaluateDelivery(
      {
        checks: gateway,

        now: () => new Date(Date.now() - 15_000).toISOString(),
      },
      { pullRequestStates: gateway },
    )
    await runActionGatewayOnce({
      push,
      pullRequests: gateway,
      now: () => new Date(Date.now() - 5_000).toISOString(),
    })
    await tickManagedWorkflow(w3, s3.workflowId)
    const afterS3 = await getManagedTicket(s3.taskId)
    expect(afterS3.ok && afterS3.value.status).toBe('DONE')

    // ── 场景 4: 阶段 PROTOCOL_ERROR 自动暂停 -> 天问监督诊断 rework 恢复 -> DONE ──
    const w4 = createScenarioWorker({
      fileRelPath: 'src/s4-protocol.ts',
      gateway,
      failFirstExecuteWithProtocolError: true,
    })
    const s4 = await materializeSingleWorkflow({
      dir,
      repoId,
      pkgPath,
      worktreeRoot: fixture.worktreeRoot,
      title: '场景4 PROTOCOL_ERROR 协议错误自动救援',
      worker: w4,
    })
    await tickManagedTicket(w4, s4.taskId)
    const paused4 = await getManagedTicket(s4.taskId)
    expect(paused4.ok && paused4.value.status).toBe('PAUSED')
    const rescue4 = await tickTianwenSupervisor(
      {
        decide: makeSupervisorDecideMock({
          policyId: policy.id,
          policyVersion: policy.version,
          action: 'rework',
        }),
      },
      { taskId: s4.taskId },
    )
    expect(rescue4.ok && rescue4.value?.kind).toBe('rescued')
    await driveTaskUntilStatus(s4.workflowId, w4, new Set(['WAITING_GATEWAY']))
    expect(
      await finishPrToDone({ workflowId: s4.workflowId, taskId: s4.taskId, worker: w4, gateway }),
    ).toBe('DONE')

    // ── 场景 5: worktree 脏/漂移自动暂停 -> 天问监督 reset_worktree(带 refs/keel/backups/) -> DONE ──
    const w5 = createScenarioWorker({ fileRelPath: 'src/s5-worktree.ts', gateway })
    const s5 = await materializeSingleWorkflow({
      dir,
      repoId,
      pkgPath,
      worktreeRoot: fixture.worktreeRoot,
      title: '场景5 worktree 脏现场备份重置救援',
      worker: w5,
    })
    const t5Init = await getManagedTicket(s5.taskId)
    if (!t5Init.ok) throw new Error('missing s5')
    await writeFile(join(t5Init.value.worktree_path, 'dirty-leftover.txt'), 'uncommitted wip\n')
    await tickManagedTicket(w5, s5.taskId)
    const paused5 = await getManagedTicket(s5.taskId)
    expect(paused5.ok && paused5.value.status).toBe('PAUSED')
    const rescue5 = await tickTianwenSupervisor(
      {
        decide: makeSupervisorDecideMock({
          policyId: policy.id,
          policyVersion: policy.version,
          action: 'reset_worktree',
        }),
      },
      { taskId: s5.taskId },
    )
    expect(rescue5.ok && rescue5.value?.action).toBe('reset_worktree')
    await driveTaskUntilStatus(s5.workflowId, w5, new Set(['WAITING_GATEWAY']))
    expect(
      await finishPrToDone({ workflowId: s5.workflowId, taskId: s5.taskId, worker: w5, gateway }),
    ).toBe('DONE')

    // ── 场景 6: PR CHECK_RED (failure) -> MT-016 自动返工 execute 修复并二次过检 -> DONE ──
    const w6 = createScenarioWorker({ fileRelPath: 'src/s6-ci-red.ts', gateway })
    const s6 = await materializeSingleWorkflow({
      dir,
      repoId,
      pkgPath,
      worktreeRoot: fixture.worktreeRoot,
      title: '场景6 CI 失败自动返工修复',
      worker: w6,
    })
    await driveTaskUntilStatus(s6.workflowId, w6, new Set(['WAITING_GATEWAY']))
    await runActionGatewayOnce({
      push,
      pullRequests: gateway,
      now: () => new Date(Date.now() - 90_000).toISOString(),
    })
    gateway.setChecksMode(s6.branch, 'failure')
    const redFail = await observeThenEvaluateDelivery(
      {
        checks: gateway,

        now: () => new Date(Date.now() - 80_000).toISOString(),
      },
      { pullRequestStates: gateway },
    )
    expect(redFail.ok && redFail.value?.status).toBe('FAILED')
    const rework6 = await recoverFailedPrChecks({
      taskId: s6.taskId,
      pullRequestStates: gateway,
      now: () => new Date(Date.now() - 70_000).toISOString(),
    })
    expect(rework6.ok && rework6.value?.status).toBe('READY')
    const afterRework6 = await getManagedTicket(s6.taskId)
    expect(afterRework6.ok && afterRework6.value.current_stage).toBe('execute')
    gateway.setChecksMode(s6.branch, 'success')
    await driveTaskUntilStatus(s6.workflowId, w6, new Set(['WAITING_GATEWAY']))
    expect(
      await finishPrToDone({ workflowId: s6.workflowId, taskId: s6.taskId, worker: w6, gateway }),
    ).toBe('DONE')

    // ── 场景 7: 进程重启 / 租约过期卡在 RUNNING -> 天问监督确定性摘除租约接管 -> DONE ──
    const w7 = createScenarioWorker({ fileRelPath: 'src/s7-lease.ts', gateway })
    const s7 = await materializeSingleWorkflow({
      dir,
      repoId,
      pkgPath,
      worktreeRoot: fixture.worktreeRoot,
      title: '场景7 进程崩毁租约过期接管',
      worker: w7,
    })
    await asRole('keel_control', (c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET status='RUNNING', lease_token=$2, lease_until=clock_timestamp() - interval '120 seconds'
         WHERE id=$1`,
        [s7.taskId, randomUUID()],
      ),
    )
    const rescue7 = await tickTianwenSupervisor(
      {
        decide: makeSupervisorDecideMock({
          policyId: policy.id,
          policyVersion: policy.version,
          action: 'rework',
        }),
      },
      { taskId: s7.taskId },
    )
    expect(rescue7.ok && rescue7.value?.kind).toBe('rescued')
    await driveTaskUntilStatus(s7.workflowId, w7, new Set(['WAITING_GATEWAY']))
    expect(
      await finishPrToDone({ workflowId: s7.workflowId, taskId: s7.taskId, worker: w7, gateway }),
    ).toBe('DONE')

    // ── 场景 8: UNCERTAIN 外部 push_and_pr 对账复用既有 PR，绝不重复建 PR -> DONE ──
    const w8 = createScenarioWorker({ fileRelPath: 'src/s8-uncertain.ts', gateway })
    const s8 = await materializeSingleWorkflow({
      dir,
      repoId,
      pkgPath,
      worktreeRoot: fixture.worktreeRoot,
      title: '场景8 外部 push_and_pr UNCERTAIN 对账不重PR',
      worker: w8,
    })
    await driveTaskUntilStatus(s8.workflowId, w8, new Set(['WAITING_GATEWAY']))
    // 模拟真实外部动作推分支+建 PR 已落到远端但建 PR 应答超时，使 outbox 合法进入 UNCERTAIN
    gateway.failNextCreatePrAfterRecordingBranch = s8.branch
    const uncertainAct = await runActionGatewayOnce({
      push,
      pullRequests: gateway,
      now: () => new Date(Date.now() - 35_000).toISOString(),
    })
    expect(uncertainAct.ok && uncertainAct.value?.status).toBe('UNCERTAIN')
    const prTotalBefore = gateway.uniquePrCount()
    const createCallsBefore = gateway.createCalls.length
    const reconRes = await reconcileUncertainActions({
      push,
      pullRequests: gateway,
      now: () => new Date(Date.now() - 25_000).toISOString(),
    })
    expect(reconRes.ok).toBe(true)
    expect(gateway.uniquePrCount()).toBe(prTotalBefore)
    expect(gateway.createCalls).toHaveLength(createCallsBefore)
    await observeThenEvaluateDelivery(
      {
        checks: gateway,

        now: () => new Date(Date.now() - 10_000).toISOString(),
      },
      { pullRequestStates: gateway },
    )
    await runActionGatewayOnce({
      push,
      pullRequests: gateway,
      now: () => new Date(Date.now() - 5_000).toISOString(),
    })
    await tickManagedWorkflow(w8, s8.workflowId)
    const afterS8 = await getManagedTicket(s8.taskId)
    expect(afterS8.ok && afterS8.value.status).toBe('DONE')

    // ── 场景 9: 无 DecisionRequest 的纯卡住 PAUSED 任务 -> 天问主动诊断救援 -> DONE ──
    const w9 = createScenarioWorker({ fileRelPath: 'src/s9-stuck-paused.ts', gateway })
    const s9 = await materializeSingleWorkflow({
      dir,
      repoId,
      pkgPath,
      worktreeRoot: fixture.worktreeRoot,
      title: '场景9 无决策请求僵死 PAUSED 自动诊断救援',
      worker: w9,
    })
    await asRole('keel_control', async (c) => {
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', last_error='STALL_DETECTED: worker exited without decision request'
         WHERE id=$1`,
        [s9.taskId],
      )
      await ticketEvent(c, s9.taskId, 'ManagedTicketPaused', {
        code: 'STALL_DETECTED',
        detail: 'worker exited without decision request',
      })
    })
    const rescue9 = await tickTianwenSupervisor(
      {
        decide: makeSupervisorDecideMock({
          policyId: policy.id,
          policyVersion: policy.version,
          action: 'rework',
        }),
      },
      { taskId: s9.taskId },
    )
    expect(rescue9.ok && rescue9.value?.kind).toBe('rescued')
    await driveTaskUntilStatus(s9.workflowId, w9, new Set(['WAITING_GATEWAY']))
    expect(
      await finishPrToDone({ workflowId: s9.workflowId, taskId: s9.taskId, worker: w9, gateway }),
    ).toBe('DONE')

    // ── 场景 10: 真实敏感路径红线 (.github/workflows/ci.yml) -> merge_pr 安全停在 WAITING_HUMAN ──
    const w10 = createScenarioWorker({
      fileRelPath: '.github/workflows/ci.yml',
      scopes: ['.github/workflows', 'src'],
      gateway,
    })
    const s10 = await materializeSingleWorkflow({
      dir,
      repoId,
      pkgPath,
      worktreeRoot: fixture.worktreeRoot,
      title: '场景10 保护路径红线自动停靠人工确认',
      worker: w10,
      scopes: ['.github/workflows', 'src'],
    })
    await driveTaskUntilStatus(s10.workflowId, w10, new Set(['WAITING_GATEWAY']))
    await runActionGatewayOnce({
      push,
      pullRequests: gateway,
      now: () => new Date(Date.now() - 20_000).toISOString(),
    })
    gateway.setFiles(s10.branch, [
      {
        filename: '.github/workflows/ci.yml',
        previousFilename: null,
      },
    ])
    await observeThenEvaluateDelivery(
      {
        checks: gateway,

        now: () => new Date(Date.now() - 10_000).toISOString(),
      },
      { pullRequestStates: gateway },
    )
    const afterS10 = await getManagedTicket(s10.taskId)
    expect(afterS10.ok && afterS10.value.status).toBe('WAITING_HUMAN')
    expect(afterS10.ok && afterS10.value.last_error).toContain('REDLINE_DOWNGRADE')

    // ── 最终评测投影与诚实裁决断言（跨越 24h 固定 SLO 到期线）──
    const afterSloIso = new Date(Date.now() + 25 * 3_600_000).toISOString()
    const report = await evaluateAutonomyProductionReadiness({
      repoId,
      since: BASE_TIME,
      until: afterSloIso,
      now: () => afterSloIso,
    })
    expect(report.cohorts.authorized_cohort.matured_tasks).toBe(10)
    expect(report.cohorts.authorized_cohort.delivered_unattended).toBe(9)
    expect(report.cohorts.authorized_cohort.waiting_human).toBe(1)
    expect(report.cohorts.authorized_cohort.permanently_stuck_tasks.count).toBe(0)
    expect(report.cohorts.authorized_cohort.cost_and_quality.unauthorized_high_risk_actions).toBe(0)
    expect(report.cohorts.authorized_cohort.cost_and_quality.quality_gate_bypasses).toBe(0)
    expect(report.cohorts.authorized_cohort.auto_rescue.succeeded).toBeGreaterThanOrEqual(7)
    expect(report.human_requests).toHaveLength(1)
    expect(report.human_requests[0]?.actual_risk).toBe('redline')
    expect(report.human_requests[0]?.avoidable).toBe(false)
    // 严格诚实性：10 个场景样本即使 9/10 自动交付、1 个红线正当拦截，仍绝不假称生产 99% 已达标
    expect(report.verdict).toBe('INSUFFICIENT_SAMPLE')
    expect(report.sample_gap.tasks_remaining).toBe(290)
  })
})
