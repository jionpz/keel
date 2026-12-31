import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerRepoMain } from '../../cli/register-repo.js'
import { ok, type Result } from '../../contracts/errors.js'
import type {
  PullRequestGateway,
  PullRequestInfo,
  PullRequestInput,
} from '../../contracts/git-provider.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import type {
  RequiredCheckFact,
  RequiredCheckGateway,
  RequiredCheckObservationInput,
  RequiredCheckSnapshot,
} from '../../contracts/required-checks.js'
import { ZERO_USAGE } from '../../contracts/types.js'
import { CLAUDE_TOOL_INVENTORY_2_1_314 } from '../../execution/adapters/claude-code.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import type {
  DecisionRequest,
  JstackRoutePackage,
  TianwenDecision,
} from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'
import {
  fixtureReviewEvidence,
  fixtureRoutePackage,
  fixtureRoutePlan,
} from '../../test-support/route-test-utils.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { publishHighAutonomyPolicy } from './autonomy-policy.js'
import { runCheckGatewayOnce } from './check-gateway.js'
import { answerCheckReobservation, requestCheckReobservation } from './check-recovery.js'
import { recoverFailedPrChecks } from './check-rework.js'
import { listCheckEvidence } from './check-store.js'
import {
  answerManagedTicketDecision,
  getDecisionRequest,
  listDelegationPolicies,
  listProjectDecisions,
  overrideManagedTicketDecision,
  revokeProjectDecision,
} from './decision-store.js'
import { evaluateAndQueueMergeForReadyTicket } from './merge-controller.js'
import { syncWaitingHumanPrState } from './pr-waiting-human-sync.js'
import { applyManagedRecovery, diagnoseManagedRecovery } from './recovery-diagnosis.js'
import { extractStageObligationSnapshot } from './requirement-obligations.js'
import { resetSupervisorScanCursor, tickTianwenSupervisor } from './tianwen-supervisor.js'
import { resumeManagedTicket } from './ticket-control.js'
import { getManagedTicket, type ManagedTicketWorker, tickManagedTicket } from './ticket-runtime.js'
import { diffDigest } from './ticket-workspace.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 60_000 })

const run = promisify(execFile)

function makeClockWindow() {
  const baseMs = Date.now() - 180_000
  return {
    policyAt: new Date(baseMs - 60_000).toISOString(),
    t0: new Date(baseMs).toISOString(),
    t1: new Date(baseMs + 60_000).toISOString(),
    t2: new Date(baseMs + 120_000).toISOString(),
    t3: new Date(baseMs + 170_000).toISOString(),
  }
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await run('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
  })
  return res.stdout.trim()
}

class TrackingPullRequestGateway implements PullRequestGateway, PullRequestStateGateway {
  readonly createdCalls: PullRequestInput[] = []
  prNumber = 42
  prUrl = 'https://github.com/acme/batch3/pull/42'
  headBranch = ''
  baseBranch = 'main'
  headSha = ''
  state: 'open' | 'closed' = 'open'
  merged = false

  async createPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo>> {
    this.createdCalls.push(input)
    this.headBranch = input.headBranch
    this.baseBranch = input.baseBranch
    if (typeof input.expectedHeadSha === 'string' && input.expectedHeadSha !== '') {
      this.headSha = input.expectedHeadSha
    }
    return ok({
      number: this.prNumber,
      url: this.prUrl,
      created: this.createdCalls.length === 1,
    })
  }

  async findExistingPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo | null>> {
    if (this.createdCalls.length === 0) return ok(null)
    if (input.headBranch === this.headBranch && input.baseBranch === this.baseBranch) {
      if (typeof input.expectedHeadSha === 'string' && input.expectedHeadSha !== '') {
        this.headSha = input.expectedHeadSha
      }
      return ok({ number: this.prNumber, url: this.prUrl, created: false })
    }
    return ok(null)
  }

  async getPullRequest(input: {
    readonly repoId: string
    readonly remoteUrl: string
    readonly number: number
  }) {
    void input
    return ok({
      number: this.prNumber,
      url: this.prUrl,
      state: this.state,
      merged: this.merged,
      mergedAt: null,
      mergeSha: null,
      closedAt: null,
      headSha: this.headSha,
      headBranch: this.headBranch,
      baseBranch: this.baseBranch,
      mergeable: true,
      mergeableState: 'clean',
    })
  }

  async listPullRequestFiles() {
    return ok([{ filename: 'src/index.ts', previousFilename: null }])
  }
}

class ProgrammableChecksGateway implements RequiredCheckGateway {
  readonly bySha = new Map<string, readonly RequiredCheckFact[]>()
  readonly rerunCalls: Array<{
    readonly remoteUrl: string
    readonly workflowRunId: number
    readonly workflowRunAttempt?: number
  }> = []
  baseSha = ''
  headBranch = ''
  prUrl = 'https://github.com/acme/batch3/pull/42'

  async observeRequiredChecks(
    input: RequiredCheckObservationInput,
  ): Promise<Result<RequiredCheckSnapshot>> {
    const sha = input.expectedHeadSha ?? ''
    const checks = this.bySha.get(sha) ?? []
    return ok({
      repoId: input.repoId,
      repo: 'acme/batch3',
      remoteUrl: input.remoteUrl,
      prNumber: input.prNumber,
      prUrl: this.prUrl,
      prState: 'open',
      prMerged: false,
      prMergeable: true,
      prMergeableState: 'clean',
      headBranch: this.headBranch,
      baseBranch: 'main',
      headSha: sha,
      ...(this.baseSha === '' ? {} : { baseSha: this.baseSha }),
      observedAt: input.observedAt,
      checks,
    })
  }

  async rerunFailedCheckRun(input: {
    readonly repoId: string
    readonly remoteUrl: string
    readonly workflowRunId: number
    readonly workflowRunAttempt?: number
  }): Promise<Result<boolean>> {
    this.rerunCalls.push({
      remoteUrl: input.remoteUrl,
      workflowRunId: input.workflowRunId,
      ...(input.workflowRunAttempt === undefined
        ? {}
        : { workflowRunAttempt: input.workflowRunAttempt }),
    })
    return ok(true)
  }
}

async function initWorkflowFixture(
  baseDir: string,
  completionTarget: 'pr_ready' | 'merged' = 'merged',
) {
  await mkdir(baseDir, { recursive: true })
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
  await writeFile(join(root, 'src', 'index.ts'), 'export const value = 0\n')
  await git(root, 'add', '-A')
  await git(root, 'commit', '-m', 'chore: initial')
  await git(root, 'remote', 'add', 'origin', remoteUrl)
  await git(root, 'push', '-u', 'origin', 'main')
  const baselineSha = await git(root, 'rev-parse', 'HEAD')

  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  process.exitCode = undefined
  try {
    await registerRepoMain([
      remoteUrl,
      '--local-path',
      root,
      '--autonomy-preset',
      'high-autonomy',
      '--owner',
      'owner-batch3',
      '--confirm',
    ])
  } finally {
    vi.restoreAllMocks()
    process.exitCode = undefined
  }

  const repoId = (
    await asOwner((c) =>
      c.query<{ id: string }>('SELECT id FROM repo WHERE remote_url=$1', [remoteUrl]),
    )
  ).rows[0]?.id
  if (repoId === undefined) throw new Error('missing repoId')
  const clock = makeClockWindow()
  const published = await publishHighAutonomyPolicy({
    projectId: repoId,
    owner: 'owner-batch3',
    requiredChecks: ['ci/test'],
    now: clock.policyAt,
  })
  if (!published.ok) throw published.error
  const policies = await listDelegationPolicies(repoId)
  const policy = policies.find((p) => p.revoked_at === undefined && p.superseded_by === undefined)
  if (policy === undefined) throw new Error('missing active high-autonomy policy')

  const pkg = fixtureRoutePackage({ completionTarget }) as unknown as JstackRoutePackage
  const pkgPath = join(realBase, `pkg-${randomUUID()}.json`)
  await writeFile(pkgPath, JSON.stringify(pkg))

  const basePlan = fixtureRoutePlan('XS', 1)
  const first = basePlan.tickets[0]
  if (first === undefined) throw new Error('missing fixture ticket')
  const plan = {
    ...basePlan,
    tickets: [{ ...first, title: 'Issue 721 Batch3 回归任务', scope_paths: ['src'] }],
  }

  const created = await createManagedWorkflow(repoId, pkgPath, 'Issue 721 Batch3 回归任务', {
    scopePaths: ['src'],
    worktreeRoot,
  })
  if (!created.ok) throw created.error
  const workflowId = created.value

  const planWorker: ManagedWorkflowWorker = {
    harness: 'claude-code',
    toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
    verifyTimeoutMs: 5_000,
    maxRunMs: 15_000,
    plan: async () => ({ ok: true, value: { output: plan, usage: ZERO_USAGE } }),
    run: async () => {
      throw new Error('unexpected inline run during planning')
    },
  }
  const t1 = await tickManagedWorkflow(planWorker, workflowId, { inlineTicket: false })
  if (!t1.ok) throw t1.error
  const t2 = await tickManagedWorkflow(planWorker, workflowId, { inlineTicket: false })
  if (!t2.ok) throw t2.error

  const nodeRow = (
    await asOwner((c) =>
      c.query<{ id: string; ticket_task_id: string }>(
        'SELECT id, ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1 LIMIT 1',
        [workflowId],
      ),
    )
  ).rows[0]
  if (nodeRow?.ticket_task_id == null) throw new Error('missing workflow ticket task')

  const taskRes = await getManagedTicket(nodeRow.ticket_task_id)
  if (!taskRes.ok) throw taskRes.error
  const worktreePath = taskRes.value.worktree_path
  await git(worktreePath, 'config', 'user.name', 'Keel Test')
  await git(worktreePath, 'config', 'user.email', 'keel@example.test')
  const headBranch = await git(worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD')

  const prGateway = new TrackingPullRequestGateway()
  prGateway.headBranch = headBranch
  const checksGateway = new ProgrammableChecksGateway()
  checksGateway.baseSha = baselineSha
  checksGateway.headBranch = headBranch
  const pushGateway = new GitCliPushGateway(null)

  return {
    dir: realBase,
    clock,
    remoteUrl,
    root,
    worktreePath,
    headBranch,
    baselineSha,
    repoId,
    policy,
    workflowId,
    nodeId: nodeRow.id,
    taskId: nodeRow.ticket_task_id,
    prGateway,
    checksGateway,
    pushGateway,
  }
}

function makeStandardWorker(
  fx: Awaited<ReturnType<typeof initWorkflowFixture>>,
  overrides: {
    readonly requiredChecks?: RequiredCheckGateway
    readonly decide?: ManagedTicketWorker['decide']
    readonly onExecute?: (ctx: {
      readonly round: number
      readonly worktreePath: string
    }) => Promise<
      | { readonly kind: 'commit'; readonly commit: string; readonly summary?: string }
      | { readonly kind: 'same_head_completed'; readonly head: string }
      | {
          readonly kind: 'blocked'
          readonly summary: string
          readonly decision: {
            readonly decision_key: string
            readonly kind: 'clarification' | 'recovery' | 'design' | 'preference'
            readonly question: string
            readonly options: string[]
            readonly action_category: string
            readonly impact: {
              readonly environment: 'local' | 'staging' | 'production'
              readonly reversibility: 'reversible' | 'partially_reversible' | 'irreversible'
              readonly affected_resources: string[]
            }
          }
        }
    >
  } = {},
): ManagedTicketWorker & { executeCalls: number } {
  let executeCalls = 0
  let roundCounter = 0
  const worker: ManagedTicketWorker & { executeCalls: number } = {
    executeCalls: 0,
    harness: 'claude-code',
    toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
    ...(overrides.requiredChecks === undefined ? {} : { requiredChecks: overrides.requiredChecks }),
    ...(overrides.decide === undefined ? {} : { decide: overrides.decide }),
    async run({ stage, context }) {
      if (stage === 'execute') {
        executeCalls += 1
        worker.executeCalls = executeCalls
        roundCounter += 1
        if (overrides.onExecute !== undefined) {
          const custom = await overrides.onExecute({
            round: roundCounter,
            worktreePath: fx.worktreePath,
          })
          if (custom.kind === 'same_head_completed') {
            return {
              ok: true,
              value: {
                usage: ZERO_USAGE,
                output: {
                  schema_version: '1.0',
                  stage: 'execute',
                  status: 'completed',
                  summary: 'same head confirmed',
                  commit: custom.head,
                },
              },
            }
          }
          if (custom.kind === 'blocked') {
            return {
              ok: true,
              value: {
                usage: ZERO_USAGE,
                output: {
                  schema_version: '1.0',
                  stage: 'execute',
                  status: 'blocked',
                  summary: custom.summary,
                  decision: custom.decision,
                },
              },
            }
          }
          return {
            ok: true,
            value: {
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: custom.summary ?? `commit round ${roundCounter}`,
                commit: custom.commit,
              },
            },
          }
        }
        await writeFile(
          join(fx.worktreePath, 'src', 'index.ts'),
          `export const value = ${roundCounter}\n`,
        )
        await git(fx.worktreePath, 'add', '-A')
        await git(fx.worktreePath, 'commit', '-m', `feat: round ${roundCounter}`)
        const commit = await git(fx.worktreePath, 'rev-parse', 'HEAD')
        return {
          ok: true,
          value: {
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'execute',
              status: 'completed',
              summary: `commit round ${roundCounter}`,
              commit,
            },
          },
        }
      }

      const head = await git(fx.worktreePath, 'rev-parse', 'HEAD')
      if (stage === 'verify') {
        const obligationVerifications = extractStageObligationSnapshot(context).obligations.map(
          ({ obligation_id }) => ({
            obligation_id,
            status: 'satisfied' as const,
            basis: `verified ${obligation_id}`,
          }),
        )
        return {
          ok: true,
          value: {
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'verify',
              status: 'completed',
              summary: 'verify checks passed',
              worktree_head: head,
              checks: [
                {
                  command: 'pnpm test',
                  exit_code: 0,
                  passed: true,
                  output_digest: sha256Text('ok'),
                  output_excerpt: 'ok',
                },
              ],
              ...(obligationVerifications.length === 0
                ? {}
                : { obligation_verifications: obligationVerifications }),
            },
          },
        }
      }

      if (stage === 'review') {
        const diff = await diffDigest(fx.worktreePath, fx.baselineSha, head)
        if (!diff.ok) throw new Error(diff.error.detail)
        const obligationVerifications = fixtureReviewEvidence(context)
        return {
          ok: true,
          value: {
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'review',
              status: 'completed',
              summary: 'review clean',
              review: {
                reviewed_commit: head,
                diff_digest: diff.value,
                findings: [],
              },
              ...(obligationVerifications.length === 0
                ? {}
                : { obligation_verifications: obligationVerifications }),
            },
          },
        }
      }

      return {
        ok: true,
        value: {
          usage: ZERO_USAGE,
          output: {
            schema_version: '1.0',
            stage: 'land',
            status: 'completed',
            summary: 'land intent',
            land: {
              branch: fx.headBranch,
              commit: head,
              action_intent: {
                kind: 'push_and_pr',
                remote: 'origin',
                pr_title: 'feat: batch3 test pr',
                pr_body: 'Refs #721',
              },
            },
          },
        },
      }
    },
  }
  return worker
}

async function driveToOpenPrAndRunChecks(
  fx: Awaited<ReturnType<typeof initWorkflowFixture>>,
  worker: ManagedTicketWorker,
  initialFacts: readonly RequiredCheckFact[],
): Promise<{ readonly headSha: string; readonly targetId: string }> {
  for (let i = 0; i < 6; i += 1) {
    const res = await tickManagedTicket(worker, fx.taskId)
    expect(res.ok).toBe(true)
    if (!res.ok || res.value === null) break
    if (res.value.status === 'WAITING_GATEWAY') break
  }
  const headSha = await git(fx.worktreePath, 'rev-parse', 'HEAD')
  fx.prGateway.headSha = headSha
  fx.checksGateway.bySha.set(headSha, initialFacts)
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const [existingEv] = await listCheckEvidence({ taskId: fx.taskId })
    if (existingEv !== undefined) break
    await runActionGatewayOnce({
      push: fx.pushGateway,
      pullRequests: fx.prGateway,
      now: () => fx.clock.t0,
    })
  }
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const [currentEv] = await listCheckEvidence({ taskId: fx.taskId })
    if (
      currentEv !== undefined &&
      currentEv.target.status !== 'PENDING' &&
      currentEv.target.status !== 'CHECKING'
    ) {
      break
    }
    const checkRes = await runCheckGatewayOnce({
      checks: fx.checksGateway,
      now: () => fx.clock.t0,
    })
    expect(checkRes.ok).toBe(true)
  }
  const [ev] = await listCheckEvidence({ taskId: fx.taskId })
  if (ev === undefined) throw new Error('missing check target')
  return { headSha, targetId: ev.target.id }
}

async function exhaustSingleReobserveWindow(
  fx: Awaited<ReturnType<typeof initWorkflowFixture>>,
  targetId: string,
  atIso: string,
): Promise<void> {
  const req = await requestCheckReobservation(targetId, atIso)
  if (!req.ok) throw req.error
  const ans = await answerCheckReobservation(
    {
      targetId,
      requestId: req.value.id,
      revision: req.value.revision,
      optionId: 'option-1',
    },
    fx.prGateway,
    () => atIso,
  )
  if (!ans.ok) throw ans.error
  const rerun = await runCheckGatewayOnce({
    checks: fx.checksGateway,
    now: () => atIso,
  })
  expect(rerun.ok && rerun.value?.status).toBe('FAILED')
}

describe('Issue #721 批次三：CI 返工同 SHA 转绿闭环、基础设施失败首轮自愈、证据恢复与三大恢复命令', () => {
  let tempRoot = ''

  beforeEach(async () => {
    resetSupervisorScanCursor()
    await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
    tempRoot = await mkdtemp(join(tmpdir(), 'keel-721-b3-'))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(tempRoot, { recursive: true, force: true })
  })

  afterAll(async () => {
    await closePool()
  })

  it('#19: 首轮偶发基础设施 CI 失败触发 rerunFailedCheckRun + 缓冲 AutoReobserve，真实单测失败仍 0 秒进 execute，返工前远端已转绿直达 PR_READY', async () => {
    // 1. 偶发基础设施故障（startup_failure / 镜像拉取限流）且 workflowRunAttempt === 1 -> 自动重跑 + 缓冲 AutoReobserve
    const fxInfra = await initWorkflowFixture(join(tempRoot, 'infra'), 'pr_ready')
    const workerInfra = makeStandardWorker(fxInfra)
    const { headSha: infraSha, targetId: infraTargetId } = await driveToOpenPrAndRunChecks(
      fxInfra,
      workerInfra,
      [
        {
          name: 'ci/test',
          source: 'check_run',
          conclusion: 'startup_failure',
          externalId: 'check-9101',
          detailsUrl: 'https://github.com/acme/batch3/actions/runs/9101/job/1',
          failureTitle: 'Runner image pull failed',
          failureSummary:
            'Error response from daemon: toomanyrequests: You have reached your pull rate limit',
          workflowRunId: 9101,
          workflowRunAttempt: 1,
        },
      ],
    )

    const recoveredInfra = await recoverFailedPrChecks({
      taskId: fxInfra.taskId,
      pullRequestStates: fxInfra.prGateway,
      requiredChecks: fxInfra.checksGateway,
      now: () => fxInfra.clock.t1,
    })
    expect(recoveredInfra).toMatchObject({
      ok: true,
      value: { status: 'CHECKING', stage: 'land' },
    })
    expect(fxInfra.checksGateway.rerunCalls).toEqual([
      {
        remoteUrl: fxInfra.remoteUrl,
        workflowRunId: 9101,
        workflowRunAttempt: 1,
      },
    ])
    const [afterInfraTarget] = await listCheckEvidence({ targetId: infraTargetId })
    expect(afterInfraTarget?.target.status).toBe('CHECKING')
    expect(afterInfraTarget?.target.reobserve_deadline_at).not.toBeNull()
    const nextAttemptMs = Date.parse(afterInfraTarget?.target.next_attempt_at ?? '')
    expect(nextAttemptMs - Date.parse(fxInfra.clock.t1)).toBeGreaterThanOrEqual(15_000)

    // 重跑转绿后到期观测直接进入 PR_READY
    fxInfra.checksGateway.bySha.set(infraSha, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'success',
        externalId: 'check-9101-attempt2',
        detailsUrl: null,
        workflowRunId: 9101,
        workflowRunAttempt: 2,
      },
    ])
    const settleInfra = await runCheckGatewayOnce({
      checks: fxInfra.checksGateway,
      now: () => fxInfra.clock.t2,
    })
    expect(settleInfra.ok && settleInfra.value?.status).toBe('READY')
    const infraTask = await getManagedTicket(fxInfra.taskId)
    expect(infraTask.ok && infraTask.value.status).toBe('PR_READY')

    // 2. 真实代码/单测失败 -> 不调 rerunFailedCheckRun，0 秒进入 READY / execute
    const fxCode = await initWorkflowFixture(join(tempRoot, 'code-red'), 'pr_ready')
    const workerCode = makeStandardWorker(fxCode)
    await driveToOpenPrAndRunChecks(fxCode, workerCode, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'failure',
        externalId: 'check-9202',
        detailsUrl: null,
        failureTitle: 'Unit tests failed',
        failureSummary: 'AssertionError: expected 1 to deeply equal 2',
        workflowRunId: 9202,
        workflowRunAttempt: 1,
      },
    ])
    const recoveredCode = await recoverFailedPrChecks({
      taskId: fxCode.taskId,
      pullRequestStates: fxCode.prGateway,
      requiredChecks: fxCode.checksGateway,
      now: () => fxCode.clock.t1,
    })
    expect(recoveredCode).toMatchObject({
      ok: true,
      value: { status: 'READY' },
    })
    const codeTask = await getManagedTicket(fxCode.taskId)
    expect(codeTask.ok && codeTask.value.current_stage).toBe('execute')
    expect(fxCode.checksGateway.rerunCalls).toHaveLength(0)

    // 3. 处理 CHECK_RED 前远端同 SHA 已转绿 -> 直接结算 PR_READY (MT-084)
    const fxPreGreen = await initWorkflowFixture(join(tempRoot, 'pre-green'), 'pr_ready')
    const workerPreGreen = makeStandardWorker(fxPreGreen)
    const { headSha: preGreenSha } = await driveToOpenPrAndRunChecks(fxPreGreen, workerPreGreen, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'failure',
        externalId: 'check-9303-a1',
        detailsUrl: null,
        failureSummary: 'AssertionError: flaky order',
      },
    ])
    fxPreGreen.checksGateway.bySha.set(preGreenSha, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'success',
        externalId: 'check-9303-a2',
        detailsUrl: null,
      },
    ])
    const preGreenRes = await recoverFailedPrChecks({
      taskId: fxPreGreen.taskId,
      pullRequestStates: fxPreGreen.prGateway,
      requiredChecks: fxPreGreen.checksGateway,
      now: () => fxPreGreen.clock.t1,
    })
    expect(preGreenRes).toMatchObject({
      ok: true,
      value: { status: 'PR_READY', stage: 'land' },
    })
    const preGreenTask = await getManagedTicket(fxPreGreen.taskId)
    expect(preGreenTask.ok && preGreenTask.value.status).toBe('PR_READY')
    expect(preGreenTask.ok && preGreenTask.value.current_stage).toBe('land')
  })

  it('#1: CI 返工 execute 同 SHA 远端已转绿或重跑中时前置零 LLM 与后置无改动均自动收敛至 PR_READY / CHECKING', async () => {
    // Case A: execute 前置零 LLM 探测 READY -> PR_READY (MT-085)
    const fxReady = await initWorkflowFixture(join(tempRoot, 'exec-pre-ready'), 'pr_ready')
    const workerInit = makeStandardWorker(fxReady)
    const { headSha } = await driveToOpenPrAndRunChecks(fxReady, workerInit, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'failure',
        externalId: 'c1',
        detailsUrl: null,
        failureSummary: 'AssertionError: initial fail',
      },
    ])
    await recoverFailedPrChecks({ taskId: fxReady.taskId, now: () => fxReady.clock.t1 })
    const beforeTick = await getManagedTicket(fxReady.taskId)
    expect(beforeTick.ok && beforeTick.value.status).toBe('READY')
    expect(beforeTick.ok && beforeTick.value.current_stage).toBe('execute')

    // 远端同 SHA 已被重跑转绿，带 requiredChecks 的 worker 认领时 0 次 execute LLM 调用直达 PR_READY
    fxReady.checksGateway.bySha.set(headSha, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'success',
        externalId: 'c1-green',
        detailsUrl: null,
      },
    ])
    const zeroLlmWorker = makeStandardWorker(fxReady, {
      requiredChecks: fxReady.checksGateway,
    })
    const converged = await tickManagedTicket(zeroLlmWorker, fxReady.taskId)
    expect(converged).toEqual({
      ok: true,
      value: { taskId: fxReady.taskId, status: 'PR_READY', stage: 'land' },
    })
    expect(zeroLlmWorker.executeCalls).toBe(0)
    const afterReady = await getManagedTicket(fxReady.taskId)
    expect(afterReady.ok && afterReady.value.handoff).not.toHaveProperty('ci_rework')
    expect(afterReady.ok && afterReady.value.handoff).not.toHaveProperty('rework_envelope')

    // Case B: execute 运行期间同 SHA 刚在远端转绿且 agent 返回无新提交 completed -> 后置自动收敛 PR_READY，不报 STAGE_GATE_FAILED
    const fxPost = await initWorkflowFixture(join(tempRoot, 'exec-post-ready'), 'pr_ready')
    const workerPostInit = makeStandardWorker(fxPost)
    const { headSha: postSha } = await driveToOpenPrAndRunChecks(fxPost, workerPostInit, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'failure',
        externalId: 'c2',
        detailsUrl: null,
        failureSummary: 'AssertionError: initial fail',
      },
    ])
    await recoverFailedPrChecks({ taskId: fxPost.taskId, now: () => fxPost.clock.t1 })
    const postWorker = makeStandardWorker(fxPost, {
      requiredChecks: fxPost.checksGateway,
      onExecute: async () => {
        // 模拟 execute 调查期间远端同 SHA 已转绿，agent 未改代码直接返回原 commit
        fxPost.checksGateway.bySha.set(postSha, [
          {
            name: 'ci/test',
            source: 'check_run',
            conclusion: 'success',
            externalId: 'c2-green',
            detailsUrl: null,
          },
        ])
        return { kind: 'same_head_completed', head: postSha }
      },
    })
    const postRes = await tickManagedTicket(postWorker, fxPost.taskId)
    expect(postRes).toEqual({
      ok: true,
      value: { taskId: fxPost.taskId, status: 'PR_READY', stage: 'land' },
    })
    expect(postWorker.executeCalls).toBe(1)
  })

  it('#15 & #20: 干净同 SHA CI 返工 blocked 请求归一化为 ci_check_reobservation，全通道兑现 reobserve_checks（含窗口耗尽刷新、promote_same_scope 升级为 E3 项目决定自动放行、override 与监督救援）', async () => {
    const fx = await initWorkflowFixture(join(tempRoot, 'norm-decision'), 'pr_ready')
    const initWorker = makeStandardWorker(fx)
    const { headSha, targetId } = await driveToOpenPrAndRunChecks(fx, initWorker, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'failure',
        externalId: 'fail-1',
        detailsUrl: null,
        failureSummary: 'AssertionError: remote check still red',
      },
    ])
    // 真实通过一次重观测并再次失败，使该 check_target 的单次 reobserve_deadline_at 耗尽，随后进入 execute CI 返工
    await exhaustSingleReobserveWindow(fx, targetId, fx.clock.t1)
    await recoverFailedPrChecks({ taskId: fx.taskId, now: () => fx.clock.t1 })

    // Agent 在 execute 报 blocked 并乱填非委托 category / environment / 无 action_kind 选项
    const blockedWorker = makeStandardWorker(fx, {
      onExecute: async () => ({
        kind: 'blocked',
        summary: '本地检查全过，疑似远端环境偶发失败，申请重观测同提交 CI',
        decision: {
          decision_key: 'agent.random.ci.key.v1',
          kind: 'clarification',
          question: '是否允许不产生新提交直接重新观测当前 PR 检查？',
          options: ['重新观测远端 CI', '强制改代码新提交'],
          action_category: 'external_side_effect_random',
          impact: {
            environment: 'production',
            reversibility: 'partially_reversible',
            affected_resources: ['github:actions:prod'],
          },
        },
      }),
    })

    const blockedTick = await tickManagedTicket(blockedWorker, fx.taskId)
    expect(blockedTick.ok && blockedTick.value?.status).toBe('WAITING_HUMAN')
    const waitingTask = await getManagedTicket(fx.taskId)
    if (!waitingTask.ok || waitingTask.value.pending_decision_id === null) {
      throw new Error('expected pending decision on WAITING_HUMAN task')
    }

    const req: DecisionRequest | null = await asRole('keel_control', (c) =>
      getDecisionRequest(
        waitingTask.value.pending_decision_id as string,
        waitingTask.value.pending_decision_revision ?? 1,
        c,
      ),
    )
    expect(req).not.toBeNull()
    expect(req?.action_category).toBe('ci_check_reobservation')
    expect(req?.kind).toBe('recovery')
    expect(req?.decision_key).toBe('ticket.ci.reobserve')
    expect(req?.impact).toEqual({
      environment: 'local',
      reversibility: 'reversible',
      affected_resources: [`check-target:${targetId}`],
    })
    expect(req?.options.map((o) => o.action_kind)).toEqual([
      'reobserve_checks',
      'rework_execute',
      'stop_and_wait',
    ])

    if (req === null) throw new Error('missing normalized DecisionRequest')
    // 人工答复 option-1 (reobserve_checks) 并选择 promote_same_scope：即使原 target 已耗尽单次窗口，也自动刷新检查目标进入 CHECKING (stage='land') 并沉淀 ProjectDecision
    const answered = await answerManagedTicketDecision(
      req.id,
      req.revision,
      'option-1',
      fx.clock.t2,
      { answerScope: 'promote_same_scope', actor: 'owner-batch3' },
    )
    expect(answered.ok).toBe(true)
    if (!answered.ok) throw answered.error
    expect(answered.value.taskStatus).toBe('CHECKING')
    expect(answered.value.promotedDecision?.decision_key).toBe('ticket.ci.reobserve')

    const afterAnswerTask = await getManagedTicket(fx.taskId)
    expect(afterAnswerTask.ok && afterAnswerTask.value.status).toBe('CHECKING')
    expect(afterAnswerTask.ok && afterAnswerTask.value.current_stage).toBe('land')
    const evidenceList = await listCheckEvidence({ taskId: fx.taskId })
    expect(evidenceList.length).toBeGreaterThanOrEqual(2)
    expect(evidenceList[0]?.target.status).toBe('CHECKING')
    expect(evidenceList[0]?.target.head_sha).toBe(headSha)

    const projectRules = await listProjectDecisions(fx.repoId)
    expect(projectRules.length).toBe(1)
    expect(projectRules[0]?.scope.resource_selectors).toEqual(['check-target:*'])

    // 在同一仓库新建第二个工作流工单进入 CHECK_RED CI 返工并报 blocked：命中刚沉淀的 E3 ProjectDecision，零人工自动兑现直入 CHECKING (stage='land')！
    const pkg2Path = join(fx.dir, `pkg-sibling-${randomUUID()}.json`)
    await writeFile(pkg2Path, JSON.stringify(fixtureRoutePackage({ completionTarget: 'pr_ready' })))
    const basePlan2 = fixtureRoutePlan('XS', 1)
    const first2 = basePlan2.tickets[0]
    if (first2 === undefined) throw new Error('missing sibling fixture ticket')
    const plan2 = {
      ...basePlan2,
      tickets: [{ ...first2, title: '同仓兄弟 CI 重观测任务', scope_paths: ['src'] }],
    }
    const wf2Created = await createManagedWorkflow(fx.repoId, pkg2Path, '同仓兄弟 CI 重观测任务', {
      scopePaths: ['src'],
      worktreeRoot: join(fx.dir, 'worktrees-2'),
    })
    if (!wf2Created.ok) throw wf2Created.error
    const planWorker2: ManagedWorkflowWorker = {
      harness: 'claude-code',
      toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
      verifyTimeoutMs: 5_000,
      maxRunMs: 15_000,
      plan: async () => ({ ok: true, value: { output: plan2, usage: ZERO_USAGE } }),
      run: async () => {
        throw new Error('unexpected inline run')
      },
    }
    await tickManagedWorkflow(planWorker2, wf2Created.value, { inlineTicket: false })
    await tickManagedWorkflow(planWorker2, wf2Created.value, { inlineTicket: false })
    const node2Row = (
      await asOwner((c) =>
        c.query<{ id: string; ticket_task_id: string }>(
          'SELECT id, ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1 LIMIT 1',
          [wf2Created.value],
        ),
      )
    ).rows[0]
    if (node2Row?.ticket_task_id == null) throw new Error('missing sibling task')
    const sibTaskRes = await getManagedTicket(node2Row.ticket_task_id)
    if (!sibTaskRes.ok) throw sibTaskRes.error
    await git(sibTaskRes.value.worktree_path, 'config', 'user.name', 'Keel Test')
    await git(sibTaskRes.value.worktree_path, 'config', 'user.email', 'keel@example.test')
    const sibBranch = await git(sibTaskRes.value.worktree_path, 'rev-parse', '--abbrev-ref', 'HEAD')
    const sibPrGateway = new TrackingPullRequestGateway()
    sibPrGateway.prNumber = 43
    sibPrGateway.prUrl = 'https://github.com/acme/batch3/pull/43'
    sibPrGateway.headBranch = sibBranch
    const sibChecksGateway = new ProgrammableChecksGateway()
    sibChecksGateway.baseSha = fx.baselineSha
    sibChecksGateway.headBranch = sibBranch
    sibChecksGateway.prUrl = sibPrGateway.prUrl
    const sibFx = {
      ...fx,
      workflowId: wf2Created.value,
      nodeId: node2Row.id,
      taskId: node2Row.ticket_task_id,
      worktreePath: sibTaskRes.value.worktree_path,
      headBranch: sibBranch,
      prGateway: sibPrGateway,
      checksGateway: sibChecksGateway,
    }
    const sibInitWorker = makeStandardWorker(sibFx)
    await driveToOpenPrAndRunChecks(sibFx, sibInitWorker, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'failure',
        externalId: 'sib-fail-1',
        detailsUrl: null,
        failureSummary: 'AssertionError: sibling remote check red',
      },
    ])
    await recoverFailedPrChecks({ taskId: sibFx.taskId, now: () => sibFx.clock.t1 })
    const sibBlockedWorker = makeStandardWorker(sibFx, {
      onExecute: async () => ({
        kind: 'blocked',
        summary: '兄弟任务同样申请重观测远端同提交检查',
        decision: {
          decision_key: 'sibling.random.key',
          kind: 'clarification',
          question: '是否重观测？',
          options: ['重观测', '改代码返工'],
          action_category: 'random_cat',
          impact: {
            environment: 'production',
            reversibility: 'reversible',
            affected_resources: ['ci'],
          },
        },
      }),
    })
    const secondBlocked = await tickManagedTicket(sibBlockedWorker, sibFx.taskId)
    expect(secondBlocked.ok && secondBlocked.value?.status).toBe('CHECKING')
    expect(secondBlocked.ok && secondBlocked.value?.stage).toBe('land')
    const afterE3Task = await getManagedTicket(sibFx.taskId)
    expect(afterE3Task.ok && afterE3Task.value.status).toBe('CHECKING')
    expect(afterE3Task.ok && afterE3Task.value.current_stage).toBe('land')

    // 验证天问监督器在 PAUSED 异常上执行 recommended_action='reobserve_checks' 同样恢复 current_stage='land' 直入 CHECKING
    await runCheckGatewayOnce({ checks: sibFx.checksGateway, now: () => sibFx.clock.t2 })
    const firstRule = projectRules[0]
    if (firstRule === undefined) throw new Error('missing promoted project rule')
    const revokedRule = await revokeProjectDecision(
      firstRule.id,
      'owner-batch3',
      'test override',
      new Date().toISOString(),
    )
    expect(revokedRule.ok).toBe(true)
    const activePol = (await listDelegationPolicies(fx.repoId)).find(
      (p) => p.revoked_at === undefined && p.superseded_by === undefined,
    )
    if (activePol === undefined) throw new Error('missing active policy')
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', current_stage='execute', last_error='VERIFY_BUG: need supervisor reobserve'
         WHERE id=$1`,
        [sibFx.taskId],
      ),
    )
    const supRes = await tickTianwenSupervisor(
      {
        now: () => new Date().toISOString(),
        decide: async () => ({
          ok: true,
          value: {
            usage: ZERO_USAGE,
            output: {
              recommendation: 'answer',
              answer_option_id: 'option-1',
              operator_summary: '授权重新观测同提交 PR required checks',
              rationale: '同提交代码无需改动，直接重观测远端检查',
              basis_refs: [
                {
                  kind: 'delegation_policy',
                  id: activePol.id,
                  version: activePol.version,
                },
              ],
              assumptions: ['工作区干净且处于同一提交'],
              alternatives: ['升级人工确认'],
              unresolved_conflicts: [],
              missing_authority: [],
              validation_plan: '由 check-gateway 观测最新结论',
              rollback_plan: '保留当前提交现场',
              supervision_plan: {
                fault_class: 'repeated_ci_failure',
                root_cause_code: 'ci_reobserve_needed',
                diagnosis: '远端检查重跑后需重新观测同提交结论',
                guidance: '恢复至 CHECKING 重新观测',
                expected_effect: '检查通过后推进至 PR_READY',
                rescue_budget: { max_rescue_attempts: 2, max_extra_stage_attempts: 0 },
                rollback_method: 'keep current head',
                recommended_action: 'reobserve_checks',
              },
            } as unknown as TianwenDecision,
          },
        }),
      },
      { taskId: sibFx.taskId },
    )
    expect(supRes.ok && supRes.value?.kind).toBe('rescued')
    expect(supRes.ok && supRes.value?.status).toBe('CHECKING')
    const afterSup = await getManagedTicket(sibFx.taskId)
    expect(afterSup.ok && afterSup.value.current_stage).toBe('land')

    // 验证 ticket-override 选择 reobserve_checks 同样直入 CHECKING (stage='land') 而绝不退回 READY/execute
    const fxOverride = await initWorkflowFixture(join(tempRoot, 'override-decision'), 'pr_ready')
    const ovInitWorker = makeStandardWorker(fxOverride)
    await driveToOpenPrAndRunChecks(fxOverride, ovInitWorker, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'failure',
        externalId: 'ov-fail-1',
        detailsUrl: null,
        failureSummary: 'AssertionError: override test red',
      },
    ])
    await recoverFailedPrChecks({ taskId: fxOverride.taskId, now: () => fxOverride.clock.t1 })
    const ovBlockedWorker = makeStandardWorker(fxOverride, {
      onExecute: async () => ({
        kind: 'blocked',
        summary: '等待覆盖重观测',
        decision: {
          decision_key: 'ov.key',
          kind: 'recovery',
          question: '是否覆盖重观测？',
          options: ['重观测', '改代码返工'],
          action_category: 'ci_check_reobservation',
          impact: {
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: ['ci'],
          },
        },
      }),
    })
    await tickManagedTicket(ovBlockedWorker, fxOverride.taskId)
    const waitingForOverride = await getManagedTicket(fxOverride.taskId)
    if (!waitingForOverride.ok || waitingForOverride.value.pending_decision_id === null) {
      throw new Error('expected pending decision for override')
    }
    const overridden = await overrideManagedTicketDecision(
      waitingForOverride.value.pending_decision_id,
      waitingForOverride.value.pending_decision_revision ?? 1,
      'option-1',
      '人工覆盖确认直接重观测同提交检查',
      fxOverride.clock.t2,
    )
    expect(overridden.ok && overridden.value.taskStatus).toBe('CHECKING')
    const afterOverride = await getManagedTicket(fxOverride.taskId)
    expect(afterOverride.ok && afterOverride.value.current_stage).toBe('land')
  })

  it('#21: 自动 CHECK_RED 保留同 SHA workflow evidence（新提交时才作废），WAITING_HUMAN/PAUSED 后台巡检转绿自动修复证据并通过 merge-controller 义务门禁，55P03 行锁竞争返回 SKIPPED', async () => {
    const fx = await initWorkflowFixture(join(tempRoot, 'evidence-lock'), 'merged')
    const worker = makeStandardWorker(fx)
    const { headSha } = await driveToOpenPrAndRunChecks(fx, worker, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'failure',
        externalId: 'red-1',
        detailsUrl: null,
        failureSummary: 'AssertionError: initial ci red',
      },
    ])

    // 自动进入 CHECK_RED CI 返工时，原 SHA 的 execute / verify / review / land workflow evidence 保持 VALID
    await recoverFailedPrChecks({ taskId: fx.taskId, now: () => fx.clock.t1 })
    const validStagesOnSameSha = (
      await asOwner((c) =>
        c.query<{ stage: string; status: string }>(
          `SELECT stage, status FROM managed_workflow_evidence
           WHERE workflow_id=$1 AND input_commit=$2
           ORDER BY stage ASC`,
          [fx.workflowId, headSha],
        ),
      )
    ).rows
    expect(validStagesOnSameSha.filter((r) => r.status === 'VALID').map((r) => r.stage)).toEqual([
      'execute',
      'land',
      'review',
      'verify',
    ])

    // 模拟历史存量故障：原 SHA 的 verify/review/land workflow evidence 曾被置为 INVALIDATED，且任务停在 WAITING_HUMAN（外部同 SHA 已转绿）
    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_workflow_evidence
         SET status='INVALIDATED', invalidated_reason='legacy ci rework', invalidated_at=$2
         WHERE workflow_id=$1 AND input_commit=$3 AND stage IN ('verify','review','land')`,
        [fx.workflowId, fx.clock.t1, headSha],
      )
      await c.query(
        `UPDATE managed_ticket_task
         SET status='WAITING_HUMAN', current_stage='execute', last_error='CI_REWORK_LIMIT: reached'
         WHERE id=$1`,
        [fx.taskId],
      )
    })

    fx.checksGateway.bySha.set(headSha, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'success',
        externalId: 'green-1',
        detailsUrl: null,
      },
    ])

    const syncedWaiting = await syncWaitingHumanPrState({
      taskId: fx.taskId,
      pullRequestStates: fx.prGateway,
      requiredChecks: fx.checksGateway,
      now: fx.clock.t2,
    })
    expect(syncedWaiting).toMatchObject({
      ok: true,
      value: {
        kind: 'settled_same_head_checks_ready',
        status: 'PR_READY',
        headSha,
      },
    })

    // 同样验证 PAUSED 态后台监督器巡检外部同 SHA 转绿 -> 自动恢复证据直达 PR_READY
    const fxPaused = await initWorkflowFixture(join(tempRoot, 'paused-poll'), 'merged')
    const workerPaused = makeStandardWorker(fxPaused)
    const { headSha: pausedSha } = await driveToOpenPrAndRunChecks(fxPaused, workerPaused, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'failure',
        externalId: 'red-p',
        detailsUrl: null,
        failureSummary: 'AssertionError: initial red',
      },
    ])
    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_workflow_evidence
         SET status='INVALIDATED', invalidated_reason='legacy paused ci rework', invalidated_at=$2
         WHERE workflow_id=$1 AND input_commit=$3 AND stage IN ('verify','review','land')`,
        [fxPaused.workflowId, fxPaused.clock.t1, pausedSha],
      )
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', current_stage='execute', last_error='CI_REWORK_LIMIT: paused'
         WHERE id=$1`,
        [fxPaused.taskId],
      )
    })
    fxPaused.checksGateway.bySha.set(pausedSha, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'success',
        externalId: 'green-p',
        detailsUrl: null,
      },
    ])
    const pausedTick = await tickTianwenSupervisor(
      {
        pullRequestStates: fxPaused.prGateway,
        requiredChecks: fxPaused.checksGateway,
        now: () => fxPaused.clock.t2,
      },
      { taskId: fxPaused.taskId },
    )
    expect(pausedTick).toMatchObject({
      ok: true,
      value: {
        kind: 'deterministic_recovery',
        status: 'PR_READY',
      },
    })

    // 验证 PostgreSQL 55P03 行锁竞争免疫：锁住 managed_ticket_task 行时单任务与批量扫描均返回 SKIPPED (TASK_ROW_LOCKED) 而非 CONFLICT
    let releaseRowLock!: () => void
    const rowLockAcquired = new Promise<void>((resolve) => {
      void asOwner(async (c) => {
        await c.query('BEGIN')
        await c.query('SELECT id FROM managed_ticket_task WHERE id=$1 FOR UPDATE', [fx.taskId])
        resolve()
        await new Promise<void>((done) => {
          releaseRowLock = done
        })
        await c.query('ROLLBACK')
      })
    })
    await rowLockAcquired
    try {
      const singleLocked = await evaluateAndQueueMergeForReadyTicket({
        taskId: fx.taskId,
        pullRequestStates: fx.prGateway,
        now: () => fx.clock.t2,
      })
      expect(singleLocked).toEqual({
        ok: true,
        value: [
          {
            taskId: fx.taskId,
            outcome: 'SKIPPED',
            reasons: ['TASK_ROW_LOCKED'],
          },
        ],
      })

      const batchLocked = await evaluateAndQueueMergeForReadyTicket({
        pullRequestStates: fx.prGateway,
        now: () => fx.clock.t2,
      })
      expect(batchLocked.ok).toBe(true)
      if (!batchLocked.ok) throw batchLocked.error
      const fxDecision = batchLocked.value.find((d) => d.taskId === fx.taskId)
      expect(fxDecision).toEqual({
        taskId: fx.taskId,
        outcome: 'SKIPPED',
        reasons: ['TASK_ROW_LOCKED'],
      })
    } finally {
      releaseRowLock()
    }

    // 释放行锁后，merge-controller 通过全部阶段与需求义务门禁（verifyTaskObligationsForDeliveryInTx）成功入队 MERGING！
    const mergeQueued = await evaluateAndQueueMergeForReadyTicket({
      taskId: fx.taskId,
      pullRequestStates: fx.prGateway,
      now: () => fx.clock.t3,
    })
    expect(mergeQueued.ok).toBe(true)
    if (!mergeQueued.ok) throw mergeQueued.error
    expect(mergeQueued.value[0]?.outcome).toBe('MERGING')

    // 同时验证当 execute 真正产出新提交（head !== inputCommit）时，旧 SHA 的 verify/review/land 证据会被正常作废
    const fxNewCommit = await initWorkflowFixture(join(tempRoot, 'new-commit-inv'), 'pr_ready')
    const workerNewCommit = makeStandardWorker(fxNewCommit)
    const { headSha: firstSha } = await driveToOpenPrAndRunChecks(fxNewCommit, workerNewCommit, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'failure',
        externalId: 'red-nc',
        detailsUrl: null,
        failureSummary: 'AssertionError: real bug',
      },
    ])
    await recoverFailedPrChecks({ taskId: fxNewCommit.taskId, now: () => fxNewCommit.clock.t1 })
    const newExecRes = await tickManagedTicket(workerNewCommit, fxNewCommit.taskId)
    expect(newExecRes.ok && newExecRes.value?.status).toBe('WAITING_GATEWAY')
    const invalidatedOld = (
      await asOwner((c) =>
        c.query<{ stage: string; status: string }>(
          `SELECT stage, status FROM managed_workflow_evidence
           WHERE workflow_id=$1 AND input_commit=$2 AND stage IN ('verify','review','land')
           ORDER BY stage ASC`,
          [fxNewCommit.workflowId, firstSha],
        ),
      )
    ).rows
    expect(invalidatedOld.every((r) => r.status === 'INVALIDATED')).toBe(true)
  })

  it('#22: 三大恢复命令（ticket-resume --reverify、action-check-reobserve、ticket-recover --apply）在同 SHA CI 返工场景全部畅通', async () => {
    // 1. ticket-resume <id> --reverify：支持绑定 FAILED check_target 的同 SHA PAUSED/WAITING_HUMAN 任务（含 execute 证据恢复与清理 ci_rework）
    const fxResume = await initWorkflowFixture(join(tempRoot, 'cmd-resume'), 'pr_ready')
    const workerResume = makeStandardWorker(fxResume)
    const { headSha: resumeSha } = await driveToOpenPrAndRunChecks(fxResume, workerResume, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'failure',
        externalId: 'r-fail',
        detailsUrl: null,
        failureSummary: 'AssertionError: ci red',
      },
    ])
    await recoverFailedPrChecks({ taskId: fxResume.taskId, now: () => fxResume.clock.t1 })
    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_workflow_evidence
         SET status='INVALIDATED', invalidated_reason='test invalidated execute', invalidated_at=$2
         WHERE workflow_id=$1 AND input_commit=$3 AND stage='execute'`,
        [fxResume.workflowId, fxResume.clock.t1, resumeSha],
      )
      await c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED', current_stage='land', last_error='CI_REWORK_LIMIT: paused at land'
         WHERE id=$1`,
        [fxResume.taskId],
      )
    })
    const resumed = await resumeManagedTicket(fxResume.taskId, fxResume.clock.t2, {
      mode: 'reverify',
    })
    expect(resumed).toMatchObject({
      ok: true,
      value: {
        taskId: fxResume.taskId,
        status: 'READY',
        stage: 'verify',
      },
    })
    const afterResume = await getManagedTicket(fxResume.taskId)
    expect(afterResume.ok && afterResume.value.handoff).not.toHaveProperty('ci_rework')
    expect(afterResume.ok && afterResume.value.handoff).not.toHaveProperty('rework_envelope')

    // 2. action-check-reobserve <targetId>：在 WAITING_HUMAN / PAUSED / READY 同 SHA 干净工作树（即使已耗尽单次 reobserve_deadline_at 且有挂起 CI 请求）支持刷新观测进入 CHECKING
    const fxReobs = await initWorkflowFixture(join(tempRoot, 'cmd-reobs'), 'pr_ready')
    const workerReobs = makeStandardWorker(fxReobs)
    const { headSha: reobsSha, targetId: reobsTargetId } = await driveToOpenPrAndRunChecks(
      fxReobs,
      workerReobs,
      [
        {
          name: 'ci/test',
          source: 'check_run',
          conclusion: 'failure',
          externalId: 'ro-fail',
          detailsUrl: null,
          failureSummary: 'AssertionError: ci red',
        },
      ],
    )
    await exhaustSingleReobserveWindow(fxReobs, reobsTargetId, fxReobs.clock.t1)
    await recoverFailedPrChecks({ taskId: fxReobs.taskId, now: () => fxReobs.clock.t1 })
    const blockedReobsWorker = makeStandardWorker(fxReobs, {
      onExecute: async () => ({
        kind: 'blocked',
        summary: '等待重跑确认',
        decision: {
          decision_key: 'ci.wait',
          kind: 'recovery',
          question: '等待重观测',
          options: ['重观测', '改代码返工'],
          action_category: 'ci_check_reobservation',
          impact: {
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: [`check-target:${reobsTargetId}`],
          },
        },
      }),
    })
    await tickManagedTicket(blockedReobsWorker, fxReobs.taskId)
    const requestedReobs = await requestCheckReobservation(reobsTargetId, fxReobs.clock.t2)
    expect(requestedReobs.ok).toBe(true)
    if (!requestedReobs.ok) throw requestedReobs.error

    const answeredReobs = await answerCheckReobservation(
      {
        targetId: reobsTargetId,
        requestId: requestedReobs.value.id,
        revision: requestedReobs.value.revision,
        optionId: 'option-1',
      },
      fxReobs.prGateway,
      () => fxReobs.clock.t2,
    )
    expect(answeredReobs.ok).toBe(true)
    if (!answeredReobs.ok) throw answeredReobs.error
    expect(answeredReobs.value.status).toBe('CHECKING')
    expect(answeredReobs.value.targetId).not.toBe(reobsTargetId)

    fxReobs.checksGateway.bySha.set(reobsSha, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'success',
        externalId: 'ro-green',
        detailsUrl: null,
      },
    ])
    const settledReobs = await runCheckGatewayOnce({
      checks: fxReobs.checksGateway,
      now: () => fxReobs.clock.t3,
    })
    expect(settledReobs.ok && settledReobs.value?.status).toBe('READY')
    const reobsFinalTask = await getManagedTicket(fxReobs.taskId)
    expect(reobsFinalTask.ok && reobsFinalTask.value.status).toBe('PR_READY')

    // 3. ticket-recover [--task <id>] [--apply]：只读探测同 SHA 远端已转绿，分类为 tool_integration_fault (safeToAutoApply: true)，--apply 一键推进至 PR_READY
    const fxRecover = await initWorkflowFixture(join(tempRoot, 'cmd-recover'), 'pr_ready')
    const workerRecover = makeStandardWorker(fxRecover)
    const { headSha: recoverSha, targetId: recoverTargetId } = await driveToOpenPrAndRunChecks(
      fxRecover,
      workerRecover,
      [
        {
          name: 'ci/test',
          source: 'check_run',
          conclusion: 'failure',
          externalId: 'rec-fail',
          detailsUrl: null,
          failureSummary: 'AssertionError: flaky remote service',
        },
      ],
    )
    await recoverFailedPrChecks({ taskId: fxRecover.taskId, now: () => fxRecover.clock.t1 })
    const blockedRecoverWorker = makeStandardWorker(fxRecover, {
      onExecute: async () => ({
        kind: 'blocked',
        summary: '申请恢复',
        decision: {
          decision_key: 'ci.recover.wait',
          kind: 'recovery',
          question: '等待远端转绿',
          options: ['重观测', '改代码返工'],
          action_category: 'ci_check_reobservation',
          impact: {
            environment: 'local',
            reversibility: 'reversible',
            affected_resources: [`check-target:${recoverTargetId}`],
          },
        },
      }),
    })
    await tickManagedTicket(blockedRecoverWorker, fxRecover.taskId)

    // 远端同 SHA 已转绿
    fxRecover.checksGateway.bySha.set(recoverSha, [
      {
        name: 'ci/test',
        source: 'check_run',
        conclusion: 'success',
        externalId: 'rec-green',
        detailsUrl: null,
      },
    ])

    const diagnosed = await diagnoseManagedRecovery({
      taskIds: [fxRecover.taskId],
      requiredChecks: fxRecover.checksGateway,
      now: fxRecover.clock.t2,
    })
    expect(diagnosed.ok).toBe(true)
    if (!diagnosed.ok) throw diagnosed.error
    expect(diagnosed.value.items).toHaveLength(1)
    expect(diagnosed.value.items[0]).toMatchObject({
      taskId: fxRecover.taskId,
      category: 'tool_integration_fault',
      recommendedAction: 'requeue_technical_recovery',
      safeToAutoApply: true,
      headCommit: recoverSha,
    })

    const applied = await applyManagedRecovery({
      taskIds: [fxRecover.taskId],
      dryRun: false,
      requiredChecks: fxRecover.checksGateway,
      now: fxRecover.clock.t3,
    })
    expect(applied.ok).toBe(true)
    if (!applied.ok) throw applied.error
    expect(applied.value.appliedCount).toBe(1)
    expect(applied.value.results[0]).toMatchObject({
      taskId: fxRecover.taskId,
      applied: true,
      status: 'PR_READY',
      stage: 'land',
    })
    const recoveredTask = await getManagedTicket(fxRecover.taskId)
    expect(recoveredTask.ok && recoveredTask.value.status).toBe('PR_READY')
    expect(recoveredTask.ok && recoveredTask.value.current_stage).toBe('land')
    expect(recoveredTask.ok && recoveredTask.value.pending_decision_id).toBeNull()
  })
})
