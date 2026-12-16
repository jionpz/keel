import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeError, ok } from '../../contracts/errors.js'
import { ZERO_USAGE } from '../../contracts/types.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import type { DelegationPolicyVersion, ManagedTicketStageResult } from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { drainIssueWriteback } from '../issue-writeback.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { runCheckGatewayOnce } from './check-gateway.js'
import { listCheckEvidence } from './check-store.js'
import { answerManagedTicketDecision, recordDelegationPolicy } from './decision-store.js'
import { evaluateAndQueueMergeForReadyTicket } from './merge-controller.js'
import { extractStageObligationSnapshot } from './requirement-obligations.js'
import { getManagedTicket, listManagedTicketStages, tickManagedTicket } from './ticket-runtime.js'
import { diffDigest } from './ticket-workspace.js'
import {
  createManagedWorkflow,
  getManagedWorkflowProjection,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 30_000 })

const run = promisify(execFile)
const tempDirs: string[] = []

function okUsage<T>(value: T): { readonly ok: true; readonly value: T } {
  return { ok: true, value }
}

function withObligationVerifications<T extends ManagedWorkflowWorker>(worker: T): T {
  return {
    ...worker,
    run: async (input) => {
      const res = await worker.run(input)
      if (!res.ok) return res
      const out = res.value.output as unknown as Record<string, unknown>
      if (
        (input.stage !== 'verify' && input.stage !== 'review') ||
        out.status !== 'completed' ||
        out.obligation_verifications !== undefined
      ) {
        return res
      }
      const snap = extractStageObligationSnapshot(input.context)
      if (snap.obligations.length === 0) return res
      const checks = Array.isArray(out.checks)
        ? (out.checks as Array<{ command?: string; passed?: boolean; exit_code?: number }>)
        : []
      const firstCmd = checks.find(
        (c) => c.passed === true && c.exit_code === 0 && typeof c.command === 'string',
      )?.command
      return {
        ...res,
        value: {
          ...res.value,
          output: {
            ...out,
            obligation_verifications: snap.obligations.map((o) =>
              input.stage === 'verify'
                ? {
                    obligation_id: o.obligation_id,
                    status: 'satisfied',
                    basis: `verified ${o.obligation_id}`,
                    ...(firstCmd !== undefined ? { check_commands: [firstCmd] } : {}),
                  }
                : {
                    obligation_id: o.obligation_id,
                    status: 'satisfied',
                    basis: `reviewed ${o.obligation_id}`,
                  },
            ),
          } as never,
        },
      }
    },
  }
}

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

async function commitFile(
  cwd: string,
  path: string,
  body: string,
  message = `feat: update ${path}`,
): Promise<string> {
  await mkdir(dirname(join(cwd, path)), { recursive: true })
  await writeFile(join(cwd, path), body)
  await git(cwd, 'add', path)
  await git(cwd, 'commit', '-m', message)
  return head(cwd)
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

function fixtureDeliveryPolicy(repoId: string, remoteUrl: string): DelegationPolicyVersion {
  const at = new Date().toISOString()
  return {
    schema_version: '1.0',
    id: randomUUID(),
    policy_id: 'fixture-v2-delivery',
    version: 1,
    project_id: repoId,
    approved_by_owner: 'owner',
    approved_at: at,
    valid_from: at,
    created_at: at,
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
        required_evidence: [],
        required_checks: ['test'],
        mode: 'delegated',
      },
    ],
  }
}

async function seedRepoAndWorkflow(options: {
  readonly protocolVersion?: '1.0' | '2.0'
  readonly completionTarget?: 'branch_ready' | 'pr_ready' | 'merged'
  readonly request?: string
  readonly externalIssue?: string
  readonly scopePaths?: readonly string[]
}): Promise<{
  readonly workflowId: string
  readonly repoId: string
  readonly repo: string
  readonly bareRemote: string
  readonly worktreeRoot: string
}> {
  const base = await mkdtemp(join(tmpdir(), 'keel-v2-cycle-'))
  tempDirs.push(base)
  const bareRemote = join(base, 'remote.git')
  const repo = join(base, 'repo')
  const worktreeRoot = join(base, 'worktrees')
  await run('git', ['init', '--bare', '-b', 'main', bareRemote])
  await run('git', ['init', '-b', 'main', repo])
  await git(repo, 'config', 'user.name', 'Keel Test')
  await git(repo, 'config', 'user.email', 'keel@example.test')
  await git(repo, 'remote', 'add', 'origin', bareRemote)
  await mkdir(join(repo, 'src'), { recursive: true })
  await writeFile(join(repo, 'src', 'README.md'), '# fixture\n')
  await git(repo, 'add', '-A')
  await git(repo, 'commit', '-m', 'initial')
  await git(repo, 'push', '-u', 'origin', 'main')

  const repoId = randomUUID()
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(id,provider,remote_url,default_branch,local_path,autonomy_preset)
       VALUES($1,'local',$2,'main',$3,'high_autonomy')`,
      [repoId, `file://${bareRemote}`, repo],
    ),
  )
  const pkgPath = join(base, 'route-package.json')
  await writeFile(
    pkgPath,
    JSON.stringify(
      fixtureRoutePackage({
        protocolVersion: options.protocolVersion ?? '2.0',
        completionTarget: options.completionTarget ?? 'branch_ready',
      }),
    ),
  )
  const created = await createManagedWorkflow(
    repoId,
    pkgPath,
    options.request ??
      '# feat: deliver target module\n\n- [ ] implement target module\n- [ ] keep output deterministic',
    {
      scopePaths: options.scopePaths ?? ['src'],
      worktreeRoot,
      ...(options.externalIssue === undefined ? {} : { externalIssue: options.externalIssue }),
    },
  )
  if (!created.ok) throw new Error(created.error.detail)
  return { workflowId: created.value, repoId, repo, bareRemote, worktreeRoot }
}

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
})

afterAll(closePool)

describe('protocol 2.0 default autonomous cycle', () => {
  it('skips planner & land LLM sessions on simple tasks and finishes execute + parallel verify/review + deterministic land in one ticket claim', async () => {
    const seeded = await seedRepoAndWorkflow({
      protocolVersion: '2.0',
      completionTarget: 'branch_ready',
      request:
        '# feat: add health endpoint\n\n- [ ] implement src/health.ts\n- [ ] keep output deterministic',
      externalIssue: 'https://github.com/example/demo/issues/42',
    })

    let planCalls = 0
    const stageCalls: string[] = []
    let activeParallelGates = 0
    let maxConcurrentVerifyReview = 0
    let releaseBothGates: (() => void) | null = null
    const bothGatesEntered = new Promise<void>((resolve) => {
      releaseBothGates = resolve
    })
    const enterParallelBarrier = async (): Promise<void> => {
      activeParallelGates += 1
      maxConcurrentVerifyReview = Math.max(maxConcurrentVerifyReview, activeParallelGates)
      if (activeParallelGates >= 2) releaseBothGates?.()
      await Promise.race([
        bothGatesEntered,
        new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
      ])
      activeParallelGates -= 1
    }
    const verifyWorkspacePaths: string[] = []
    const reviewWorkspacePaths: string[] = []

    const worker: ManagedWorkflowWorker = withObligationVerifications({
      harness: 'pi',
      toolInventory: workerTools,
      plan: async () => {
        planCalls += 1
        throw new Error('simple v2.0 task should skip planner session')
      },
      run: async (input) => {
        stageCalls.push(input.stage)
        if (input.stage === 'execute') {
          const roleSection = input.context.sections.find((s) => s.id === 'role')
          expect(roleSection?.content).toContain('协议 2.0 自主工作轮次（autonomous_cycle）')
          const commit = await commitFile(
            input.workspace_path,
            'src/health.ts',
            'export const health = () => "ok"\n',
          )
          return okUsage({
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'execute',
              status: 'completed',
              summary: 'implemented health endpoint',
              commit,
              worktree_head: commit,
            } as never,
          })
        }
        if (input.stage === 'verify') {
          verifyWorkspacePaths.push(input.workspace_path)
          await enterParallelBarrier()
          const current = await head(input.workspace_path)
          return okUsage({
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'verify',
              status: 'completed',
              summary: 'verified isolated checkout',
              worktree_head: current,
              checks: [
                {
                  command: 'npm test',
                  exit_code: 0,
                  passed: true,
                  output_digest: sha256Text('ok'),
                  output_excerpt: 'ok',
                },
              ],
            } as never,
          })
        }
        if (input.stage === 'review') {
          reviewWorkspacePaths.push(input.workspace_path)
          await enterParallelBarrier()
          const current = await head(input.workspace_path)
          const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
          if (!digest.ok) throw new Error(digest.error.detail)
          return okUsage({
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'review',
              status: 'completed',
              summary: 'independent review passed',
              review: {
                reviewed_commit: current,
                diff_digest: digest.value,
                findings: [],
              },
            } as never,
          })
        }
        throw new Error('land stage must not invoke LLM worker in protocol 2.0')
      },
    })

    // 1. Daemon-mode coordinator tick (inlineTicket: false): direct intake + immediate materialization in 1 tick!
    const intake = await tickManagedWorkflow(worker, seeded.workflowId, { inlineTicket: false })
    expect(intake.ok).toBe(true)
    if (!intake.ok || intake.value === null) throw new Error('expected materialized workflow')
    expect(planCalls).toBe(0)
    expect(intake.value.action).toBe('materialized')
    expect(intake.value.nodeKey).toBe('main')

    const projBefore = await getManagedWorkflowProjection(seeded.workflowId)
    if (!projBefore.ok) throw new Error(projBefore.error.detail)
    expect(projBefore.value.nodes).toHaveLength(1)
    expect(projBefore.value.nodes[0]?.ticket_id).toBe('GH-42')
    expect(projBefore.value.nodes[0]?.acceptance).toEqual([
      'implement src/health.ts',
      'keep output deterministic',
    ])
    const taskId = projBefore.value.nodes[0]?.ticket_task_id
    if (taskId === null || taskId === undefined) throw new Error('missing ticket_task_id')

    // 2. Single ticket claim completes execute + parallel verify/review + deterministic land!
    const tickedTicket = await tickManagedTicket(worker, taskId)
    expect(tickedTicket.ok).toBe(true)
    if (!tickedTicket.ok || tickedTicket.value === null) throw new Error('expected ticket result')
    expect(tickedTicket.value.status).toBe('DONE')
    expect(stageCalls.sort()).toEqual(['execute', 'review', 'verify'])
    expect(maxConcurrentVerifyReview).toBe(2)
    expect(verifyWorkspacePaths[0]).not.toBe(reviewWorkspacePaths[0])

    const finalTask = await getManagedTicket(taskId)
    if (!finalTask.ok) throw new Error(finalTask.error.detail)
    expect(finalTask.value.attempts).toBe(1)
    expect(finalTask.value.status).toBe('DONE')

    const stages = await listManagedTicketStages(taskId)
    expect(stages.map((s) => `${s.stage}:${s.status}`).sort()).toEqual([
      'execute:SUCCEEDED',
      'land:SUCCEEDED',
      'review:SUCCEEDED',
      'verify:SUCCEEDED',
    ])

    // 3. Archive workflow cleanly with full 4-gate evidence!
    const archived = await tickManagedWorkflow(worker, seeded.workflowId, { inlineTicket: false })
    expect(archived.ok).toBe(true)
    if (!archived.ok || archived.value === null) throw new Error('expected archived workflow')
    expect(archived.value.status).toBe('DONE')
  })

  it.each(['普通当前技术核验', '真正的格式取舍'] as const)(
    '#589 并行 verify 的真实取舍等待保留同头 review（%s）',
    async (arm) => {
      const seeded = await seedRepoAndWorkflow({
        protocolVersion: '2.0',
        completionTarget: 'branch_ready',
      })
      const decisionKey = 'ticket.fixture.parallel-format-preference'
      const ownerAnswer = '保留旧格式兼容'
      const source = 'src/compat.ts'
      let needOwner = arm === '真正的格式取舍'
      let selectedCommit = ''
      const verifyHeads: string[] = []
      const reviewHeads: string[] = []
      let currentReviewDigest = ''
      const worker: ManagedWorkflowWorker = withObligationVerifications({
        harness: 'pi',
        toolInventory: workerTools,
        run: async (input) => {
          let output: ManagedTicketStageResult
          if (input.stage === 'execute') {
            selectedCommit = await commitFile(
              input.workspace_path,
              source,
              'export const version = 2\n',
            )
            output = {
              schema_version: '1.0',
              stage: 'execute',
              status: 'completed',
              summary: '隔离格式支持',
              commit: selectedCommit,
              worktree_head: selectedCommit,
            }
          } else if (input.stage === 'verify') {
            const current = await head(input.workspace_path)
            verifyHeads.push(current)
            if (!needOwner && arm === '真正的格式取舍') {
              const facts = input.context.sections.find(({ id }) => id === 'facts')
              expect(JSON.parse(facts?.content ?? '{}')).toMatchObject({
                human_decisions: expect.arrayContaining([
                  expect.objectContaining({ answer: ownerAnswer }),
                ]),
              })
            }
            output = {
              schema_version: '1.0',
              stage: 'verify',
              status: needOwner ? 'blocked' : 'completed',
              summary: needOwner ? '格式兼容性无法从工程事实推出' : '当前本地核验完成',
              worktree_head: current,
              ...(needOwner
                ? {
                    decision: {
                      decision_key: decisionKey,
                      kind: 'preference',
                      question: '保留旧输出格式，还是仅支持新格式？',
                      options: [ownerAnswer, '仅支持新格式'],
                      action_category: 'ticket_stage',
                      impact: {
                        environment: 'local',
                        reversibility: 'reversible',
                        affected_resources: [source],
                      },
                    },
                  }
                : {
                    checks: [
                      {
                        command: 'npm test',
                        exit_code: 0,
                        passed: true,
                        output_digest: sha256Text('fixture-ok'),
                        output_excerpt: 'ok',
                      },
                    ],
                  }),
            }
          } else if (input.stage === 'review') {
            const current = await head(input.workspace_path)
            reviewHeads.push(current)
            const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
            if (!digest.ok) throw digest.error
            currentReviewDigest = digest.value
            output = {
              schema_version: '1.0',
              stage: 'review',
              status: 'completed',
              summary: '当前并行评审通过',
              review: { reviewed_commit: current, diff_digest: currentReviewDigest, findings: [] },
            }
          } else {
            throw new Error('branch_ready 不应调用外部动作或模型 land')
          }
          return okUsage({ usage: ZERO_USAGE, output })
        },
      })

      expect(
        await tickManagedWorkflow(worker, seeded.workflowId, { inlineTicket: false }),
      ).toMatchObject({ ok: true, value: { action: 'materialized' } })
      const proj = await getManagedWorkflowProjection(seeded.workflowId)
      if (!proj.ok) throw proj.error
      const taskId = proj.value.nodes[0]?.ticket_task_id
      if (!taskId) throw new Error('没有并行任务')
      expect(await tickManagedTicket(worker, taskId)).toMatchObject({
        ok: true,
        value: { status: needOwner ? 'WAITING_HUMAN' : 'DONE' },
      })
      expect(verifyHeads).toEqual([selectedCommit])
      expect(reviewHeads).toEqual([selectedCommit])

      const saved = (await listManagedTicketStages(taskId)).find(({ stage }) => stage === 'review')
      expect(saved).toMatchObject({
        status: 'SUCCEEDED',
        output_commit: selectedCommit,
        result: {
          review: {
            reviewed_commit: selectedCommit,
            diff_digest: currentReviewDigest,
            findings: [],
          },
        },
      })
      const requests = await asOwner(
        async (c) =>
          (
            await c.query<{
              id: string
              revision: number
              status: string
              decision_key: string
              kind: string
            }>(
              `SELECT id,revision,status,decision_key,kind
           FROM managed_decision_request WHERE managed_ticket_task_id=$1`,
              [taskId],
            )
          ).rows,
      )
      if (!needOwner) {
        expect(requests).toEqual([])
        return
      }
      const [request] = requests
      expect(requests).toHaveLength(1)
      if (request === undefined) throw new Error('当前并行任务没有实际请求')
      expect(request).toMatchObject({
        status: 'WAITING_HUMAN',
        kind: 'preference',
        decision_key: decisionKey,
      })
      const now = new Date().toISOString()
      expect(
        await answerManagedTicketDecision(request.id, request.revision + 1, 'option-1', now),
      ).toMatchObject({ ok: false, error: { kind: 'NOT_FOUND' } })
      expect(await tickManagedTicket(worker, taskId)).toEqual(ok(null))
      expect(await getManagedTicket(taskId)).toMatchObject({
        ok: true,
        value: {
          status: 'WAITING_HUMAN',
          pending_decision_id: request.id,
          pending_decision_revision: request.revision,
        },
      })
      expect(
        await answerManagedTicketDecision(request.id, request.revision, 'option-1', now),
      ).toMatchObject({
        ok: true,
        value: {
          taskStatus: 'READY',
          resolution: {
            request_revision: request.revision + 1,
            disposition: 'human_confirmed',
            answer: ownerAnswer,
          },
        },
      })
      expect(await getManagedTicket(taskId)).toMatchObject({
        ok: true,
        value: {
          pending_decision_id: null,
          handoff: {
            last_decision: { request_id: request.id, request_revision: request.revision + 1 },
          },
        },
      })
      needOwner = false
      expect(await tickManagedTicket(worker, taskId)).toMatchObject({
        ok: true,
        value: { stage: 'verify', status: 'READY' },
      })
      expect(verifyHeads).toEqual([selectedCommit, selectedCommit])
      expect(
        (await listManagedTicketStages(taskId)).find(({ stage }) => stage === 'review'),
      ).toEqual(saved)
      let finished = false
      for (let index = 0; index < 3; index += 1) {
        const step = await tickManagedTicket(worker, taskId)
        if (!step.ok || step.value === null) throw new Error('未取得本地继续进度')
        if (step.value.status === 'DONE') {
          finished = true
          break
        }
        expect(step.value.status).toBe('READY')
      }
      expect(finished).toBe(true)
      expect(verifyHeads).toEqual([selectedCommit, selectedCommit])
      expect(reviewHeads).toEqual([selectedCommit])
      expect(
        (await listManagedTicketStages(taskId)).find(({ stage }) => stage === 'review'),
      ).toEqual(saved)
    },
  )

  it('delivers pr_ready and merged completion targets through action & check gateways without planner or land LLM calls', async () => {
    for (const target of ['pr_ready', 'merged'] as const) {
      await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
      const seeded = await seedRepoAndWorkflow({
        protocolVersion: '2.0',
        completionTarget: target,
      })
      const recorded = await recordDelegationPolicy(
        fixtureDeliveryPolicy(seeded.repoId, `file://${seeded.bareRemote}`),
      )
      if (!recorded.ok) throw new Error(recorded.error.detail)

      let commitSha = ''
      let headBranchName = ''
      let mergedRemote = false
      const prStates = {
        getPullRequest: async ({ number }: { readonly number: number }) =>
          ok({
            number,
            url: `https://example.test/pr/${number}`,
            state: mergedRemote ? ('closed' as const) : ('open' as const),
            merged: mergedRemote,
            headSha: commitSha,
            headBranch: headBranchName,
            baseBranch: 'main',
            mergeSha: mergedRemote ? commitSha : null,
            mergedAt: mergedRemote ? new Date().toISOString() : null,
            closedAt: mergedRemote ? new Date().toISOString() : null,
            mergeable: true,
            mergeableState: 'clean',
          }),
      }
      const worker: ManagedWorkflowWorker = withObligationVerifications({
        harness: 'pi',
        toolInventory: workerTools,
        pullRequests: prStates,
        run: async (input) => {
          if (input.stage === 'execute') {
            commitSha = await commitFile(
              input.workspace_path,
              `src/${target}.ts`,
              `export const target = "${target}"\n`,
            )
            return okUsage({
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: `implemented ${target}`,
                commit: commitSha,
                worktree_head: commitSha,
              } as never,
            })
          }
          if (input.stage === 'verify') {
            return okUsage({
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'verified',
                worktree_head: commitSha,
                checks: [
                  {
                    command: 'npm test',
                    exit_code: 0,
                    passed: true,
                    output_digest: sha256Text('pass'),
                    output_excerpt: 'pass',
                  },
                ],
              } as never,
            })
          }
          if (input.stage === 'review') {
            const digest = await diffDigest(input.workspace_path, input.baseline_commit, commitSha)
            if (!digest.ok) throw new Error(digest.error.detail)
            return okUsage({
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'review',
                status: 'completed',
                summary: 'reviewed',
                review: {
                  reviewed_commit: commitSha,
                  diff_digest: digest.value,
                  findings: [],
                },
              } as never,
            })
          }
          throw new Error('land must be deterministic')
        },
      })

      await tickManagedWorkflow(worker, seeded.workflowId, { inlineTicket: false })
      const proj = await getManagedWorkflowProjection(seeded.workflowId)
      if (!proj.ok) throw new Error(proj.error.detail)
      const taskId = proj.value.nodes[0]?.ticket_task_id
      if (!taskId) throw new Error('missing task')

      const ticked = await tickManagedTicket(worker, taskId)
      expect(ticked.ok && ticked.value?.status).toBe('WAITING_GATEWAY')

      const pushed = await runActionGatewayOnce({
        push: new GitCliPushGateway(),
        pullRequests: {
          createPullRequest: async () =>
            ok({
              number: 101,
              url: 'https://example.test/pr/101',
              created: true,
            }),
        },
      })
      if (!pushed.ok) throw new Error(pushed.error.detail)

      const taskBeforeCheck = await getManagedTicket(taskId)
      if (!taskBeforeCheck.ok) throw new Error(taskBeforeCheck.error.detail)
      const headBranch = String(
        (taskBeforeCheck.value.handoff as Record<string, unknown> | null)?.head_branch ??
          `ai/wf-${seeded.workflowId.slice(0, 8)}-main`,
      )
      headBranchName = headBranch
      const checked = await runCheckGatewayOnce({
        checks: {
          observeRequiredChecks: async (obs) =>
            ok({
              repoId: obs.repoId,
              repo: 'example/demo',
              remoteUrl: obs.remoteUrl,
              prNumber: obs.prNumber,
              prUrl: `https://example.test/pr/${obs.prNumber}`,
              prState: 'open',
              prMerged: false,
              prMergeable: true,
              prMergeableState: 'clean',
              headBranch,
              baseBranch: 'main',
              headSha: commitSha,
              observedAt: obs.observedAt,
              checks: [
                {
                  name: 'test',
                  source: 'check_run',
                  conclusion: 'success',
                  externalId: 'chk-1',
                  detailsUrl: null,
                },
              ],
            }),
        },
        pullRequestStates: prStates,
      })
      if (!checked.ok) throw new Error(checked.error.detail)
      const targets = await listCheckEvidence({ taskId })
      expect(targets[0]?.target.status).toBe('READY')

      if (target === 'merged') {
        await evaluateAndQueueMergeForReadyTicket({
          taskId,
          pullRequestStates: prStates,
        })
        await git(seeded.repo, 'fetch', 'origin')
        const mergedAction = await runActionGatewayOnce({
          push: new GitCliPushGateway(),
          pullRequests: {
            createPullRequest: async () =>
              ok({
                number: 101,
                url: 'https://example.test/pr/101',
                created: false,
              }),
          },
          pullRequestStates: prStates,
          pullRequestMerge: {
            mergePullRequest: async () => {
              mergedRemote = true
              await run('git', [
                '--git-dir',
                seeded.bareRemote,
                'update-ref',
                'refs/heads/main',
                commitSha,
              ])
              return ok({
                merged: true,
                sha: commitSha,
                message: 'squash merged',
              })
            },
          },
        })
        if (!mergedAction.ok) throw new Error(mergedAction.error.detail)
      }

      const archived = await tickManagedWorkflow(worker, seeded.workflowId, { inlineTicket: false })
      const taskAfter = await getManagedTicket(taskId)
      expect({
        target,
        wfStatus: archived.ok ? archived.value?.status : 'err',
        wfError: archived.ok ? archived.value?.error : archived.error.detail,
        taskStatus: taskAfter.ok ? taskAfter.value.status : 'err',
        taskError: taskAfter.ok ? taskAfter.value.last_error : taskAfter.error.detail,
      }).toEqual({
        target,
        wfStatus: 'DONE',
        wfError: undefined,
        taskStatus: target === 'merged' ? 'DONE' : 'PR_READY',
        taskError: null,
      })
    }
  })

  it('settles execute from clean git commit on protocol/receipt noise while preserving scope & blocked decision redlines', async () => {
    const seeded = await seedRepoAndWorkflow({
      protocolVersion: '2.0',
      completionTarget: 'branch_ready',
      scopePaths: ['src'],
    })

    const noisyAuthorWorker: ManagedWorkflowWorker = withObligationVerifications({
      harness: 'pi',
      toolInventory: workerTools,
      run: async (input) => {
        if (input.stage === 'execute') {
          await commitFile(
            input.workspace_path,
            'src/feature.ts',
            'export const feature = 1\n',
            'feat(feature): implement feature cleanly without JSON receipt',
          )
          // Simulate missing/truncated trailing JSON receipt (PROTOCOL_ERROR)
          return {
            ok: false,
            error: makeError('PROTOCOL_ERROR', 'harness output did not end with valid JSON object'),
            usage: ZERO_USAGE,
          }
        }
        if (input.stage === 'verify') {
          const current = await head(input.workspace_path)
          return okUsage({
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'verify',
              status: 'completed',
              summary: 'verified',
              worktree_head: current,
              checks: [
                {
                  command: 'npm test',
                  exit_code: 0,
                  passed: true,
                  output_digest: sha256Text('ok'),
                  output_excerpt: 'ok',
                },
              ],
            } as never,
          })
        }
        const current = await head(input.workspace_path)
        const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
        if (!digest.ok) throw new Error(digest.error.detail)
        return okUsage({
          usage: ZERO_USAGE,
          output: {
            schema_version: '1.0',
            stage: 'review',
            status: 'completed',
            summary: 'reviewed',
            review: {
              reviewed_commit: current,
              diff_digest: digest.value,
              findings: [],
            },
          } as never,
        })
      },
    })

    await tickManagedWorkflow(noisyAuthorWorker, seeded.workflowId, { inlineTicket: false })
    const proj = await getManagedWorkflowProjection(seeded.workflowId)
    if (!proj.ok) throw new Error(proj.error.detail)
    const taskId = proj.value.nodes[0]?.ticket_task_id
    if (!taskId) throw new Error('missing task')

    const settled = await tickManagedTicket(noisyAuthorWorker, taskId)
    expect(settled.ok && settled.value?.status).toBe('DONE')
    const stages = await listManagedTicketStages(taskId)
    const execStage = stages.find((s) => s.stage === 'execute')
    expect(execStage?.status).toBe('SUCCEEDED')
    expect((execStage?.evidence as Record<string, unknown>)?.receipt_repair).toEqual([
      'optional_on_clean_commit:synthesized_from_git_head',
    ])

    // Negative check: out-of-scope clean commit with broken receipt MUST STILL be blocked by scope gate!
    const outOfScopeSeeded = await seedRepoAndWorkflow({
      protocolVersion: '2.0',
      completionTarget: 'branch_ready',
      scopePaths: ['src'],
    })
    const outOfScopeWorker: ManagedWorkflowWorker = {
      harness: 'pi',
      toolInventory: workerTools,
      run: async (input) => {
        if (input.stage === 'execute') {
          await commitFile(input.workspace_path, 'outside/secret.ts', 'export const bad = true\n')
          return {
            ok: false,
            error: makeError('PROTOCOL_ERROR', 'missing json receipt'),
            usage: ZERO_USAGE,
          }
        }
        throw new Error('must not reach verify/review when scope gate fails')
      },
    }
    await tickManagedWorkflow(outOfScopeWorker, outOfScopeSeeded.workflowId, {
      inlineTicket: false,
    })
    const outProj = await getManagedWorkflowProjection(outOfScopeSeeded.workflowId)
    if (!outProj.ok) throw new Error(outProj.error.detail)
    const outTaskId = outProj.value.nodes[0]?.ticket_task_id
    if (!outTaskId) throw new Error('missing out task')
    const blockedRes = await tickManagedTicket(outOfScopeWorker, outTaskId)
    expect(blockedRes.ok && blockedRes.value?.status).toBe('PAUSED')
    const blockedTask = await getManagedTicket(outTaskId)
    expect(blockedTask.ok && blockedTask.value.last_error).toContain('SCOPE_VIOLATION')
  })

  const cases = [
    { prior: 0 },
    { prior: 3 },
    { prior: 8 },
    { prior: 3, blocked: 'stale' },
    { prior: 3, blocked: 'repeat' },
    { prior: 3, blocked: 'budget' },
  ]
  it.each(cases)('并行返工 %j', async ({ prior, blocked }) => {
    const seeded = await seedRepoAndWorkflow({
      protocolVersion: '2.0',
      completionTarget: 'branch_ready',
    })

    let executeRound = 0
    let secondExecuteSawVerifyRework = false
    let secondExecuteSawReviewFinding = false

    const worker: ManagedWorkflowWorker = withObligationVerifications({
      harness: 'pi',
      toolInventory: workerTools,
      run: async (input) => {
        if (input.stage === 'execute') {
          executeRound += 1
          if (executeRound === 2) {
            secondExecuteSawVerifyRework = input.context.sections.some(
              (s) => s.id === 'verify_rework',
            )
            secondExecuteSawReviewFinding = input.rework_notes.some((note) =>
              note.includes('missing null guard'),
            )
          }
          const commit = await commitFile(
            input.workspace_path,
            'src/calc.ts',
            `export const calc = () => ${executeRound}\n`,
          )
          return okUsage({
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'execute',
              status: 'completed',
              summary: `round ${executeRound}`,
              commit,
              worktree_head: commit,
            } as never,
          })
        }
        if (input.stage === 'verify') {
          const current = await head(input.workspace_path)
          const pass = executeRound >= 2 && blocked !== 'repeat'
          return okUsage({
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'verify',
              status: 'completed',
              summary: pass ? 'all green' : 'unit test failed',
              worktree_head: blocked === 'stale' ? input.baseline_commit : current,
              checks: [
                {
                  command: 'npm test',
                  exit_code: pass ? 0 : 1,
                  passed: pass,
                  output_digest: sha256Text(pass ? 'ok' : 'fail: expected 2 got 1'),
                  output_excerpt: pass ? 'ok' : 'fail: expected 2 got 1',
                },
              ],
            } as never,
          })
        }
        const current = await head(input.workspace_path)
        const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
        if (!digest.ok) throw new Error(digest.error.detail)
        const pass = executeRound >= 2 && blocked !== 'repeat'
        return okUsage({
          usage: ZERO_USAGE,
          output: {
            schema_version: '1.0',
            stage: 'review',
            status: pass ? 'completed' : 'rework',
            summary: pass ? 'clean' : 'needs guard',
            review: {
              reviewed_commit: current,
              diff_digest: digest.value,
              findings: pass
                ? []
                : [
                    {
                      id: 'F-1',
                      severity: 'high',
                      disposition: 'open',
                      summary:
                        executeRound === 1
                          ? 'src/calc.ts: missing null guard'
                          : 'src/calc.ts:   missing null guard ',
                      reason: 'edge case throws TypeError',
                    },
                  ],
            },
          } as never,
        })
      },
    })

    await tickManagedWorkflow(worker, seeded.workflowId, { inlineTicket: false })
    const proj = await getManagedWorkflowProjection(seeded.workflowId)
    if (!proj.ok) throw new Error(proj.error.detail)
    const taskId = proj.value.nodes[0]?.ticket_task_id
    if (!taskId) throw new Error('missing task')

    if (prior > 0) {
      await asOwner((c) =>
        c.query('UPDATE managed_ticket_task SET rework_count=$2,max_attempts=$3 WHERE id=$1', [
          taskId,
          prior,
          blocked === 'budget' ? 1 : blocked === 'repeat' ? 5 : 2,
        ]),
      )
    }
    // Round 1: execute -> parallel verify (fails) + review (rework) -> combined single rework!
    const round1 = await tickManagedTicket(worker, taskId)
    if (blocked === 'stale' || blocked === 'budget') {
      const stopped = await getManagedTicket(taskId)
      if (!stopped.ok) throw new Error(stopped.error.detail)
      expect(stopped.value.status).toBe('PAUSED')
      expect(stopped.value.rework_count).toBe(prior)
      if (blocked === 'stale') expect(stopped.value.last_error).toContain('STALE_EVIDENCE')
      return
    }
    expect(round1.ok && round1.value?.status).toBe('READY')
    const afterRound1 = await getManagedTicket(taskId)
    if (!afterRound1.ok) throw new Error(afterRound1.error.detail)
    expect(afterRound1.value.current_stage).toBe('execute')
    expect(afterRound1.value.rework_count).toBe(prior + 1)

    // Round 2: execute fixes both -> parallel verify + review pass -> deterministic land -> DONE!
    const round2 = await tickManagedTicket(worker, taskId)
    if (blocked === 'repeat') {
      expect(round2.ok && round2.value?.status).toBe('PAUSED')
      expect(executeRound).toBe(2)
      return
    }
    expect(round2.ok && round2.value?.status).toBe('DONE')
    expect(secondExecuteSawVerifyRework).toBe(true)
    expect(secondExecuteSawReviewFinding).toBe(true)
    const afterRound2 = await getManagedTicket(taskId)
    if (!afterRound2.ok) throw new Error(afterRound2.error.detail)
    expect(afterRound2.value.rework_count).toBe(prior + 1)
    expect(afterRound2.value.attempts).toBe(2)
  })

  it('routes multi-ticket Epic requests through planner DAG in v2.0 and preserves v1.0 sequential compatibility', async () => {
    const epicSeeded = await seedRepoAndWorkflow({
      protocolVersion: '2.0',
      completionTarget: 'branch_ready',
      request: '[Epic] 拆分为多个子任务依赖推进：\n- Ticket 1: core\n- Ticket 2: adapter',
    })
    let epicPlanCalls = 0
    const epicWorker: ManagedWorkflowWorker = {
      harness: 'pi',
      toolInventory: workerTools,
      plan: async () => {
        epicPlanCalls += 1
        return okUsage({
          usage: ZERO_USAGE,
          output: fixtureRoutePlan('M', 2),
        })
      },
      run: async () => {
        throw new Error('not reached in plan assertion')
      },
    }

    const plannedEpic = await tickManagedWorkflow(epicWorker, epicSeeded.workflowId, {
      inlineTicket: true,
    })
    expect(plannedEpic.ok && plannedEpic.value?.action).toBe('planned')
    expect(epicPlanCalls).toBe(1)

    // v1.0 in-flight compatibility check
    const v1Seeded = await seedRepoAndWorkflow({
      protocolVersion: '1.0',
      completionTarget: 'branch_ready',
    })
    let v1PlanCalls = 0
    let v1LandCalls = 0
    const v1Worker: ManagedWorkflowWorker = withObligationVerifications({
      harness: 'pi',
      toolInventory: workerTools,
      plan: async () => {
        v1PlanCalls += 1
        return okUsage({ usage: ZERO_USAGE, output: fixtureRoutePlan('S', 1) })
      },
      run: async (input) => {
        if (input.stage === 'execute') {
          const commit = await commitFile(
            input.workspace_path,
            'src/v1.ts',
            'export const v1 = 1\n',
          )
          return okUsage({
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'execute',
              status: 'completed',
              summary: 'v1 execute',
              commit,
              worktree_head: commit,
            } as never,
          })
        }
        const current = await head(input.workspace_path)
        if (input.stage === 'verify') {
          return okUsage({
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'verify',
              status: 'completed',
              summary: 'v1 verify',
              worktree_head: current,
              checks: [
                {
                  command: 'true',
                  exit_code: 0,
                  passed: true,
                  output_digest: sha256Text('ok'),
                  output_excerpt: 'ok',
                },
              ],
            } as never,
          })
        }
        if (input.stage === 'review') {
          const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
          if (!digest.ok) throw new Error(digest.error.detail)
          return okUsage({
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'review',
              status: 'completed',
              summary: 'v1 review',
              review: {
                reviewed_commit: current,
                diff_digest: digest.value,
                findings: [],
              },
            } as never,
          })
        }
        v1LandCalls += 1
        const branch = await git(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
        return okUsage({
          usage: ZERO_USAGE,
          output: {
            schema_version: '1.0',
            stage: 'land',
            status: 'completed',
            summary: 'v1 land',
            land: {
              branch,
              commit: current,
              action_intent: {
                kind: 'push_and_pr',
                remote: 'origin',
                pr_title: 'v1 pr',
                pr_body: 'v1 body',
              },
            },
          } as never,
        })
      },
    })
    for (let i = 0; i < 8; i++) {
      const res = await tickManagedWorkflow(v1Worker, v1Seeded.workflowId, { inlineTicket: true })
      if (!res.ok) throw new Error(res.error.detail)
      if (res.value?.status === 'DONE') break
    }
    const v1Row = await asRole('keel_control', (c) =>
      c.query<{ status: string }>('SELECT status FROM managed_workflow WHERE id=$1', [
        v1Seeded.workflowId,
      ]),
    )
    expect(v1Row.rows[0]?.status).toBe('DONE')
    expect(v1PlanCalls).toBe(1)
    expect(v1LandCalls).toBe(1)
  })

  it('high_autonomy 下独立 verify 返工与协议 1.0 串行返工均可在有实质进展时跨过 3 轮交付，且拦截同错误/diff 回滚震荡 (#507)', async () => {
    // 1. 协议 2.0：仅 verify 失败（review 0 发现）连续 4 轮渐进修复，第 5 轮通过并 DONE
    {
      const seeded = await seedRepoAndWorkflow({
        protocolVersion: '2.0',
        completionTarget: 'branch_ready',
      })
      let round = 0
      const verifyOnlyWorker: ManagedWorkflowWorker = withObligationVerifications({
        harness: 'pi',
        toolInventory: workerTools,
        plan: async () => okUsage({ usage: ZERO_USAGE, output: fixtureRoutePlan('S', 1) }),
        run: async (input) => {
          if (input.stage === 'execute') {
            round += 1
            const commit = await commitFile(
              input.workspace_path,
              'src/verify-only.ts',
              `export const step = ${round}\n`,
            )
            return okUsage({
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: `fix step ${round}`,
                commit,
                worktree_head: commit,
              } as never,
            })
          }
          const current = await head(input.workspace_path)
          if (input.stage === 'verify') {
            const remainingFailures = Math.max(0, 5 - round)
            const checks = Array.from({ length: 4 }, (_, idx) => {
              const failed = idx < remainingFailures
              return {
                command: `check-${idx + 1}`,
                exit_code: failed ? 1 : 0,
                passed: !failed,
                output_digest: sha256Text(failed ? `fail-${idx + 1}` : 'ok'),
                output_excerpt: failed ? `failure in module ${idx + 1}` : 'ok',
              }
            })
            return okUsage({
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: remainingFailures === 0 ? 'all pass' : `remaining=${remainingFailures}`,
                worktree_head: current,
                checks,
              } as never,
            })
          }
          const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
          if (!digest.ok) throw new Error(digest.error.detail)
          return okUsage({
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'review',
              status: 'completed',
              summary: 'clean review',
              review: {
                reviewed_commit: current,
                diff_digest: digest.value,
                findings: [],
              },
            } as never,
          })
        },
      })
      await tickManagedWorkflow(verifyOnlyWorker, seeded.workflowId, {
        inlineTicket: false,
      })
      const proj = await getManagedWorkflowProjection(seeded.workflowId)
      const taskId = proj.ok ? proj.value.nodes[0]?.ticket_task_id : null
      if (!taskId) throw new Error('missing task')
      for (let i = 0; i < 6; i += 1) {
        const t = await tickManagedTicket(verifyOnlyWorker, taskId)
        expect(t.ok).toBe(true)
        if (t.ok && t.value?.status === 'DONE') break
      }
      const done = await getManagedTicket(taskId)
      expect(done.ok && done.value.status).toBe('DONE')
      expect(done.ok && done.value.rework_count).toBe(4)
      expect(round).toBe(5)
    }

    // 2. 协议 1.0：串行 review 连续 4 轮新增不同 finding，第 5 轮通过并 DONE
    {
      const seeded = await seedRepoAndWorkflow({
        protocolVersion: '1.0',
        completionTarget: 'branch_ready',
      })
      let round = 0
      const v1ReworkWorker: ManagedWorkflowWorker = withObligationVerifications({
        harness: 'pi',
        toolInventory: workerTools,
        plan: async () => okUsage({ usage: ZERO_USAGE, output: fixtureRoutePlan('S', 1) }),
        run: async (input) => {
          if (input.stage === 'execute') {
            round += 1
            const commit = await commitFile(
              input.workspace_path,
              'src/v1-rework.ts',
              `export const v1Round = ${round}\n`,
            )
            return okUsage({
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: `v1 round ${round}`,
                commit,
                worktree_head: commit,
              } as never,
            })
          }
          const current = await head(input.workspace_path)
          if (input.stage === 'verify') {
            return okUsage({
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'verify ok',
                worktree_head: current,
                checks: [
                  {
                    command: 'npm test',
                    exit_code: 0,
                    passed: true,
                    output_digest: sha256Text('ok'),
                    output_excerpt: 'ok',
                  },
                ],
              } as never,
            })
          }
          if (input.stage === 'review') {
            const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
            if (!digest.ok) throw new Error(digest.error.detail)
            const reworkNeeded = round <= 4
            return okUsage({
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'review',
                status: reworkNeeded ? 'rework' : 'completed',
                summary: reworkNeeded ? `finding ${round}` : 'approved',
                review: {
                  reviewed_commit: current,
                  diff_digest: digest.value,
                  findings: reworkNeeded
                    ? [
                        {
                          id: `F-${round}`,
                          severity: 'medium',
                          disposition: 'open',
                          summary: `src/v1-rework.ts: missing guard ${round}`,
                          reason: `v1 invariant ${round}`,
                        },
                      ]
                    : [],
                },
              } as never,
            })
          }
          const branch = await git(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
          return okUsage({
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'land',
              status: 'completed',
              summary: 'v1 land',
              land: {
                branch,
                commit: current,
                action_intent: {
                  kind: 'push_and_pr',
                  remote: 'origin',
                  pr_title: 'v1 multi rework',
                  pr_body: 'done',
                },
              },
            } as never,
          })
        },
      })
      for (let i = 0; i < 20; i += 1) {
        const res = await tickManagedWorkflow(v1ReworkWorker, seeded.workflowId, {
          inlineTicket: true,
        })
        if (!res.ok) throw new Error(res.error.detail)
        if (res.value?.status === 'DONE') break
      }
      const wfProj = await getManagedWorkflowProjection(seeded.workflowId)
      expect(wfProj.ok && wfProj.value.workflow.status).toBe('DONE')
      expect(round).toBe(5)
    }

    // 3. 负例 A：独立 verify 仅变更时间戳/耗时且无进展 -> 立即 PAUSED(REWORK_LIMIT) 不空转
    {
      const seeded = await seedRepoAndWorkflow({
        protocolVersion: '2.0',
        completionTarget: 'branch_ready',
      })
      let round = 0
      const stuckVerifyWorker: ManagedWorkflowWorker = {
        harness: 'pi',
        toolInventory: workerTools,
        plan: async () => okUsage({ usage: ZERO_USAGE, output: fixtureRoutePlan('S', 1) }),
        run: async (input) => {
          if (input.stage === 'execute') {
            round += 1
            const commit = await commitFile(
              input.workspace_path,
              'src/stuck.ts',
              `export const attempt = ${round}\n`,
            )
            return okUsage({
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: `try ${round}`,
                commit,
                worktree_head: commit,
              } as never,
            })
          }
          const current = await head(input.workspace_path)
          if (input.stage === 'verify') {
            const excerpt =
              round === 1
                ? 'TypeError: cannot read x at 2026-12-12T00:00:01.000Z (120ms)'
                : 'TypeError: cannot read x at 2026-12-12T00:05:09.000Z (480ms)'
            return okUsage({
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'unit test failed',
                worktree_head: current,
                checks: [
                  {
                    command: 'pnpm test',
                    exit_code: 1,
                    passed: false,
                    output_digest: sha256Text(excerpt),
                    output_excerpt: excerpt,
                  },
                ],
              } as never,
            })
          }
          const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
          if (!digest.ok) throw new Error(digest.error.detail)
          return okUsage({
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'review',
              status: 'completed',
              summary: 'ok',
              review: { reviewed_commit: current, diff_digest: digest.value, findings: [] },
            } as never,
          })
        },
      }
      await tickManagedWorkflow(stuckVerifyWorker, seeded.workflowId, {
        inlineTicket: false,
      })
      const proj = await getManagedWorkflowProjection(seeded.workflowId)
      const taskId = proj.ok ? proj.value.nodes[0]?.ticket_task_id : null
      if (!taskId) throw new Error('missing task')
      const r1 = await tickManagedTicket(stuckVerifyWorker, taskId)
      expect(r1.ok && r1.value?.status).toBe('READY')
      const r2 = await tickManagedTicket(stuckVerifyWorker, taskId)
      expect(r2.ok && r2.value?.status).toBe('PAUSED')
      const stopped = await getManagedTicket(taskId)
      expect(stopped.ok && stopped.value.last_error).toContain('REWORK_LIMIT')
      expect(round).toBe(2)
    }

    // 4. 负例 B：diff_digest 回滚到已驳回提交快照 -> 即使更换 review 措辞也阻断
    {
      const seeded = await seedRepoAndWorkflow({
        protocolVersion: '2.0',
        completionTarget: 'branch_ready',
      })
      let round = 0
      const oscillateWorker: ManagedWorkflowWorker = {
        harness: 'pi',
        toolInventory: workerTools,
        plan: async () => okUsage({ usage: ZERO_USAGE, output: fixtureRoutePlan('S', 1) }),
        run: async (input) => {
          if (input.stage === 'execute') {
            round += 1
            // 第 1 轮写入 v1；第 2 轮改写 v2（有新改动继续）；第 3 轮改回 v1 触发 diff_digest 回滚震荡拦截
            const body =
              round === 2
                ? 'export const value = "intermediate"\n'
                : 'export const value = "reverted"\n'
            const commit = await commitFile(
              input.workspace_path,
              'src/osc.ts',
              body,
              `round ${round}`,
            )
            return okUsage({
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'execute',
                status: 'completed',
                summary: `osc ${round}`,
                commit,
                worktree_head: commit,
              } as never,
            })
          }
          const current = await head(input.workspace_path)
          if (input.stage === 'verify') {
            return okUsage({
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'completed',
                summary: 'ok',
                worktree_head: current,
                checks: [
                  {
                    command: 'true',
                    exit_code: 0,
                    passed: true,
                    output_digest: sha256Text('ok'),
                    output_excerpt: 'ok',
                  },
                ],
              } as never,
            })
          }
          const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
          if (!digest.ok) throw new Error(digest.error.detail)
          return okUsage({
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'review',
              status: 'rework',
              summary: `rephrased ${round}`,
              review: {
                reviewed_commit: current,
                diff_digest: digest.value,
                findings: [
                  {
                    id: `F-OSC-${round}`,
                    severity: 'high',
                    disposition: 'open',
                    summary: `brand new phrasing ${round}`,
                    reason: `different reason ${round}`,
                  },
                ],
              },
            } as never,
          })
        },
      }
      await tickManagedWorkflow(oscillateWorker, seeded.workflowId, {
        inlineTicket: false,
      })
      const proj = await getManagedWorkflowProjection(seeded.workflowId)
      const taskId = proj.ok ? proj.value.nodes[0]?.ticket_task_id : null
      if (!taskId) throw new Error('missing task')
      const r1 = await tickManagedTicket(oscillateWorker, taskId)
      expect(r1.ok && r1.value?.status).toBe('READY')
      const r2 = await tickManagedTicket(oscillateWorker, taskId)
      expect(r2.ok && r2.value?.status).toBe('READY')
      const r3 = await tickManagedTicket(oscillateWorker, taskId)
      expect(r3.ok && r3.value?.status).toBe('PAUSED')
      const stopped = await getManagedTicket(taskId)
      expect(stopped.ok && stopped.value.last_error).toContain('REWORK_LIMIT')
    }
  })

  it('#593 阶段技术可恢复失败零建单自愈与真实业务偏好单次建单触达对照', async () => {
    // 路径 A：verify 首次可恢复失败自动返工后通过 -> DONE 且 0 DecisionRequest、0 waiting_human 外发
    const techSeed = await seedRepoAndWorkflow({
      protocolVersion: '2.0',
      completionTarget: 'branch_ready',
      externalIssue: 'acme/stage-touch#593',
    })
    await asOwner((c) =>
      c.query("UPDATE repo SET issue_writeback='comment' WHERE id=$1", [techSeed.repoId]),
    )
    let techVerifyAttempt = 0
    let techVersion = 0
    const techWorker: ManagedWorkflowWorker = withObligationVerifications({
      harness: 'pi',
      toolInventory: workerTools,
      plan: async () => okUsage({ usage: ZERO_USAGE, output: fixtureRoutePlan('S', 1) }),
      run: async (input) => {
        if (input.stage === 'execute') {
          techVersion += 1
          const commit = await commitFile(
            input.workspace_path,
            'src/tech-stage.ts',
            `export const rev = ${techVersion}\n`,
          )
          return okUsage({
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'execute',
              status: 'completed',
              summary: `impl ${techVersion}`,
              commit,
              worktree_head: commit,
            } as never,
          })
        }
        const current = await head(input.workspace_path)
        if (input.stage === 'verify') {
          techVerifyAttempt += 1
          const okNow = techVerifyAttempt >= 2
          return okUsage({
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'verify',
              status: 'completed',
              summary: okNow ? 'verified' : 'transient lint check failed',
              worktree_head: current,
              checks: [
                {
                  command: 'pnpm test',
                  exit_code: okNow ? 0 : 1,
                  passed: okNow,
                  output_digest: sha256Text(okNow ? 'pass' : 'fail-1'),
                  output_excerpt: okNow ? 'ok' : 'lint error',
                },
              ],
            } as never,
          })
        }
        const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
        if (!digest.ok) throw new Error(digest.error.detail)
        return okUsage({
          usage: ZERO_USAGE,
          output: {
            schema_version: '1.0',
            stage: 'review',
            status: 'completed',
            summary: 'clean',
            review: {
              reviewed_commit: current,
              diff_digest: digest.value,
              findings: [],
            },
          } as never,
        })
      },
    })
    for (let i = 0; i < 6; i += 1) {
      const res = await tickManagedWorkflow(techWorker, techSeed.workflowId, {
        inlineTicket: true,
      })
      if (res.ok && res.value?.status === 'DONE') break
    }
    const techComments: string[] = []
    await drainIssueWriteback(
      {
        createIssueComment: async (_remote, _num, body) => {
          techComments.push(body)
          return ok({
            id: techComments.length,
            body,
            author: 'keel-bot',
            createdAt: '2026-12-05T00:00:00Z',
          })
        },
        closeIssue: async () => ok(undefined),
        listIssueComments: async () => ok({ comments: [], truncated: false }),
        issueActor: async () => ok('keel-bot'),
      },
      '2026-12-05T00:00:00Z',
      { workflowId: techSeed.workflowId },
    )
    const techProj = await getManagedWorkflowProjection(techSeed.workflowId)
    expect(techProj.ok && techProj.value.workflow.status).toBe('DONE')
    const techDecisions = await asOwner((c) =>
      c.query('SELECT id FROM managed_decision_request WHERE repo_id=$1', [techSeed.repoId]),
    )
    const techWaitingNotices = await asOwner((c) =>
      c.query(
        "SELECT id FROM issue_delivery WHERE managed_workflow_id=$1 AND event_name='waiting_human'",
        [techSeed.workflowId],
      ),
    )
    expect(techDecisions.rows).toEqual([])
    expect(techWaitingNotices.rows).toEqual([])

    // 路径 B：同仓库下 verify 遇到真实业务偏好阻断时建单并保留并行 review，单次外发 -> 答复 1 次即完成
    const bizSeed = await seedRepoAndWorkflow({
      protocolVersion: '2.0',
      completionTarget: 'branch_ready',
      externalIssue: 'acme/stage-touch#594',
    })
    await asOwner((c) =>
      c.query("UPDATE repo SET issue_writeback='comment' WHERE id=$1", [bizSeed.repoId]),
    )
    let resolvedPreference = false
    const bizWorker: ManagedWorkflowWorker = withObligationVerifications({
      harness: 'pi',
      toolInventory: workerTools,
      plan: async () => okUsage({ usage: ZERO_USAGE, output: fixtureRoutePlan('S', 1) }),
      run: async (input) => {
        if (input.stage === 'execute') {
          const commit = await commitFile(
            input.workspace_path,
            'src/biz-stage.ts',
            'export const mode = "pending"\n',
          )
          return okUsage({
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'execute',
              status: 'completed',
              summary: 'impl',
              commit,
              worktree_head: commit,
            } as never,
          })
        }
        const current = await head(input.workspace_path)
        if (input.stage === 'verify') {
          if (!resolvedPreference) {
            return okUsage({
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0',
                stage: 'verify',
                status: 'blocked',
                summary: '需确认保留旧配置兼容开关还是直接切换',
                worktree_head: current,
                decision: {
                  decision_key: 'biz.compat.toggle',
                  kind: 'preference',
                  question: '是否保留旧配置兼容开关？',
                  options: ['保留兼容开关', '直接切换'],
                  action_category: 'business_tradeoff',
                  impact: {
                    environment: 'local',
                    reversibility: 'reversible',
                    affected_resources: ['src/biz-stage.ts'],
                  },
                },
              } as never,
            })
          }
          return okUsage({
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'verify',
              status: 'completed',
              summary: 'verified after choice',
              worktree_head: current,
              checks: [
                {
                  command: 'pnpm test',
                  exit_code: 0,
                  passed: true,
                  output_digest: sha256Text('pass'),
                  output_excerpt: 'ok',
                },
              ],
            } as never,
          })
        }
        const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
        if (!digest.ok) throw new Error(digest.error.detail)
        return okUsage({
          usage: ZERO_USAGE,
          output: {
            schema_version: '1.0',
            stage: 'review',
            status: 'completed',
            summary: 'clean review',
            review: {
              reviewed_commit: current,
              diff_digest: digest.value,
              findings: [],
            },
          } as never,
        })
      },
    })
    let waitStatus: string | undefined
    for (let i = 0; i < 4; i += 1) {
      await tickManagedWorkflow(bizWorker, bizSeed.workflowId, {
        inlineTicket: true,
      })
      const p = await getManagedWorkflowProjection(bizSeed.workflowId)
      waitStatus = p.ok ? p.value.workflow.status : undefined
      if (waitStatus === 'WAITING_HUMAN') break
    }
    expect(waitStatus).toBe('WAITING_HUMAN')
    const projWait = await getManagedWorkflowProjection(bizSeed.workflowId)
    const bizTaskId = projWait.ok ? projWait.value.nodes[0]?.ticket_task_id : null
    if (!bizTaskId) throw new Error('missing biz task')
    const reqRow = await asOwner((c) =>
      c.query<{ id: string; revision: number }>(
        "SELECT id, revision FROM managed_decision_request WHERE managed_ticket_task_id=$1 AND status='WAITING_HUMAN'",
        [bizTaskId],
      ),
    )
    expect(reqRow.rows).toHaveLength(1)
    const stagesBefore = await listManagedTicketStages(bizTaskId)
    expect(stagesBefore.some((s) => s.stage === 'review' && s.status === 'SUCCEEDED')).toBe(true)

    const bizComments: string[] = []
    const bizGw = {
      createIssueComment: async (_remote: string, _num: number, body: string) => {
        bizComments.push(body)
        return ok({
          id: bizComments.length + 20,
          body,
          author: 'keel-bot',
          createdAt: '2026-12-05T00:01:00Z',
        })
      },
      closeIssue: async () => ok(undefined),
      listIssueComments: async () => ok({ comments: [], truncated: false }),
      issueActor: async () => ok('keel-bot'),
    }
    expect(
      await drainIssueWriteback(bizGw, '2026-12-05T00:01:00Z', { workflowId: bizSeed.workflowId }),
    ).toBeGreaterThanOrEqual(1)
    expect(
      await drainIssueWriteback(bizGw, '2026-12-05T00:01:30Z', { workflowId: bizSeed.workflowId }),
    ).toBe(0)
    expect(bizComments.filter((c) => c.includes('是否保留旧配置兼容开关'))).toHaveLength(1)

    resolvedPreference = true
    const bizReq = reqRow.rows[0]
    if (bizReq === undefined) throw new Error('missing biz decision request')
    const answered = await answerManagedTicketDecision(
      bizReq.id,
      bizReq.revision,
      'option-1',
      '2026-12-05T00:02:00Z',
    )
    expect(answered.ok).toBe(true)
    let bizDoneStatus: string | undefined
    for (let i = 0; i < 4; i += 1) {
      const doneTick = await tickManagedWorkflow(bizWorker, bizSeed.workflowId, {
        inlineTicket: true,
      })
      bizDoneStatus = doneTick.ok ? doneTick.value?.status : undefined
      if (bizDoneStatus === 'DONE') break
    }
    expect(bizDoneStatus).toBe('DONE')
  })
})
