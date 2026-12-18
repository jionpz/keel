import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
import { asOwner, closePool } from '../../fact/db.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import type { JstackRoutePackage } from '../../generated/managed.js'
import { sha256Text } from '../../shared/canonical-json.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { publishHighAutonomyPolicy } from './autonomy-policy.js'
import { resolveManagedPrDecision } from './pr-decision-control.js'
import { extractStageObligationSnapshot } from './requirement-obligations.js'
import { getManagedTicketTask } from './ticket-store.js'
import { diffDigest } from './ticket-workspace.js'
import {
  createManagedWorkflow,
  getManagedWorkflowProjection,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 120_000 })

const run = promisify(execFile)
const NOW = '2026-11-11T00:00:00.000Z'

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

interface HandoffPrRecord {
  number: number
  url: string
  headBranch: string
  baseBranch: string
  headSha: string
  baseSha: string
  merged: boolean
  closed: boolean
  mergeSha: string | null
  files: PullRequestFile[]
}

/**
 * 真实 bare 仓库驱动的 PR/Merge/Check 网关，按 Git 三路差异真实计算 PR files 与 squash merge。
 */
class HandoffBarePrGateway
  implements
    PullRequestGateway,
    PullRequestStateGateway,
    PullRequestMergeGateway,
    RequiredCheckGateway
{
  private nextPrNumber = 100
  readonly prsByBranch = new Map<string, HandoffPrRecord>()
  readonly prsByNumber = new Map<number, HandoffPrRecord>()
  readonly mergeCalls: PullRequestMergeInput[] = []

  constructor(
    readonly remotePath: string,
    readonly scratchRoot: string,
    readonly defaultBranch = 'main',
    readonly slug = 'acme/handoff',
  ) {}

  async readBaseSha(): Promise<string> {
    return git(this.remotePath, 'rev-parse', `refs/heads/${this.defaultBranch}`)
  }

  async createPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo>> {
    const headSha = await git(this.remotePath, 'rev-parse', `refs/heads/${input.headBranch}`)
    const baseSha = await this.readBaseSha()
    const existing = this.prsByBranch.get(input.headBranch)
    if (existing !== undefined) {
      existing.headSha = headSha
      existing.baseSha = baseSha
      return ok({ number: existing.number, url: existing.url, created: false })
    }
    const number = ++this.nextPrNumber
    const url = `https://github.com/${this.slug}/pull/${number}`
    const rec: HandoffPrRecord = {
      number,
      url,
      headBranch: input.headBranch,
      baseBranch: input.baseBranch,
      headSha,
      baseSha,
      merged: false,
      closed: false,
      mergeSha: null,
      files: [],
    }
    this.prsByBranch.set(input.headBranch, rec)
    this.prsByNumber.set(number, rec)
    return ok({ number, url, created: true })
  }

  private async refresh(rec: HandoffPrRecord): Promise<void> {
    if (rec.merged || rec.closed) return
    rec.headSha = await git(this.remotePath, 'rev-parse', `refs/heads/${rec.headBranch}`)
    rec.baseSha = await this.readBaseSha()
    const diffOut = await git(
      this.remotePath,
      'diff',
      '--name-only',
      `${rec.baseSha}...${rec.headSha}`,
    ).catch(() => '')
    rec.files = diffOut
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((filename) => ({ filename, previousFilename: null }))
  }

  async observeRequiredChecks(
    input: RequiredCheckObservationInput,
  ): Promise<Result<RequiredCheckSnapshot>> {
    const rec = this.prsByNumber.get(input.prNumber)
    if (rec === undefined) return err(makeError('NOT_FOUND', `PR #${input.prNumber} 不存在`))
    await this.refresh(rec)
    const isBehind = await run('git', [
      '-C',
      this.remotePath,
      'merge-base',
      '--is-ancestor',
      rec.baseSha,
      rec.headSha,
    ])
      .then(() => false)
      .catch(() => true)
    return ok({
      repoId: input.repoId,
      repo: this.slug,
      remoteUrl: input.remoteUrl,
      prNumber: rec.number,
      prUrl: rec.url,
      prState: rec.merged || rec.closed ? 'closed' : 'open',
      prMergeable: true,
      prMergeableState: isBehind ? 'behind' : 'clean',
      headBranch: rec.headBranch,
      baseBranch: rec.baseBranch,
      headSha: input.expectedHeadSha ?? rec.headSha,
      baseSha: rec.baseSha,
      observedAt: input.observedAt,
      checks: [
        {
          name: 'ci/test',
          source: 'check_run',
          conclusion: 'success',
          externalId: `cr-${rec.number}`,
          detailsUrl: `https://github.com/${this.slug}/runs/${rec.number}`,
        },
      ],
    })
  }

  async getPullRequest(input: PullRequestStateInput): Promise<Result<PullRequestState>> {
    const rec = this.prsByNumber.get(input.number)
    if (rec === undefined) return err(makeError('NOT_FOUND', `PR #${input.number} 不存在`))
    await this.refresh(rec)
    const isBehind =
      !rec.merged &&
      (await run('git', [
        '-C',
        this.remotePath,
        'merge-base',
        '--is-ancestor',
        rec.baseSha,
        rec.headSha,
      ])
        .then(() => false)
        .catch(() => true))
    return ok({
      number: rec.number,
      url: rec.url,
      state: rec.merged || rec.closed ? 'closed' : 'open',
      merged: rec.merged,
      mergedAt: rec.merged ? NOW : null,
      mergeSha: rec.mergeSha,
      closedAt: rec.merged || rec.closed ? NOW : null,
      headSha: rec.headSha,
      headBranch: rec.headBranch,
      baseBranch: rec.baseBranch,
      baseSha: rec.baseSha,
      mergeable: true,
      mergeableState: rec.merged ? 'clean' : isBehind ? 'behind' : 'clean',
    })
  }

  async mergePullRequest(input: PullRequestMergeInput): Promise<Result<PullRequestMergeResult>> {
    this.mergeCalls.push(input)
    const rec = this.prsByNumber.get(input.prNumber)
    if (rec === undefined) return err(makeError('NOT_FOUND', `PR #${input.prNumber} 不存在`))
    await this.refresh(rec)
    const workDir = join(this.scratchRoot, `sq-${rec.number}-${randomUUID().slice(0, 8)}`)
    await run('git', ['clone', '-b', this.defaultBranch, this.remotePath, workDir])
    await git(workDir, 'config', 'user.name', 'Keel Squash Bot')
    await git(workDir, 'config', 'user.email', 'bot@example.test')
    await git(workDir, 'fetch', 'origin', rec.headBranch)
    await git(workDir, 'merge', '--squash', 'FETCH_HEAD')
    await git(workDir, 'commit', '-m', input.commitTitle ?? `merge #${rec.number}`)
    await git(workDir, 'push', 'origin', this.defaultBranch)
    const mergeSha = await git(workDir, 'rev-parse', 'HEAD')
    await rm(workDir, { recursive: true, force: true })
    rec.merged = true
    rec.mergeSha = mergeSha
    rec.baseSha = mergeSha
    return ok({ merged: true, sha: mergeSha, message: 'Squash merged' })
  }

  async deleteBranch(_input: DeleteBranchInput): Promise<Result<boolean>> {
    return ok(true)
  }

  async listPullRequestFiles(
    input: PullRequestStateInput,
  ): Promise<Result<readonly PullRequestFile[]>> {
    const rec = this.prsByNumber.get(input.number)
    if (rec !== undefined) await this.refresh(rec)
    return ok(rec?.files ?? [])
  }
}

async function setupHandoffRepo(
  baseDir: string,
  opts: {
    readonly suffix: string
    readonly commitPolicy?: {
      readonly commit_message_template?: string
      readonly commit_types?: readonly string[]
      readonly commit_scopes?: readonly string[]
      readonly merge_commit_title_template?: string
    }
  },
) {
  const remote = join(baseDir, `remote-${opts.suffix}.git`)
  const root = join(baseDir, `repo-${opts.suffix}`)
  const worktreeRoot = join(baseDir, `wt-${opts.suffix}`)
  const scratch = join(baseDir, `scratch-${opts.suffix}`)
  await mkdir(worktreeRoot, { recursive: true })
  await mkdir(scratch, { recursive: true })
  await run('git', ['init', '--bare', remote])
  await run('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
  await run('git', ['init', '-b', 'main', root])
  await git(root, 'config', 'user.name', 'Keel Test')
  await git(root, 'config', 'user.email', 'keel@example.test')
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFile(join(root, 'src', 'shared.ts'), 'export const shared = "initial"\n')
  await git(root, 'add', '-A')
  await git(root, 'commit', '-m', 'chore: initial base')
  await git(root, 'remote', 'add', 'origin', remote)
  await git(root, 'push', '-u', 'origin', 'main')
  const initialBaseSha = await git(root, 'rev-parse', 'HEAD')

  const repoId = randomUUID()
  const remoteUrl = `file://${remote}`
  const cp = opts.commitPolicy
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(
         id,provider,remote_url,default_branch,local_path,issue_writeback,
         merge_method,delete_branch_on_merge,max_auto_merge_files,elevated_review,
         commit_message_template,commit_types,commit_scopes,merge_commit_title_template
       ) VALUES($1,'github',$2,'main',$3,'comment_and_close','squash',true,30,'off',$4,$5::text[],$6::text[],$7)`,
      [
        repoId,
        remoteUrl,
        root,
        cp?.commit_message_template ?? null,
        cp?.commit_types ?? null,
        cp?.commit_scopes ?? null,
        cp?.merge_commit_title_template ?? null,
      ],
    ),
  )
  const published = await publishHighAutonomyPolicy({
    projectId: repoId,
    owner: 'owner-422',
    now: NOW,
  })
  if (!published.ok) throw new Error(published.error.detail)
  const hub = new HandoffBarePrGateway(remote, scratch, 'main', `acme/${opts.suffix}`)
  return { repoId, remote, remoteUrl, root, worktreeRoot, scratch, initialBaseSha, hub }
}

function okStage<T>(value: T): { readonly ok: true; readonly value: T } {
  return { ok: true, value }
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

describe('#422 开发交接、菱形依赖汇聚、merge_sync 提交头保留与 review diff 隔离', () => {
  it('completion_target=merged 下游在 squash 合并后基于真实 merge_sha 物化，PR /files 不含上游文件并归档 DONE', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-422-merged-chain-'))
    tempDirs.push(dir)
    const repo = await setupHandoffRepo(dir, { suffix: 'chain' })

    const pkg = fixtureRoutePackage({
      completionTarget: 'merged',
    }) as unknown as JstackRoutePackage
    const pkgPath = join(dir, 'pkg-chain.json')
    await writeFile(pkgPath, JSON.stringify(pkg))

    const created = await createManagedWorkflow(
      repo.repoId,
      pkgPath,
      '[Epic] two stage squash chain',
      {
        scopePaths: ['src'],
        worktreeRoot: repo.worktreeRoot,
      },
    )
    if (!created.ok) throw new Error(created.error.detail)
    const workflowId = created.value

    const baseWorker = {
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
        const factsJson = input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}'
        const key = (JSON.parse(factsJson) as { workflow_node?: { node_key?: string } })
          .workflow_node?.node_key
        if (!key) throw new Error('missing workflow_node.node_key in facts')
        if (input.stage === 'execute') {
          const targetFile = key === 'a' ? 'src/upstream_a.ts' : 'src/downstream_b.ts'
          await writeFile(join(input.workspace_path, targetFile), `export const ${key} = 1\n`)
          await git(input.workspace_path, 'add', '-A')
          await git(input.workspace_path, 'commit', '-m', `feat: implement ${key}`)
          const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
          return okStage({
            usage: {
              tokens_in: 10,
              tokens_out: 10,
              cost_usd: 0.001,
              cost_basis: 'billed' as const,
            },
            output: {
              schema_version: '1.0' as const,
              stage: 'execute' as const,
              status: 'completed' as const,
              summary: 'ok',
              commit: sha,
            },
          })
        }
        if (input.stage === 'verify') {
          const snap = extractStageObligationSnapshot(input.context)
          return okStage({
            usage: {
              tokens_in: 10,
              tokens_out: 10,
              cost_usd: 0.001,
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
              ...(snap.obligations.length > 0
                ? {
                    obligation_verifications: snap.obligations.map((o) => ({
                      obligation_id: o.obligation_id,
                      status: 'satisfied' as const,
                      basis: `verified obligation ${o.obligation_id}`,
                      check_commands: ['pnpm test'],
                    })),
                  }
                : {}),
            },
          })
        }
        if (input.stage === 'review') {
          const digest = await diffDigest(
            input.workspace_path,
            input.baseline_commit,
            input.input_commit,
          )
          if (!digest.ok) throw new Error(digest.error.detail)
          const snap = extractStageObligationSnapshot(input.context)
          return okStage({
            usage: {
              tokens_in: 10,
              tokens_out: 10,
              cost_usd: 0.001,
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
              ...(snap.obligations.length > 0
                ? {
                    obligation_verifications: snap.obligations.map((o) => ({
                      obligation_id: o.obligation_id,
                      status: 'satisfied' as const,
                      basis: `reviewed obligation ${o.obligation_id}`,
                    })),
                  }
                : {}),
            },
          })
        }
        const branch = await git(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
        return okStage({
          usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.001, cost_basis: 'billed' as const },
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
                pr_title: `feat: ${key}`,
                pr_body: 'body',
              },
            },
          },
        })
      },
    }
    const claude = {
      ...baseWorker,
      harness: 'claude-code',
      toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
    }
    const worker: ManagedWorkflowWorker = {
      ...baseWorker,
      selectStage: (s) => (s === 'review' ? claude : baseWorker),
      pullRequests: repo.hub,
      plan: async () =>
        okStage({
          usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.001, cost_basis: 'billed' as const },
          output: {
            ...fixtureRoutePlan('M', 2),
            tickets: [
              {
                key: 'a',
                ticket_id: 'T-A',
                title: 'node A',
                size: 'XS' as const,
                depends_on: [],
                scope_paths: ['src'],
                acceptance: ['ok'],
              },
              {
                key: 'b',
                ticket_id: 'T-B',
                title: 'node B',
                size: 'XS' as const,
                depends_on: ['a'],
                scope_paths: ['src'],
                acceptance: ['ok'],
              },
            ],
          },
        }),
    }

    for (let step = 0; step < 30; step++) {
      const tick = await tickManagedWorkflow(worker, workflowId)
      if (!tick.ok) throw new Error(tick.error.detail)
      await runActionGatewayOnce({
        push: new GitCliPushGateway(null),
        pullRequests: repo.hub,
        pullRequestStates: repo.hub,
        pullRequestMerge: repo.hub,
      })
      await observeThenEvaluateDelivery({ checks: repo.hub }, { pullRequestStates: repo.hub })
      const wf = await getManagedWorkflowProjection(workflowId)
      if (wf.ok && wf.value.workflow.status === 'PAUSED') {
        throw new Error(`test1 paused: ${wf.value.workflow.last_error}`)
      }
      if (wf.ok && wf.value.workflow.status === 'DONE') break
    }

    const wfEnd = await getManagedWorkflowProjection(workflowId)
    expect(wfEnd.ok && wfEnd.value.workflow.status).toBe('DONE')
    const nodeA = wfEnd.ok ? wfEnd.value.nodes.find((n) => n.node_key === 'a') : undefined
    const nodeB = wfEnd.ok ? wfEnd.value.nodes.find((n) => n.node_key === 'b') : undefined
    const prA = repo.hub.prsByNumber.get(101)
    const prB = repo.hub.prsByNumber.get(102)
    expect(prA?.mergeSha).toMatch(/^[a-f0-9]{40}$/)
    expect(nodeA?.output_commit).toBe(prA?.mergeSha)
    expect(nodeB?.base_commit).toBe(prA?.mergeSha)
    expect(prB?.files.map((f) => f.filename)).toEqual(['src/downstream_b.ts'])
  })

  it('菱形汇聚 {A, B} -> C：无冲突双分支自动生成确定性集成基线交付；行级冲突 fail-closed 返回 DEPENDENCY_HANDOFF_CONFLICT', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-422-fanin-'))
    tempDirs.push(dir)
    const repoClean = await setupHandoffRepo(dir, { suffix: 'fan-clean' })

    const makeFanWorker = (
      hub: HandoffBarePrGateway,
      opts: { readonly conflictShared: boolean },
    ): ManagedWorkflowWorker => {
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
          const factsJson = input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}'
          const key =
            (JSON.parse(factsJson) as { workflow_node?: { node_key?: string } }).workflow_node
              ?.node_key ?? 'c'
          if (input.stage === 'execute') {
            if (opts.conflictShared && (key === 'a' || key === 'b')) {
              await writeFile(
                join(input.workspace_path, 'src', 'shared.ts'),
                `export const shared = "${key}"\n`,
              )
            } else {
              if (key === 'c') {
                // 确认在 C 的 worktree 内同时可见 A 与 B 的成果
                await access(join(input.workspace_path, 'src', 'mod_a.ts'))
                await access(join(input.workspace_path, 'src', 'mod_b.ts'))
              }
              await writeFile(
                join(input.workspace_path, 'src', `mod_${key}.ts`),
                `export const ${key} = true\n`,
              )
            }
            await git(input.workspace_path, 'add', '-A')
            await git(input.workspace_path, 'commit', '-m', `feat: node ${key}`)
            const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
            return okStage({
              usage: {
                tokens_in: 10,
                tokens_out: 10,
                cost_usd: 0.001,
                cost_basis: 'billed' as const,
              },
              output: {
                schema_version: '1.0' as const,
                stage: 'execute' as const,
                status: 'completed' as const,
                summary: 'ok',
                commit: sha,
              },
            })
          }
          if (input.stage === 'verify') {
            const snap = extractStageObligationSnapshot(input.context)
            return okStage({
              usage: {
                tokens_in: 10,
                tokens_out: 10,
                cost_usd: 0.001,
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
                ...(snap.obligations.length > 0
                  ? {
                      obligation_verifications: snap.obligations.map((o) => ({
                        obligation_id: o.obligation_id,
                        status: 'satisfied' as const,
                        basis: `verified obligation ${o.obligation_id}`,
                        check_commands: ['pnpm test'],
                      })),
                    }
                  : {}),
              },
            })
          }
          if (input.stage === 'review') {
            const digest = await diffDigest(
              input.workspace_path,
              input.baseline_commit,
              input.input_commit,
            )
            if (!digest.ok) throw new Error(digest.error.detail)
            const snap = extractStageObligationSnapshot(input.context)
            return okStage({
              usage: {
                tokens_in: 10,
                tokens_out: 10,
                cost_usd: 0.001,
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
                ...(snap.obligations.length > 0
                  ? {
                      obligation_verifications: snap.obligations.map((o) => ({
                        obligation_id: o.obligation_id,
                        status: 'satisfied' as const,
                        basis: `reviewed obligation ${o.obligation_id}`,
                      })),
                    }
                  : {}),
              },
            })
          }
          const branch = await git(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
          return okStage({
            usage: {
              tokens_in: 10,
              tokens_out: 10,
              cost_usd: 0.001,
              cost_basis: 'billed' as const,
            },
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
                  pr_title: `feat: ${key}`,
                  pr_body: 'body',
                },
              },
            },
          })
        },
      }
      const claude = {
        ...stageWorker,
        harness: 'claude-code',
        toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
      }
      return {
        ...stageWorker,
        selectStage: (s) => (s === 'review' ? claude : stageWorker),
        pullRequests: hub,
        plan: async () =>
          okStage({
            usage: {
              tokens_in: 10,
              tokens_out: 10,
              cost_usd: 0.001,
              cost_basis: 'billed' as const,
            },
            output: {
              ...fixtureRoutePlan('M', 3),
              tickets: [
                {
                  key: 'a',
                  ticket_id: 'T-FA',
                  title: 'fan A',
                  size: 'XS' as const,
                  depends_on: [],
                  scope_paths: ['src'],
                  acceptance: ['ok'],
                },
                {
                  key: 'b',
                  ticket_id: 'T-FB',
                  title: 'fan B',
                  size: 'XS' as const,
                  depends_on: [],
                  scope_paths: ['src'],
                  acceptance: ['ok'],
                },
                {
                  key: 'c',
                  ticket_id: 'T-FC',
                  title: 'fan C',
                  size: 'XS' as const,
                  depends_on: ['a', 'b'],
                  scope_paths: ['src'],
                  acceptance: ['ok'],
                },
              ],
            },
          }),
      }
    }

    const pkgPrReady = fixtureRoutePackage({
      completionTarget: 'pr_ready',
    }) as unknown as JstackRoutePackage
    const pkgPath = join(dir, 'pkg-fan.json')
    await writeFile(pkgPath, JSON.stringify(pkgPrReady))

    // 1. 无冲突汇聚：A 与 B 并行在不同提交线完成后，C 自动合入两者生成集成基线并交付 DONE
    const wfClean = await createManagedWorkflow(repoClean.repoId, pkgPath, '[Epic] clean diamond', {
      scopePaths: ['src'],
      worktreeRoot: repoClean.worktreeRoot,
    })
    if (!wfClean.ok) throw new Error(wfClean.error.detail)
    const workerClean = makeFanWorker(repoClean.hub, { conflictShared: false })
    for (let i = 0; i < 40; i++) {
      const t = await tickManagedWorkflow(workerClean, wfClean.value)
      if (!t.ok) throw new Error(t.error.detail)
      await runActionGatewayOnce({ push: new GitCliPushGateway(null), pullRequests: repoClean.hub })
      await observeThenEvaluateDelivery(
        { checks: repoClean.hub },
        { pullRequestStates: repoClean.hub },
      )
      const cur = await getManagedWorkflowProjection(wfClean.value)
      if (cur.ok && cur.value.workflow.status === 'PAUSED') {
        throw new Error(`test2 clean paused: ${cur.value.workflow.last_error}`)
      }
      if (cur.ok && cur.value.workflow.status === 'DONE') break
    }
    const cleanDone = await getManagedWorkflowProjection(wfClean.value)
    expect(cleanDone.ok && cleanDone.value.workflow.status).toBe('DONE')
    const nodeC = cleanDone.ok ? cleanDone.value.nodes.find((n) => n.node_key === 'c') : undefined
    expect(nodeC?.status).toBe('ARCHIVED')
    if (nodeC?.worktree_path) {
      await access(join(nodeC.worktree_path, 'src', 'mod_a.ts'))
      await access(join(nodeC.worktree_path, 'src', 'mod_b.ts'))
      await access(join(nodeC.worktree_path, 'src', 'mod_c.ts'))
    }

    // 2. 冲突汇聚：A 与 B 修改同一行 src/shared.ts -> C 物化必须 fail-closed 到 PAUSED 且带 DEPENDENCY_HANDOFF_CONFLICT
    const repoConflict = await setupHandoffRepo(dir, { suffix: 'fan-conflict' })
    const wfConflict = await createManagedWorkflow(
      repoConflict.repoId,
      pkgPath,
      '[Epic] conflict diamond',
      {
        scopePaths: ['src'],
        worktreeRoot: repoConflict.worktreeRoot,
      },
    )
    if (!wfConflict.ok) throw new Error(wfConflict.error.detail)
    const workerConflict = makeFanWorker(repoConflict.hub, { conflictShared: true })
    for (let i = 0; i < 30; i++) {
      const t = await tickManagedWorkflow(workerConflict, wfConflict.value)
      if (!t.ok) throw new Error(t.error.detail)
      await runActionGatewayOnce({
        push: new GitCliPushGateway(null),
        pullRequests: repoConflict.hub,
      })
      await observeThenEvaluateDelivery(
        { checks: repoConflict.hub },
        { pullRequestStates: repoConflict.hub },
      )
      const cur = await getManagedWorkflowProjection(wfConflict.value)
      if (cur.ok && cur.value.workflow.status === 'PAUSED') break
    }
    const conflictState = await getManagedWorkflowProjection(wfConflict.value)
    expect(conflictState.ok && conflictState.value.workflow.status).toBe('PAUSED')
    expect(conflictState.ok && conflictState.value.workflow.last_error).toContain(
      'DEPENDENCY_HANDOFF_CONFLICT',
    )
    expect(conflictState.ok && conflictState.value.workflow.last_error).toContain('src/shared.ts')
  })

  it('merge_sync 后保留 execute 语义提交头（commit_policy）、review 隔离 diff 与 author_harness；不合规提交头按 merge_pr.commit_policy 降级并支持人工 approve 放行', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-422-sync-commit-'))
    tempDirs.push(dir)
    const repo = await setupHandoffRepo(dir, {
      suffix: 'sync-cp',
      commitPolicy: {
        commit_message_template: '{type}({scope}): {summary}',
        commit_types: ['feat', 'fix'],
        commit_scopes: ['core'],
        merge_commit_title_template: '{type}({scope}): {summary} (#{pr_number})',
      },
    })

    const pkg = fixtureRoutePackage({
      completionTarget: 'merged',
    }) as unknown as JstackRoutePackage
    const pkgPath = join(dir, 'pkg-sync.json')
    await writeFile(pkgPath, JSON.stringify(pkg))

    const created = await createManagedWorkflow(repo.repoId, pkgPath, 'sync with commit policy', {
      scopePaths: ['src'],
      worktreeRoot: repo.worktreeRoot,
    })
    if (!created.ok) throw new Error(created.error.detail)
    const workflowId = created.value

    const observedReviewFacts: Array<{
      facts: Record<string, unknown>
      sections: readonly { id: string; content: string }[]
    }> = []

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
          await writeFile(
            join(input.workspace_path, 'src', 'ticket_only.ts'),
            'export const ticketOnly = 1\n',
          )
          await git(input.workspace_path, 'add', '-A')
          await git(input.workspace_path, 'commit', '-m', 'feat(core): add cached loader')
          const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
          return okStage({
            usage: {
              tokens_in: 10,
              tokens_out: 10,
              cost_usd: 0.001,
              cost_basis: 'billed' as const,
            },
            output: {
              schema_version: '1.0' as const,
              stage: 'execute' as const,
              status: 'completed' as const,
              summary: 'ok',
              commit: sha,
            },
          })
        }
        if (input.stage === 'verify') {
          return okStage({
            usage: {
              tokens_in: 10,
              tokens_out: 10,
              cost_usd: 0.001,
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
          })
        }
        if (input.stage === 'review') {
          const factsJson = input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}'
          observedReviewFacts.push({
            facts: JSON.parse(factsJson) as Record<string, unknown>,
            sections: input.context.sections.map((s) => ({ id: s.id, content: s.content })),
          })
          const digest = await diffDigest(
            input.workspace_path,
            input.baseline_commit,
            input.input_commit,
          )
          if (!digest.ok) throw new Error(digest.error.detail)
          return okStage({
            usage: {
              tokens_in: 10,
              tokens_out: 10,
              cost_usd: 0.001,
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
          })
        }
        const branch = await git(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
        return okStage({
          usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.001, cost_basis: 'billed' as const },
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
                pr_title: 'feat(core): add cached loader',
                pr_body: 'body',
              },
            },
          },
        })
      },
    }
    const claude = {
      ...stageWorker,
      harness: 'claude-code',
      toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
    }
    const worker: ManagedWorkflowWorker = {
      ...stageWorker,
      selectStage: (s) => (s === 'review' ? claude : stageWorker),
      pullRequests: repo.hub,
      plan: async () =>
        okStage({
          usage: { tokens_in: 10, tokens_out: 10, cost_usd: 0.001, cost_basis: 'billed' as const },
          output: {
            ...fixtureRoutePlan('XS', 1),
            tickets: [
              {
                key: 't1',
                ticket_id: 'T-422',
                title: 'cached loader',
                size: 'XS' as const,
                depends_on: [],
                scope_paths: ['src'],
                acceptance: ['ok'],
              },
            ],
          },
        }),
    }

    // 先推进至 PR_READY 并排队 merge_pr
    for (let i = 0; i < 8; i++) {
      const t = await tickManagedWorkflow(worker, workflowId)
      if (!t.ok) throw new Error(t.error.detail)
      if (t.value?.status === 'PAUSED') {
        const wfPaused = await getManagedWorkflowProjection(workflowId)
        throw new Error(
          `test3 paused: ${wfPaused.ok ? wfPaused.value.workflow.last_error : 'unknown'}`,
        )
      }
      if (t.value?.status === 'WAITING_GATEWAY') break
    }
    const gwPush0 = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: { createPullRequest: (input) => repo.hub.createPullRequest(input) },
    })
    expect(gwPush0.ok && gwPush0.value?.status).toBe('SUCCEEDED')
    const chk0 = await observeThenEvaluateDelivery(
      { checks: repo.hub },
      { pullRequestStates: repo.hub },
    )
    expect(chk0.ok && chk0.value?.status).toBe('READY')

    // 在 merge_pr 执行前向 main 推送包含 upstream_1.ts 与 upstream_2.ts 的外部提交 -> 强制触发 merge_sync
    const extDir = join(dir, 'ext-upstream')
    await run('git', ['clone', '-b', 'main', repo.remote, extDir])
    await git(extDir, 'config', 'user.name', 'Upstream Dev')
    await git(extDir, 'config', 'user.email', 'up@example.test')
    await writeFile(join(extDir, 'src', 'upstream_1.ts'), 'export const u1 = 1\n')
    await writeFile(join(extDir, 'src', 'upstream_2.ts'), 'export const u2 = 2\n')
    await git(extDir, 'add', '-A')
    await git(extDir, 'commit', '-m', 'chore: upstream advances')
    await git(extDir, 'push', 'origin', 'main')
    const upstreamBaseSha = await git(extDir, 'rev-parse', 'HEAD')

    const syncTrigger = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: repo.hub,
      pullRequestMerge: repo.hub,
    })
    expect(syncTrigger.ok && syncTrigger.value?.status).toBe('FAILED')

    // 重验 -> review -> land -> push_and_pr -> check -> merge_pr
    for (let i = 0; i < 8; i++) {
      const t = await tickManagedWorkflow(worker, workflowId)
      if (!t.ok) throw new Error(t.error.detail)
      if (t.value?.status === 'WAITING_GATEWAY') break
    }
    await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: { createPullRequest: (input) => repo.hub.createPullRequest(input) },
    })
    await observeThenEvaluateDelivery({ checks: repo.hub }, { pullRequestStates: repo.hub })
    const finalMerge = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: repo.hub,
      pullRequestStates: repo.hub,
      pullRequestMerge: repo.hub,
    })
    expect(finalMerge.ok && finalMerge.value?.status).toBe('SUCCEEDED')
    expect(repo.hub.mergeCalls.at(-1)?.commitTitle).toBe('feat(core): add cached loader (#101)')

    // 验证第二次 review（merge_sync 后）上下文隔离与 author_harness
    const syncReviewCtx = observedReviewFacts.at(-1)
    expect(syncReviewCtx?.facts.effective_diff_base).toBe(upstreamBaseSha)
    expect(syncReviewCtx?.facts.isolated_changed_files).toEqual(['src/ticket_only.ts'])
    const isoSection = syncReviewCtx?.sections.find((s) => s.id === 'review_diff_isolation')
    expect(isoSection?.content).toContain(`${upstreamBaseSha}..`)
    expect(isoSection?.content).toContain('src/ticket_only.ts')

    const taskId = (
      await asOwner((c) =>
        c.query<{ id: string }>(
          'SELECT ticket_task_id AS id FROM managed_workflow_node WHERE workflow_id=$1',
          [workflowId],
        ),
      )
    ).rows[0]?.id
    if (!taskId) throw new Error('missing taskId')
    expect((await getManagedTicketTask(taskId))?.status).toBe('MERGED')

    const reviewGateRow = (
      await asOwner((c) =>
        c.query<{ author_harness: string | null; heterogeneous: boolean | null }>(
          `SELECT evidence->'review_gate'->>'author_harness' AS author_harness,
                  (evidence->'review_gate'->>'heterogeneous')::boolean AS heterogeneous
           FROM managed_ticket_stage
           WHERE task_id=$1 AND stage='review' AND status='SUCCEEDED'
           ORDER BY attempt DESC LIMIT 1`,
          [taskId],
        ),
      )
    ).rows[0]
    expect(reviewGateRow?.author_harness).toBe('pi')
    expect(reviewGateRow?.heterogeneous).toBe(true)

    // 同步测试：当头部本身违反 merge_commit_title_template（无法提取模板字段且无 fallback）时，merge_pr 应规范降级 WAITING_HUMAN 并可 approve 放行
    // 宽松仓库挂出实际 core PR，再登记只允许 release 的合并规则，验证新规则仍阻止自动合并。
    const repoDowngrade = await setupHandoffRepo(dir, {
      suffix: 'cp-downgrade',
      commitPolicy: {},
    })
    const wfBad = await createManagedWorkflow(repoDowngrade.repoId, pkgPath, 'bad commit title', {
      scopePaths: ['src'],
      worktreeRoot: repoDowngrade.worktreeRoot,
    })
    if (!wfBad.ok) throw new Error(wfBad.error.detail)

    const badCommitWorker: ManagedWorkflowWorker = {
      ...stageWorker,
      run: async (input) => {
        if (input.stage === 'execute') {
          await writeFile(join(input.workspace_path, 'src', 'bad.ts'), 'export const bad = 1\n')
          await git(input.workspace_path, 'add', '-A')
          await git(input.workspace_path, 'commit', '-m', 'wip bad commit message')
          const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
          return okStage({
            usage: {
              tokens_in: 10,
              tokens_out: 10,
              cost_usd: 0.001,
              cost_basis: 'billed' as const,
            },
            output: {
              schema_version: '1.0' as const,
              stage: 'execute' as const,
              status: 'completed' as const,
              summary: 'ok',
              commit: sha,
            },
          })
        }
        if (input.stage === 'land') {
          const branch = await git(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
          return okStage({
            usage: {
              tokens_in: 10,
              tokens_out: 10,
              cost_usd: 0.001,
              cost_basis: 'billed' as const,
            },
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
                  pr_title: 'wip bad title',
                  pr_body: 'body',
                },
              },
            },
          })
        }
        return stageWorker.run(input)
      },
      selectStage: (s) =>
        s === 'review' ? { ...claude, run: (input) => stageWorker.run(input) } : stageWorker,
      pullRequests: repoDowngrade.hub,
      ...(worker.plan === undefined ? {} : { plan: worker.plan }),
    }
    for (let i = 0; i < 8; i++) {
      const t = await tickManagedWorkflow(badCommitWorker, wfBad.value)
      if (!t.ok) throw new Error(t.error.detail)
      if (t.value?.status === 'WAITING_GATEWAY') break
    }
    const createFixturePr = vi.fn((input: PullRequestInput) =>
      repoDowngrade.hub.createPullRequest(input),
    )
    const pendingPr = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: { createPullRequest: createFixturePr },
    })
    expect(pendingPr.ok && pendingPr.value?.status).toBe('SUCCEEDED')
    expect(createFixturePr.mock.calls[0]?.[0].title).toMatch(/^feat\(core\): /u)
    await observeThenEvaluateDelivery(
      { checks: repoDowngrade.hub },
      { pullRequestStates: repoDowngrade.hub },
    )
    await asOwner((c) =>
      c.query(
        'UPDATE repo SET commit_types=$2::text[], commit_scopes=$3::text[], commit_message_check=$4, merge_commit_title_template=$5 WHERE id=$1',
        [
          repoDowngrade.repoId,
          ['feat'],
          ['release'],
          '^feat\\(release\\): .+',
          '{pr_title} (#{pr_number})',
        ],
      ),
    )
    const blockedMerge = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: repoDowngrade.hub,
      pullRequestStates: repoDowngrade.hub,
      pullRequestMerge: repoDowngrade.hub,
    })
    expect(blockedMerge.ok && blockedMerge.value?.status).toBe('BLOCKED')
    expect(repoDowngrade.hub.mergeCalls).toHaveLength(0)

    const badTaskId = (
      await asOwner((c) =>
        c.query<{ id: string }>(
          'SELECT ticket_task_id AS id FROM managed_workflow_node WHERE workflow_id=$1',
          [wfBad.value],
        ),
      )
    ).rows[0]?.id
    if (!badTaskId) throw new Error('missing badTaskId')
    const badTask = await getManagedTicketTask(badTaskId)
    expect(badTask?.status).toBe('WAITING_HUMAN')
    expect(badTask?.last_error).toContain('COMMIT_POLICY_DOWNGRADE')

    // 人工批准 merge_pr.commit_policy 后立即完成合入
    const headShaBad = (badTask?.handoff as { head_sha?: string } | null)?.head_sha ?? ''
    const approved = await resolveManagedPrDecision({
      taskId: badTaskId,
      decision: 'approve',
      headSha: headShaBad,
      reason: '豁免提交标题模板并合入',
      actorId: 'owner-422',
      now: '2026-11-11T00:10:00.000Z',
    })
    expect(approved.ok).toBe(true)
    const afterApproveMerge = await runActionGatewayOnce({
      push: new GitCliPushGateway(null),
      pullRequests: repoDowngrade.hub,
      pullRequestStates: repoDowngrade.hub,
      pullRequestMerge: repoDowngrade.hub,
    })
    expect(afterApproveMerge.ok && afterApproveMerge.value?.status).toBe('SUCCEEDED')
    expect((await getManagedTicketTask(badTaskId))?.status).toBe('MERGED')
  })
})
