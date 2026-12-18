import { observeThenEvaluateDelivery } from '../../acceptance/delivery-step.js'
/**
 * 跨项目系统级自愈闭环 E2E 与负例测试（#376）。
 *
 * 覆盖：
 *   1. 6 类可信归属 + 跨仓聚合路由到授权目标仓 + 同仓业务修复 + unknown 调查态不乱建单 + 越权拒绝；
 *   2. advisory lock + 并发监督去重 + createIssue 响应丢失/重启 UNCERTAIN_ISSUE 对账 + 预算 + 脱敏；
 *   3. 严格负例防误判：健康 RUNNING 租约、人工显式暂停、诊断后已进展历史旧诊断、control_generation 漂移；
 *   4. 证据驱动恢复门禁负例（not_planned/duplicate/无PR关闭/CI未过/未知版本/已合并未部署/探针失败）+ 预授权升级通道回滚与生效审计；
 *   5. 真实 PG + 隔离 Git 仓 + Stub GitHub 多仓全链路：防饥饿调度（poller urgent + claimWorkflow + claimTicket）+ 同/跨工作流独立兄弟节点持续交付 DONE + 修复上线验证后原任务恢复交付 DONE；
 *   6. external_dependency 与多次失败有界重排/隔离退出 + C2（keel_execution 零权限）。
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerRepoMain } from '../../cli/register-repo.js'
import { buildDefaultComponents } from '../../cli/service.js'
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
  CreateIssueInput,
  IssueBodySnapshot,
  IssueComment,
  IssueCommentPage,
  IssueGateway,
  IssueLinkedPullRequestRef,
  IssueStateReason,
} from '../../contracts/issue-gateway.js'
import type { ManagedTicketDecisionRunner } from '../../contracts/managed.js'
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
import { loadModelRoutingSettings } from '../../execution/model-routing.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { GitCliPushGateway } from '../../fact/git-push.js'
import type { GitHubProvider } from '../../fact/github-provider.js'
import type { JstackRoutePackage, TianwenDecision } from '../../generated/managed.js'
import {
  createStopToken,
  orderDrivesForRound,
  type PollerDeps,
  scanOnce,
} from '../../ingress/poller.js'
import { sha256Text } from '../../shared/canonical-json.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { runService } from '../service/runtime.js'
import { runActionGatewayOnce } from './action-gateway.js'
import { publishHighAutonomyPolicy } from './autonomy-policy.js'
import { listDelegationPolicies, revokeDelegationPolicy } from './decision-store.js'
import { evaluateAndQueueMergeForReadyTicket } from './merge-controller.js'
import type {
  ComponentVersionSnapshot,
  SystemicHealingConfig,
  SystemicUpgradeChannel,
} from './systemic-healing-policy.js'
import {
  aggregateAndLinkSystemicFault,
  defaultSystemicFaultProbe,
} from './systemic-healing-store.js'
import { resetSupervisorScanCursor, tickTianwenSupervisor } from './tianwen-supervisor.js'
import { pauseManagedTicket } from './ticket-control.js'
import { getManagedTicket, tickManagedTicket } from './ticket-runtime.js'
import { claimManagedTicketTask, ticketEvent } from './ticket-store.js'
import { diffDigest } from './ticket-workspace.js'
import {
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'
import { claimManagedWorkflow } from './workflow-store.js'

vi.setConfig({ testTimeout: 45_000 })

const run = promisify(execFile)
const BASE_MS = Date.now()
const NOW = new Date(BASE_MS - 600_000).toISOString()
const currentIso = () => new Date().toISOString()
const TEST_USAGE = {
  tokens_in: 100,
  tokens_out: 50,
  cost_usd: 0.01,
  cost_basis: 'billed' as const,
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

interface RepoFixture {
  readonly repoId: string
  readonly root: string
  readonly remote: string
  readonly remoteUrl: string
  readonly worktreeRoot: string
  readonly policyId: string
  readonly policyVersion: number
}

async function initRepoFixture(label = 'ai-work'): Promise<RepoFixture> {
  const dir = await mkdtemp(join(tmpdir(), 'keel-sys-e2e-'))
  const realBase = await realpath(dir)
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

  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  process.exitCode = undefined
  try {
    await registerRepoMain([
      remoteUrl,
      '--local-path',
      root,
      '--default-branch',
      'main',
      '--issue-label',
      label,
      '--autonomy-preset',
      'high-autonomy',
      '--owner',
      'owner-alice',
      '--confirm',
    ])
  } finally {
    process.exitCode = undefined
    vi.restoreAllMocks()
  }

  const repoRow = (
    await asOwner((c) =>
      c.query<{ id: string }>('SELECT id FROM repo WHERE remote_url=$1', [remoteUrl]),
    )
  ).rows[0]
  if (repoRow === undefined) throw new Error('repo registration failed')

  const policies = await listDelegationPolicies(repoRow.id)
  const policy = policies.find((p) => p.revoked_at === undefined && p.superseded_by === undefined)
  if (policy === undefined) throw new Error('missing active policy')
  return {
    repoId: repoRow.id,
    root,
    remote,
    remoteUrl,
    worktreeRoot,
    policyId: policy.id,
    policyVersion: policy.version,
  }
}

class MultiRepoGitHubStub
  implements
    IssueGateway,
    PullRequestGateway,
    PullRequestStateGateway,
    PullRequestMergeGateway,
    RequiredCheckGateway
{
  readonly issuesByRepo = new Map<string, Map<number, IssueBodySnapshot>>()
  readonly createdByRepo = new Map<string, CreateIssueInput[]>()
  readonly linkedPrsByIssue = new Map<string, IssueLinkedPullRequestRef[]>()
  readonly prsByRepo = new Map<
    string,
    Map<number, PullRequestState & { readonly title?: string }>
  >()
  readonly checkPassByPr = new Map<string, boolean>()
  readonly filesByBranch = new Map<string, readonly PullRequestFile[]>()
  nextIssueNumber = 9001
  nextPrNumber = 500
  failCreateOnceWithLostResponse = false

  recordBranchFile(branch: string, filename: string): void {
    this.filesByBranch.set(branch, [{ filename, previousFilename: null }])
  }

  private repoKey(remoteUrl: string): string {
    return remoteUrl
      .trim()
      .replace(/\.git$/i, '')
      .replace(/\/+$/, '')
  }

  private prKey(remoteUrl: string, prNumber: number): string {
    return `${this.repoKey(remoteUrl)}#${prNumber}`
  }

  private issueKey(remoteUrl: string, issueNumber: number): string {
    return `${this.repoKey(remoteUrl)}#${issueNumber}`
  }

  seedOpenIssue(remoteUrl: string, issue: IssueBodySnapshot): void {
    const k = this.repoKey(remoteUrl)
    const map = this.issuesByRepo.get(k) ?? new Map<number, IssueBodySnapshot>()
    map.set(issue.number, issue)
    this.issuesByRepo.set(k, map)
  }

  createdFor(remoteUrl: string): readonly CreateIssueInput[] {
    return this.createdByRepo.get(this.repoKey(remoteUrl)) ?? []
  }

  totalCreatedCount(): number {
    return [...this.createdByRepo.values()].reduce((sum, list) => sum + list.length, 0)
  }

  seedMergedPrForIssue(
    remoteUrl: string,
    issueNumber: number,
    pr: PullRequestState,
    ciPassed: boolean,
  ): void {
    const rk = this.repoKey(remoteUrl)
    const prs = this.prsByRepo.get(rk) ?? new Map()
    prs.set(pr.number, pr)
    this.prsByRepo.set(rk, prs)
    this.linkedPrsByIssue.set(`${rk}#${issueNumber}`, [
      {
        number: pr.number,
        merged: pr.merged,
        mergeCommitSha: pr.mergeSha,
        headSha: pr.headSha,
        state: pr.state,
        ...(pr.baseBranch === undefined ? {} : { baseBranch: pr.baseBranch }),
      },
    ])
    this.checkPassByPr.set(this.prKey(remoteUrl, pr.number), ciPassed)
  }

  setCheckPass(remoteUrl: string, prNumber: number, passed: boolean): void {
    this.checkPassByPr.set(this.prKey(remoteUrl, prNumber), passed)
  }

  clearIssueLabels(remoteUrl: string, issueNumber: number, labels: readonly string[]): void {
    const map = this.issuesByRepo.get(this.repoKey(remoteUrl))
    const existing = map?.get(issueNumber)
    if (map !== undefined && existing !== undefined) {
      map.set(issueNumber, { ...existing, labels })
    }
  }

  listOpenIssuesSync(
    remoteUrl: string,
    label: string,
  ): readonly {
    readonly number: number
    readonly title: string
    readonly state: 'open' | 'closed'
    readonly isPullRequest: boolean
    readonly labels: readonly string[]
  }[] {
    const map = this.issuesByRepo.get(this.repoKey(remoteUrl))
    if (map === undefined) return []
    const out = [...map.values()]
      .filter((i) => i.state === 'open' && (i.labels ?? []).includes(label))
      .map((i) => ({
        number: i.number,
        title: i.title,
        state: i.state,
        isPullRequest: false,
        labels: i.labels ?? [],
      }))
    return out
  }

  async getIssue(remoteUrl: string, number: number): Promise<Result<IssueBodySnapshot>> {
    const map = this.issuesByRepo.get(this.repoKey(remoteUrl))
    const found = map?.get(number)
    if (found === undefined) return makeErrorResult('NOT_FOUND', `missing issue #${number}`)
    return ok({
      ...found,
      linkedPullRequests:
        this.linkedPrsByIssue.get(this.issueKey(remoteUrl, number)) ??
        found.linkedPullRequests ??
        [],
    })
  }

  async createIssue(
    remoteUrl: string,
    input: CreateIssueInput,
  ): Promise<Result<IssueBodySnapshot>> {
    const rk = this.repoKey(remoteUrl)
    const createdList = this.createdByRepo.get(rk) ?? []
    createdList.push(input)
    this.createdByRepo.set(rk, createdList)

    const map = this.issuesByRepo.get(rk) ?? new Map<number, IssueBodySnapshot>()
    const num = this.nextIssueNumber++
    const snapshot: IssueBodySnapshot = {
      number: num,
      title: input.title,
      body: input.body,
      state: 'open',
      ...(input.labels === undefined ? {} : { labels: input.labels }),
    }
    map.set(num, snapshot)
    this.issuesByRepo.set(rk, map)

    if (this.failCreateOnceWithLostResponse) {
      this.failCreateOnceWithLostResponse = false
      return {
        ok: false,
        error: makeError('HARNESS_UNAVAILABLE', 'simulated network timeout after remote create'),
      }
    }
    return ok(snapshot)
  }

  async findOpenIssueByMarker(
    remoteUrl: string,
    marker: string,
  ): Promise<Result<IssueBodySnapshot | null>> {
    const map = this.issuesByRepo.get(this.repoKey(remoteUrl))
    if (map === undefined) return ok(null)
    for (const issue of map.values()) {
      if (issue.state === 'open' && issue.body.includes(marker)) {
        return ok(issue)
      }
    }
    return ok(null)
  }

  async listLinkedPullRequests(
    remoteUrl: string,
    number: number,
  ): Promise<Result<readonly IssueLinkedPullRequestRef[]>> {
    return ok(this.linkedPrsByIssue.get(this.issueKey(remoteUrl, number)) ?? [])
  }

  async createIssueComment(
    _remoteUrl: string,
    _number: number,
    _body: string,
  ): Promise<Result<IssueComment>> {
    return ok({ id: 1, body: '', author: 'keel-bot', createdAt: currentIso() })
  }

  async closeIssue(
    remoteUrl: string,
    number: number,
    reason: 'completed' | 'not_planned' | 'duplicate' = 'completed',
    extraLabels?: readonly string[],
  ): Promise<Result<void>> {
    const map = this.issuesByRepo.get(this.repoKey(remoteUrl))
    const found = map?.get(number)
    if (found !== undefined && map !== undefined) {
      const stateReason: IssueStateReason = reason
      const labels = Array.from(new Set([...(found.labels ?? []), ...(extraLabels ?? [])]))
      map.set(number, {
        ...found,
        state: 'closed',
        stateReason,
        labels,
      })
    }
    return ok(undefined)
  }

  async listIssueComments(): Promise<Result<IssueCommentPage>> {
    return ok({ comments: [], truncated: false })
  }

  async issueActor(): Promise<Result<string>> {
    return ok('keel-bot')
  }

  async createPullRequest(input: PullRequestInput): Promise<Result<PullRequestInfo>> {
    const rk = this.repoKey(input.remoteUrl)
    const prs = this.prsByRepo.get(rk) ?? new Map()
    const num = this.nextPrNumber++
    const headSha = await git(
      input.remoteUrl.replace('file://', ''),
      'rev-parse',
      `refs/heads/${input.headBranch}`,
    ).catch(() => 'b'.repeat(40))
    const url = `https://github.com/stub/repo/pull/${num}`
    prs.set(num, {
      number: num,
      url,
      state: 'open',
      merged: false,
      mergedAt: null,
      mergeSha: null,
      closedAt: null,
      headSha,
      headBranch: input.headBranch,
      baseBranch: input.baseBranch,
      mergeableState: 'clean',
      title: input.title,
    })
    this.prsByRepo.set(rk, prs)
    this.checkPassByPr.set(this.prKey(input.remoteUrl, num), true)

    // 若 PR 标题/正文或外部关联包含 #<N>，自动建立 Issue <-> PR 关联（模拟 GitHub timeline）
    const issueMatches = `${input.title}\n${input.body}`.match(/#([1-9]\d*)/g) ?? []
    for (const tag of issueMatches) {
      const issueNum = Number(tag.slice(1))
      const ik = this.issueKey(input.remoteUrl, issueNum)
      const list = this.linkedPrsByIssue.get(ik) ?? []
      list.push({
        number: num,
        url,
        state: 'open',
        merged: false,
        headSha,
        baseBranch: input.baseBranch,
        headBranch: input.headBranch,
      })
      this.linkedPrsByIssue.set(ik, list)
    }

    return ok({ number: num, url, created: true })
  }

  async getPullRequest(input: PullRequestStateInput): Promise<Result<PullRequestState>> {
    const pr = this.prsByRepo.get(this.repoKey(input.remoteUrl))?.get(input.number)
    if (pr === undefined) return makeErrorResult('NOT_FOUND', `missing pr #${input.number}`)
    return ok(pr)
  }

  async listPullRequestFiles(
    input: PullRequestStateInput,
  ): Promise<Result<readonly PullRequestFile[]>> {
    const pr = this.prsByRepo.get(this.repoKey(input.remoteUrl))?.get(input.number)
    const files = pr?.headBranch === undefined ? undefined : this.filesByBranch.get(pr.headBranch)
    return ok(files ?? [{ filename: 'src/index.ts', previousFilename: null }])
  }

  async mergePullRequest(input: PullRequestMergeInput): Promise<Result<PullRequestMergeResult>> {
    const rk = this.repoKey(input.remoteUrl)
    const prs = this.prsByRepo.get(rk)
    const pr = prs?.get(input.prNumber)
    if (pr === undefined || prs === undefined) {
      return makeErrorResult('NOT_FOUND', `missing pr #${input.prNumber}`)
    }
    const sha = pr.headSha ?? 'f'.repeat(40)
    prs.set(input.prNumber, {
      ...pr,
      state: 'closed',
      merged: true,
      mergedAt: currentIso(),
      mergeSha: sha,
      closedAt: currentIso(),
    })

    // 同步更新所有 linkedPrsByIssue 引用为 merged + mergeCommitSha
    for (const [ik, list] of this.linkedPrsByIssue.entries()) {
      if (!ik.startsWith(`${rk}#`)) continue
      const updated = list.map((item) =>
        item.number === input.prNumber
          ? {
              ...item,
              state: 'closed' as const,
              merged: true,
              mergeCommitSha: sha,
              headSha: pr.headSha,
            }
          : item,
      )
      this.linkedPrsByIssue.set(ik, updated)
    }

    return ok({ merged: true, sha, state: 'merged', message: 'merged' })
  }

  async deleteBranch(_input: DeleteBranchInput): Promise<Result<boolean>> {
    return ok(true)
  }

  async observeRequiredChecks(
    input: RequiredCheckObservationInput,
  ): Promise<Result<RequiredCheckSnapshot>> {
    const pr = this.prsByRepo.get(this.repoKey(input.remoteUrl))?.get(input.prNumber)
    const pass = this.checkPassByPr.get(this.prKey(input.remoteUrl, input.prNumber)) ?? true
    return ok({
      repoId: input.repoId,
      repo: 'stub/repo',
      remoteUrl: input.remoteUrl,
      prNumber: input.prNumber,
      prUrl: pr?.url ?? `https://github.com/stub/repo/pull/${input.prNumber}`,
      prState: pr?.state ?? 'open',
      prMerged: pr?.merged ?? false,
      prMergeable: true,
      prMergeableState: 'clean',
      headBranch: pr?.headBranch ?? 'ai/fix',
      baseBranch: pr?.baseBranch ?? 'main',
      headSha: input.expectedHeadSha ?? pr?.headSha ?? 'e'.repeat(40),
      observedAt: input.observedAt,
      checks: [
        {
          name: 'ci/check',
          source: 'check_run',
          conclusion: pass ? 'success' : 'failure',
          externalId: '1',
          detailsUrl: null,
        },
      ],
    })
  }
}

function makeErrorResult(kind: 'NOT_FOUND', detail: string) {
  return { ok: false as const, error: makeError(kind, detail) }
}

function makeDecisionRunner(
  policyId: string,
  policyVersion: number,
  planInput: NonNullable<TianwenDecision['supervision_plan']>,
): ManagedTicketDecisionRunner {
  return async (input) => {
    const parsed = JSON.parse(
      input.context.sections.find((s) => s.id === 'facts')?.content ?? '{}',
    ) as {
      request: { options: readonly { readonly id: string; readonly text: string }[] }
    }
    const actionPrefix = `${planInput.recommended_action}:`
    const opt =
      parsed.request.options.find((o) => o.text.startsWith(actionPrefix)) ??
      parsed.request.options[0]
    if (opt === undefined) throw new Error('missing supervisor option')
    const output: TianwenDecision = {
      recommendation: 'answer',
      answer_option_id: opt.id,
      operator_summary: planInput.diagnosis,
      rationale: planInput.diagnosis,
      basis_refs: [{ kind: 'delegation_policy', id: policyId, version: policyVersion }],
      assumptions: [],
      alternatives: [],
      unresolved_conflicts: [],
      missing_authority: [],
      validation_plan: '验证恢复与门禁后交控制面核验',
      rollback_plan: planInput.rollback_method,
      supervision_plan: planInput,
    }
    return {
      ok: true,
      value: { usage: TEST_USAGE, output },
    }
  }
}

function createScriptedWorker(
  stub: MultiRepoGitHubStub,
  filePrefix = 'src/fix',
  multiNode = false,
  prIssueNumber?: number,
): ManagedWorkflowWorker {
  return {
    harness: 'claude-code',
    toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
    verifyTimeoutMs: 5_000,
    maxRunMs: 15_000,
    pullRequests: stub,
    plan: async () => {
      if (!multiNode) {
        const basePlan = fixtureRoutePlan('XS', 1)
        const t = basePlan.tickets[0]
        if (t === undefined) throw new Error('missing fixture ticket')
        return {
          ok: true,
          value: {
            usage: TEST_USAGE,
            output: {
              ...basePlan,
              tickets: [{ ...t, scope_paths: ['src'] }],
            },
          },
        }
      }
      const basePlan = fixtureRoutePlan('M', 2)
      const [t0, t1] = basePlan.tickets
      if (t0 === undefined || t1 === undefined) throw new Error('missing 2 fixture tickets')
      return {
        ok: true,
        value: {
          usage: TEST_USAGE,
          output: {
            ...basePlan,
            tickets: [
              { ...t0, key: 'broken', title: '受系统故障影响节点', scope_paths: ['src/broken'] },
              {
                ...t1,
                key: 'sibling',
                title: '独立可交付兄弟节点',
                depends_on: [],
                scope_paths: ['src/sibling'],
              },
            ],
          },
        },
      }
    },
    run: async (stageInput) => {
      if (stageInput.stage === 'execute') {
        const ctxText = stageInput.context.sections.map((s) => s.content).join('\n')
        const scopeDir = ctxText.includes('src/sibling')
          ? 'src/sibling'
          : ctxText.includes('src/broken')
            ? 'src/broken'
            : 'src'
        await mkdir(join(stageInput.workspace_path, scopeDir), { recursive: true })
        const relFile =
          scopeDir === 'src'
            ? `${filePrefix}-${stageInput.task_id.slice(0, 6)}.ts`
            : `${scopeDir}/index.ts`
        await writeFile(
          join(stageInput.workspace_path, relFile),
          `export const updated = '${Date.now()}'\n`,
        )
        const branch = await git(stageInput.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
        stub.recordBranchFile(branch, relFile)
        await git(stageInput.workspace_path, 'add', '-A')
        await git(
          stageInput.workspace_path,
          '-c',
          'user.name=Keel Test',
          '-c',
          'user.email=keel@example.test',
          'commit',
          '-m',
          'fix: automated change',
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
              summary: '已提交修改',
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
              summary: 'verify passed',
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
        const diff = await diffDigest(
          stageInput.workspace_path,
          stageInput.baseline_commit,
          stageInput.input_commit,
        )
        if (!diff.ok) throw new Error(diff.error.detail)
        return {
          ok: true,
          value: {
            usage: TEST_USAGE,
            output: {
              schema_version: '1.0',
              stage: 'review',
              status: 'completed',
              summary: 'review passed',
              review: {
                reviewed_commit: stageInput.input_commit,
                diff_digest: diff.value,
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
            summary: 'land ready',
            land: {
              branch,
              commit: stageInput.input_commit,
              action_intent: {
                kind: 'push_and_pr',
                remote: 'origin',
                pr_title: `fix: automated update (${stageInput.task_id.slice(0, 6)})`,
                pr_body: `Fixes #${prIssueNumber ?? 9001}`,
              },
            },
          },
        },
      }
    },
  }
}

async function createTaskInRepo(
  repo: RepoFixture,
  stub: MultiRepoGitHubStub,
  opts: {
    readonly title?: string
    readonly externalIssue?: string
    readonly completionTarget?: 'branch_ready' | 'pr_ready' | 'merged'
    readonly multiNode?: boolean
  } = {},
): Promise<{ readonly workflowId: string; readonly taskIds: readonly string[] }> {
  const pkgPath = join(repo.worktreeRoot, `pkg-${randomUUID()}.json`)
  const pkg = fixtureRoutePackage({
    completionTarget: opts.completionTarget ?? 'branch_ready',
  }) as unknown as JstackRoutePackage
  await writeFile(pkgPath, JSON.stringify(pkg))

  const created = await createManagedWorkflow(
    repo.repoId,
    pkgPath,
    `[Epic] ${opts.title ?? '任务'}`,
    {
      scopePaths: ['src'],
      worktreeRoot: repo.worktreeRoot,
      ...(opts.externalIssue === undefined ? {} : { externalIssue: opts.externalIssue }),
    },
  )
  if (!created.ok) throw new Error(created.error.detail)
  const worker = createScriptedWorker(stub, 'src/work', opts.multiNode === true)
  const ticks = opts.multiNode === true ? 3 : 2
  for (let i = 0; i < ticks; i += 1) {
    await tickManagedWorkflow(worker, created.value, { inlineTicket: false })
  }
  const nodes = (
    await asOwner((c) =>
      c.query<{ ticket_task_id: string }>(
        'SELECT ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1 ORDER BY node_key ASC',
        [created.value],
      ),
    )
  ).rows
  if (nodes.length !== (opts.multiNode === true ? 2 : 1)) {
    throw new Error(`unexpected node count for ${created.value}: ${nodes.length}`)
  }
  return {
    workflowId: created.value,
    taskIds: nodes.map((r) => r.ticket_task_id),
  }
}

describe('跨项目系统级自愈闭环 E2E（#376）', () => {
  beforeEach(async () => {
    resetSupervisorScanCursor()
    await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
  })

  afterAll(async () => {
    resetSupervisorScanCursor()
    await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
    await closePool()
  })

  it('1. 跨仓可信归属路由至唯一授权目标仓、同仓业务故障自路由、未知归属仅调查不写任意仓库、未授权路由拒绝', async () => {
    const bizA = await initRepoFixture()
    const bizB = await initRepoFixture()
    const keelRepo = await initRepoFixture('keel-fix')
    const jstackRepo = await initRepoFixture('jstack-fix')
    const stub = new MultiRepoGitHubStub()

    const healingConfig: SystemicHealingConfig = {
      targetRepos: {
        keel: { repoId: keelRepo.repoId, remoteUrl: keelRepo.remoteUrl, enabled: true },
        jstack: { repoId: jstackRepo.repoId, remoteUrl: jstackRepo.remoteUrl, enabled: true },
        jspace: { repoId: '99999999-9999-4999-8999-999999999999', enabled: true }, // 未注册伪目标
      },
    }

    const tA = await createTaskInRepo(bizA, stub, { title: 'bizA-keel-fault' })
    const tB = await createTaskInRepo(bizB, stub, { title: 'bizB-keel-fault' })
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='VERIFY_CRASH: runner bug' WHERE id=ANY($1::uuid[])`,
        [[tA.taskIds[0]!, tB.taskIds[0]!]],
      ),
    )

    const decideKeel = (policyId: string, policyVersion: number) =>
      makeDecisionRunner(policyId, policyVersion, {
        fault_class: 'systemic_keel_defect',
        root_cause_code: 'keel.verify.runner_defect',
        fault_attribution: 'keel',
        diagnosis: 'Keel verify 运行器系统回归，影响多个业务仓',
        recommended_action: 'rework',
        guidance: '等待 Keel 修复合入与生效',
        expected_effect: '仅向授权 keelRepo 建一张系统修复单并挂起关联任务',
        rescue_budget: { max_rescue_attempts: 1 },
        rollback_method: '保留现状',
        systemic: true,
        compatible_fix_hint: 'runtime:0.8.0',
      })

    const resA = await tickTianwenSupervisor(
      {
        decide: decideKeel(bizA.policyId, bizA.policyVersion),
        issueGateway: stub,
        runtimeVersion: '0.7.4',
        systemicHealing: healingConfig,
      },
      { taskId: tA.taskIds[0]! },
    )
    expect(resA.ok).toBe(true)
    expect(stub.createdByRepo.size).toBe(0)

    const resB = await tickTianwenSupervisor(
      {
        decide: decideKeel(bizB.policyId, bizB.policyVersion),
        issueGateway: stub,
        runtimeVersion: '0.7.4',
        systemicHealing: healingConfig,
      },
      { taskId: tB.taskIds[0]! },
    )
    expect(resB.ok).toBe(true)
    expect(resB.ok && resB.value?.kind).toBe('systemic_issue_linked')

    // 仅 keelRepo 创建 1 张 Issue，bizA 与 bizB 均未建单
    expect(stub.createdFor(keelRepo.remoteUrl).length).toBe(1)
    expect(stub.createdFor(bizA.remoteUrl).length).toBe(0)
    expect(stub.createdFor(bizB.remoteUrl).length).toBe(0)

    const incidents = (await asOwner((c) => c.query('SELECT * FROM managed_systemic_incident')))
      .rows
    expect(incidents.length).toBe(1)
    expect(incidents[0]?.attribution).toBe('keel')
    expect(incidents[0]?.target_repo_id).toBe(keelRepo.repoId)

    // 2. jstack 跨仓归属路由到 jstackRepo
    const tj1 = await createTaskInRepo(bizA, stub, { title: 'bizA-jstack' })
    const tj2 = await createTaskInRepo(bizB, stub, { title: 'bizB-jstack' })
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='JSTACK_PROTOCOL_MISMATCH' WHERE id=ANY($1::uuid[])`,
        [[tj1.taskIds[0]!, tj2.taskIds[0]!]],
      ),
    )
    const decideJstack = (pid: string, pv: number) =>
      makeDecisionRunner(pid, pv, {
        fault_class: 'systemic_keel_defect',
        root_cause_code: 'jstack.review.prompt_schema',
        fault_attribution: 'jstack',
        diagnosis: 'jstack review 契约字段回归',
        recommended_action: 'rework',
        guidance: '等待 jstack 升级',
        expected_effect: '路由至 jstackRepo',
        rescue_budget: { max_rescue_attempts: 1 },
        rollback_method: '保留现状',
        systemic: true,
        compatible_fix_hint: 'jstack:0.2.0',
      })
    await tickTianwenSupervisor(
      {
        decide: decideJstack(bizA.policyId, bizA.policyVersion),
        issueGateway: stub,
        componentVersions: { keel: '0.7.4', jstack: '0.1.0' },
        systemicHealing: healingConfig,
      },
      { taskId: tj1.taskIds[0]! },
    )
    const rj2 = await tickTianwenSupervisor(
      {
        decide: decideJstack(bizB.policyId, bizB.policyVersion),
        issueGateway: stub,
        componentVersions: { keel: '0.7.4', jstack: '0.1.0' },
        systemicHealing: healingConfig,
      },
      { taskId: tj2.taskIds[0]! },
    )
    expect(rj2.ok && rj2.value?.kind).toBe('systemic_issue_linked')
    expect(stub.createdFor(jstackRepo.remoteUrl).length).toBe(1)

    // 3. 同仓 business_project 缺陷仍安全路由到 bizA 自身
    const tb1 = await createTaskInRepo(bizA, stub, { title: 'bizA-local-1' })
    const tb2 = await createTaskInRepo(bizA, stub, { title: 'bizA-local-2' })
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='BUSINESS_SHARED_FIXTURE_BROKEN' WHERE id=ANY($1::uuid[])`,
        [[tb1.taskIds[0]!, tb2.taskIds[0]!]],
      ),
    )
    const decideBiz = makeDecisionRunner(bizA.policyId, bizA.policyVersion, {
      fault_class: 'repeated_ci_failure',
      root_cause_code: 'business.fixture.shared_db_port',
      fault_attribution: 'business_project',
      diagnosis: 'bizA 仓内测试基线端口冲突',
      recommended_action: 'rework',
      guidance: '修复 bizA 测试配置',
      expected_effect: '仅在 bizA 创建修复单',
      rescue_budget: { max_rescue_attempts: 1 },
      rollback_method: '保留现状',
      systemic: true,
    })
    await tickTianwenSupervisor(
      {
        decide: decideBiz,
        issueGateway: stub,
        runtimeVersion: '0.8.0',
        systemicHealing: healingConfig,
      },
      { taskId: tb1.taskIds[0]! },
    )
    const rb2 = await tickTianwenSupervisor(
      {
        decide: decideBiz,
        issueGateway: stub,
        runtimeVersion: '0.8.0',
        systemicHealing: healingConfig,
      },
      { taskId: tb2.taskIds[0]! },
    )
    expect(rb2.ok && rb2.value?.kind).toBe('systemic_issue_linked')
    expect(stub.createdFor(bizA.remoteUrl).length).toBe(1)

    // 4. 未注册的 jspace 目标路由 -> 拒绝建单并记录事件
    const ts1 = await createTaskInRepo(bizA, stub, { title: 'jspace-unauth-1' })
    const ts2 = await createTaskInRepo(bizB, stub, { title: 'jspace-unauth-2' })
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='JSPACE_UNAUTH' WHERE id=ANY($1::uuid[])`,
        [[ts1.taskIds[0]!, ts2.taskIds[0]!]],
      ),
    )
    const decideJspace = (pid: string, pv: number) =>
      makeDecisionRunner(pid, pv, {
        fault_class: 'systemic_keel_defect',
        root_cause_code: 'jspace.projection.unregistered',
        fault_attribution: 'jspace',
        diagnosis: 'jspace 未授权目标测试',
        recommended_action: 'rework',
        guidance: '拒绝未授权写入',
        expected_effect: '拒绝写入伪目标仓',
        rescue_budget: { max_rescue_attempts: 1 },
        rollback_method: '保留现状',
        systemic: true,
      })
    await tickTianwenSupervisor(
      {
        decide: decideJspace(bizA.policyId, bizA.policyVersion),
        issueGateway: stub,
        componentVersions: { keel: '0.8.0', jspace: '0.1.0' },
        systemicHealing: healingConfig,
      },
      { taskId: ts1.taskIds[0]! },
    )
    const rs2 = await tickTianwenSupervisor(
      {
        decide: decideJspace(bizB.policyId, bizB.policyVersion),
        issueGateway: stub,
        componentVersions: { keel: '0.8.0', jspace: '0.1.0' },
        systemicHealing: healingConfig,
      },
      { taskId: ts2.taskIds[0]! },
    )
    expect(rs2.ok && rs2.value?.kind).toBe('rescued')
    const rejectedEvents = (
      await asOwner((c) =>
        c.query(
          `SELECT * FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedSupervisorSystemicRouteRejected'`,
          [ts2.taskIds[0]!],
        ),
      )
    ).rows
    expect(rejectedEvents.length).toBe(1)

    // 5. unknown 归属 -> 仅落 INVESTIGATING 台账，不向任何仓库创建 Issue
    const tu1 = await createTaskInRepo(bizA, stub, { title: 'unknown-1' })
    const tu2 = await createTaskInRepo(bizA, stub, { title: 'unknown-2' })
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='MYSTERY_PANIC' WHERE id=ANY($1::uuid[])`,
        [[tu1.taskIds[0]!, tu2.taskIds[0]!]],
      ),
    )
    const decideUnknown = makeDecisionRunner(bizA.policyId, bizA.policyVersion, {
      fault_class: 'stalled_execution',
      root_cause_code: 'unclassified.mystery_hang',
      fault_attribution: 'unknown',
      diagnosis: '根因不明，需调查归属',
      recommended_action: 'rework',
      guidance: '等待调查',
      expected_effect: '仅登记 INVESTIGATING 不乱建单',
      rescue_budget: { max_rescue_attempts: 1 },
      rollback_method: '保留现状',
      systemic: true,
    })
    const createdTotalBefore = [...stub.createdByRepo.values()].reduce((s, a) => s + a.length, 0)
    await tickTianwenSupervisor(
      {
        decide: decideUnknown,
        issueGateway: stub,
        runtimeVersion: '0.8.0',
        systemicHealing: healingConfig,
      },
      { taskId: tu1.taskIds[0]! },
    )
    const ru2 = await tickTianwenSupervisor(
      {
        decide: decideUnknown,
        issueGateway: stub,
        runtimeVersion: '0.8.0',
        systemicHealing: healingConfig,
      },
      { taskId: tu2.taskIds[0]! },
    )
    expect(ru2.ok && ru2.value?.kind).toBe('systemic_investigating')
    const createdTotalAfter = [...stub.createdByRepo.values()].reduce((s, a) => s + a.length, 0)
    expect(createdTotalAfter).toBe(createdTotalBefore)
  })

  it('2. 并发监督去重、创建响应丢失与重启对账、开放单并发预算与秘密路径脱敏', async () => {
    const bizA = await initRepoFixture()
    const keelRepo = await initRepoFixture('keel-fix')
    const stub = new MultiRepoGitHubStub()
    const healingConfig: SystemicHealingConfig = {
      targetRepos: {
        keel: { repoId: keelRepo.repoId, remoteUrl: keelRepo.remoteUrl, enabled: true },
      },
      maxOpenIssuesPerTargetRepo: 2,
    }

    // 场景 A：createIssue 远端已成功但响应丢失 + 重启恢复不重复建单
    const t1 = await createTaskInRepo(bizA, stub, { title: 'lost-resp-1' })
    const t2 = await createTaskInRepo(bizA, stub, { title: 'lost-resp-2' })
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET status='PAUSED',
             last_error='VERIFY_ERR: ghp_SecretToken987654321 Bearer abcdefghij9999 /Users/alice/keel/src/a.ts /tmp/wt-1'
         WHERE id=ANY($1::uuid[])`,
        [[t1.taskIds[0]!, t2.taskIds[0]!]],
      ),
    )

    const decide = makeDecisionRunner(bizA.policyId, bizA.policyVersion, {
      fault_class: 'systemic_keel_defect',
      root_cause_code: 'keel.verify.lost_response',
      fault_attribution: 'keel',
      diagnosis: '触发错误包含 /Users/alice/secret 与 ghp_SuperSecretToken999',
      recommended_action: 'rework',
      guidance: '等待修复',
      expected_effect: '仅创 1 单并脱敏',
      rescue_budget: { max_rescue_attempts: 1 },
      rollback_method: '保留',
      systemic: true,
      compatible_fix_hint: 'runtime:0.8.0',
    })

    await tickTianwenSupervisor(
      { decide, issueGateway: stub, runtimeVersion: '0.7.4', systemicHealing: healingConfig },
      { taskId: t1.taskIds[0]! },
    )
    stub.failCreateOnceWithLostResponse = true
    const r2 = await tickTianwenSupervisor(
      { decide, issueGateway: stub, runtimeVersion: '0.7.4', systemicHealing: healingConfig },
      { taskId: t2.taskIds[0]! },
    )
    expect(r2.ok).toBe(true)
    // 创建响应丢失时台账应保留为 UNCERTAIN_ISSUE，等待对账且不重复建第二张
    const uncertainRow = (
      await asOwner((c) =>
        c.query(
          `SELECT status, issue_number FROM managed_systemic_incident WHERE root_cause_code='keel.verify.lost_response'`,
        ),
      )
    ).rows[0]
    expect(uncertainRow?.status).toBe('UNCERTAIN_ISSUE')
    expect(stub.createdFor(keelRepo.remoteUrl).length).toBe(1)

    // 脱敏校验
    const createdBody = stub.createdFor(keelRepo.remoteUrl)[0]?.body ?? ''
    expect(createdBody).not.toContain('ghp_')
    expect(createdBody).not.toContain('SecretToken')
    expect(createdBody).not.toContain('abcdefghij9999')
    expect(createdBody).not.toContain('/Users/')
    expect(createdBody).not.toContain('/tmp/')

    // 模拟进程重启：清空内存游标后运行监督器对账，通过 marker 认领已创建的 #9001 并挂起 t1/t2
    resetSupervisorScanCursor()
    await tickTianwenSupervisor(
      { decide, issueGateway: stub, runtimeVersion: '0.7.4', systemicHealing: healingConfig },
      { repoId: bizA.repoId },
    )
    const afterRestart = (
      await asOwner((c) =>
        c.query(
          `SELECT status, issue_number FROM managed_systemic_incident WHERE root_cause_code='keel.verify.lost_response'`,
        ),
      )
    ).rows[0]
    expect(afterRestart?.status).toBe('OPEN')
    expect(afterRestart?.issue_number).toBe(9001)
    expect(stub.createdFor(keelRepo.remoteUrl).length).toBe(1)

    // 场景 B：并发执行同一根因 & 目标仓库开放上限（maxOpenIssuesPerTargetRepo=2）
    const c1 = await createTaskInRepo(bizA, stub, { title: 'concurrent-1' })
    const c2 = await createTaskInRepo(bizA, stub, { title: 'concurrent-2' })
    const c3 = await createTaskInRepo(bizA, stub, { title: 'concurrent-3' })
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='CONCURRENT_BUG' WHERE id=ANY($1::uuid[])`,
        [[c1.taskIds[0]!, c2.taskIds[0]!, c3.taskIds[0]!]],
      ),
    )
    const decideConcurrent = makeDecisionRunner(bizA.policyId, bizA.policyVersion, {
      fault_class: 'systemic_keel_defect',
      root_cause_code: 'keel.verify.concurrent_bug',
      fault_attribution: 'keel',
      diagnosis: '并发测试根因',
      recommended_action: 'rework',
      guidance: '等待修复',
      expected_effect: '仅 1 张修复单',
      rescue_budget: { max_rescue_attempts: 1 },
      rollback_method: '保留',
      systemic: true,
    })
    await Promise.all([
      tickTianwenSupervisor(
        {
          decide: decideConcurrent,
          issueGateway: stub,
          runtimeVersion: '0.7.4',
          systemicHealing: healingConfig,
        },
        { taskId: c1.taskIds[0]! },
      ),
      tickTianwenSupervisor(
        {
          decide: decideConcurrent,
          issueGateway: stub,
          runtimeVersion: '0.7.4',
          systemicHealing: healingConfig,
        },
        { taskId: c2.taskIds[0]! },
      ),
      tickTianwenSupervisor(
        {
          decide: decideConcurrent,
          issueGateway: stub,
          runtimeVersion: '0.7.4',
          systemicHealing: healingConfig,
        },
        { taskId: c3.taskIds[0]! },
      ),
    ])
    // 第二类系统单最多再建 1 张 -> 共 2 张，命中 maxOpenIssuesPerTargetRepo=2 上限
    expect(stub.createdFor(keelRepo.remoteUrl).length).toBe(2)

    // 第 3 类根因被目标仓并发上限拦住，不再继续外发 Issue
    const b1 = await createTaskInRepo(bizA, stub, { title: 'budget-cap-1' })
    const b2 = await createTaskInRepo(bizA, stub, { title: 'budget-cap-2' })
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='BUDGET_CAP_BUG' WHERE id=ANY($1::uuid[])`,
        [[b1.taskIds[0]!, b2.taskIds[0]!]],
      ),
    )
    const decideThird = makeDecisionRunner(bizA.policyId, bizA.policyVersion, {
      fault_class: 'systemic_keel_defect',
      root_cause_code: 'keel.verify.third_bug',
      fault_attribution: 'keel',
      diagnosis: '第3类系统故障',
      recommended_action: 'rework',
      guidance: '等待',
      expected_effect: '受预算限制',
      rescue_budget: { max_rescue_attempts: 1 },
      rollback_method: '保留',
      systemic: true,
    })
    await tickTianwenSupervisor(
      {
        decide: decideThird,
        issueGateway: stub,
        runtimeVersion: '0.7.4',
        systemicHealing: healingConfig,
      },
      { taskId: b1.taskIds[0]! },
    )
    await tickTianwenSupervisor(
      {
        decide: decideThird,
        issueGateway: stub,
        runtimeVersion: '0.7.4',
        systemicHealing: healingConfig,
      },
      { taskId: b2.taskIds[0]! },
    )
    expect(stub.createdFor(keelRepo.remoteUrl).length).toBe(2)
  })

  it('3. 负例防护：健康 RUNNING 租约任务、显式人工暂停与诊断后已推进/代次变化旧诊断不被误挂起', async () => {
    const bizA = await initRepoFixture()
    const keelRepo = await initRepoFixture('keel-fix')
    const stub = new MultiRepoGitHubStub()
    const healingConfig: SystemicHealingConfig = {
      targetRepos: {
        keel: { repoId: keelRepo.repoId, remoteUrl: keelRepo.remoteUrl, enabled: true },
      },
    }

    // 1) 健康 RUNNING + 有效租约；2) 显式人工暂停；3) 旧诊断 seq 之后已有新进展事件
    const healthy = await createTaskInRepo(bizA, stub, { title: 'healthy-running' })
    const manual = await createTaskInRepo(bizA, stub, { title: 'manual-paused' })
    const stale = await createTaskInRepo(bizA, stub, { title: 'stale-diagnosis' })
    const trigger = await createTaskInRepo(bizA, stub, { title: 'trigger-task' })

    await pauseManagedTicket(manual.taskIds[0]!, '人工接管现场排查', currentIso())
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET status='RUNNING', lease_token=$2,
             lease_until=now() + interval '1 hour'
         WHERE id=$1`,
        [healthy.taskIds[0]!, randomUUID()],
      ),
    )

    // 注入与 trigger 同指纹的历史快照到 healthy、manual 和 stale，再向 stale 写入新进度事件
    const { sha256CanonicalJson } = await import('../../shared/canonical-json.js')
    const fp = sha256CanonicalJson({
      attribution: 'keel',
      root_cause_code: 'keel.verify.guard_test',
    })
    const staleSnapshot = {
      attribution: 'keel',
      root_cause_code: 'keel.verify.guard_test',
      fingerprint: fp,
      control_generation: 0,
      diagnosed_event_seq: 1,
      stage: 'verify',
      fault_error_digest: 'x',
      component_fingerprint: { keel: '0.7.4' },
      diagnosed_at: currentIso(),
    }
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET handoff = jsonb_set(COALESCE(handoff, '{}'::jsonb), '{supervision,active_systemic_fault}', $2::jsonb, true)
         WHERE id = ANY($1::uuid[])`,
        [
          [healthy.taskIds[0]!, manual.taskIds[0]!, stale.taskIds[0]!],
          JSON.stringify(staleSnapshot),
        ],
      ),
    )
    // 让 stale 在诊断之后发生有效进展（ManagedTicketStageCompleted），使 seq > 1
    await asOwner((c) =>
      ticketEvent(c, stale.taskIds[0]!, 'ManagedTicketStageCompleted', { stage: 'verify' }),
    )

    // 再触发一个真正故障的 trigger 任务；由于前面 3 个负例均不合格（有效数=1 < 2），绝不能建单或误挂起前 3 者！
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='GUARD_TRIGGER' WHERE id=$1`,
        [trigger.taskIds[0]!],
      ),
    )
    const decideGuard = makeDecisionRunner(bizA.policyId, bizA.policyVersion, {
      fault_class: 'systemic_keel_defect',
      root_cause_code: 'keel.verify.guard_test',
      fault_attribution: 'keel',
      diagnosis: '负例保护验证',
      recommended_action: 'rework',
      guidance: '等待',
      expected_effect: '不误挂起健康、人工暂停与过期诊断任务',
      rescue_budget: { max_rescue_attempts: 1 },
      rollback_method: '保留',
      systemic: true,
    })
    const r = await tickTianwenSupervisor(
      {
        decide: decideGuard,
        issueGateway: stub,
        runtimeVersion: '0.7.4',
        systemicHealing: healingConfig,
      },
      { taskId: trigger.taskIds[0]! },
    )
    expect(r.ok && r.value?.kind).toBe('rescued')
    expect(stub.createdFor(keelRepo.remoteUrl).length).toBe(0)

    const healthyAfter = await getManagedTicket(healthy.taskIds[0]!)
    const manualAfter = await getManagedTicket(manual.taskIds[0]!)
    const staleAfter = await getManagedTicket(stale.taskIds[0]!)
    expect(healthyAfter.ok && healthyAfter.value.status).toBe('RUNNING')
    expect(manualAfter.ok && manualAfter.value.status).toBe('PAUSED')
    expect(manualAfter.ok && manualAfter.value.last_error).toContain('PAUSED:')
    expect(staleAfter.ok && staleAfter.value.status).toBe('READY')
  })

  it('4. 证据门禁负例全覆盖与预授权升级通道（回滚审计 vs 生效后通过探针恢复）', async () => {
    const bizA = await initRepoFixture()
    const keelRepo = await initRepoFixture('keel-fix')
    const stub = new MultiRepoGitHubStub()
    const healingConfig: SystemicHealingConfig = {
      targetRepos: {
        keel: { repoId: keelRepo.repoId, remoteUrl: keelRepo.remoteUrl, enabled: true },
      },
      probeBackoffBaseMs: 0,
      maxRecoveryFailures: 10,
    }

    const t1 = await createTaskInRepo(bizA, stub, { title: 'gate-neg-1' })
    const t2 = await createTaskInRepo(bizA, stub, { title: 'gate-neg-2' })
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='GATE_NEG_ERR' WHERE id=ANY($1::uuid[])`,
        [[t1.taskIds[0]!, t2.taskIds[0]!]],
      ),
    )

    const decide = makeDecisionRunner(bizA.policyId, bizA.policyVersion, {
      fault_class: 'systemic_keel_defect',
      root_cause_code: 'keel.verify.evidence_gate',
      fault_attribution: 'keel',
      diagnosis: '验证证据驱动恢复门禁',
      recommended_action: 'rework',
      guidance: '等待修复',
      expected_effect: '仅在修复证据齐备时恢复',
      rescue_budget: { max_rescue_attempts: 1 },
      rollback_method: '保留',
      systemic: true,
      compatible_fix_hint: 'runtime:0.8.0',
    })

    await tickTianwenSupervisor(
      { decide, issueGateway: stub, runtimeVersion: '0.7.4', systemicHealing: healingConfig },
      { taskId: t1.taskIds[0]! },
    )
    const linked = await tickTianwenSupervisor(
      { decide, issueGateway: stub, runtimeVersion: '0.7.4', systemicHealing: healingConfig },
      { taskId: t2.taskIds[0]! },
    )
    expect(linked.ok && linked.value?.issueNumber).toBe(9001)

    // 负例 4a：not_planned 关闭 -> 拒绝恢复
    await stub.closeIssue(keelRepo.remoteUrl, 9001, 'not_planned')
    const rNotPlanned = await tickTianwenSupervisor(
      {
        issueGateway: stub,
        pullRequestStates: stub,
        requiredChecks: stub,
        runtimeVersion: '0.8.0',
        systemicHealing: healingConfig,
      },
      { repoId: bizA.repoId },
    )
    expect(rNotPlanned.ok && rNotPlanned.value?.kind).toBe('systemic_recovery_blocked')

    // 负例 4b：duplicate 关闭 -> 拒绝恢复
    await stub.closeIssue(keelRepo.remoteUrl, 9001, 'duplicate', ['duplicate'])
    const rDup = await tickTianwenSupervisor(
      {
        issueGateway: stub,
        pullRequestStates: stub,
        requiredChecks: stub,
        runtimeVersion: '0.8.0',
        systemicHealing: healingConfig,
      },
      { repoId: bizA.repoId },
    )
    expect(rDup.ok && rDup.value?.kind).toBe('systemic_recovery_blocked')

    // 负例 4c：completed 关闭但无已合并修复 PR -> 拒绝恢复
    await stub.closeIssue(keelRepo.remoteUrl, 9001, 'completed')
    stub.clearIssueLabels(keelRepo.remoteUrl, 9001, ['keel-systemic-fix'])
    const rNoPr = await tickTianwenSupervisor(
      {
        issueGateway: stub,
        pullRequestStates: stub,
        requiredChecks: stub,
        runtimeVersion: '0.8.0',
        systemicHealing: healingConfig,
      },
      { repoId: bizA.repoId },
    )
    expect(rNoPr.ok && rNoPr.value?.kind).toBe('systemic_recovery_blocked')

    // 负例 4d：已合并 PR 但 CI 失败 -> 拒绝恢复
    const mergeSha = 'a'.repeat(40)
    const headSha = 'b'.repeat(40)
    const prNum = 777
    stub.seedMergedPrForIssue(
      keelRepo.remoteUrl,
      9001,
      {
        number: prNum,
        url: 'https://github.com/stub/keel/pull/777',
        state: 'closed',
        merged: true,
        mergedAt: NOW,
        mergeSha,
        closedAt: NOW,
        headSha,
        baseBranch: 'main',
        headBranch: 'ai/fix-9001',
      },
      false,
    )
    const rBadCi = await tickTianwenSupervisor(
      {
        issueGateway: stub,
        pullRequestStates: stub,
        requiredChecks: stub,
        runtimeVersion: '0.8.0',
        systemicHealing: healingConfig,
      },
      { repoId: bizA.repoId },
    )
    expect(rBadCi.ok && rBadCi.value?.kind).toBe('systemic_recovery_blocked')

    // 负例 4e：CI 全绿但 runtimeVersion 缺失/未知（undefined） -> 拒绝跳过，返回 blocked
    stub.setCheckPass(keelRepo.remoteUrl, prNum, true)
    const rUnknownVer = await tickTianwenSupervisor(
      {
        issueGateway: stub,
        pullRequestStates: stub,
        requiredChecks: stub,
        componentVersions: { keel: null },
        systemicHealing: healingConfig,
      },
      { repoId: bizA.repoId },
    )
    expect(rUnknownVer.ok && rUnknownVer.value?.kind).toBe('systemic_recovery_blocked')

    // 负例 4f：CI 全绿 + 合并 PR + 旧版本 0.7.4，且预授权升级通道先失败回滚 -> 保持 FIX_MERGED_PENDING_DEPLOY 并留存回滚审计
    let liveKeelVersion = '0.7.4'
    let liveVerified = false
    const verifiedDigest = `sha256:${'e'.repeat(64)}`
    let upgradeAttempt = 0
    const upgradeChannel: SystemicUpgradeChannel = {
      channelId: 'managed-rolling-channel',
      async requestUpgrade(req) {
        upgradeAttempt++
        if (upgradeAttempt === 1) {
          return {
            status: 'rolled_back',
            channelId: 'managed-rolling-channel',
            rollbackRef: 'rb-sha-074',
            rollbackVerified: true,
            auditRef: `aud-${req.incidentId}-1`,
            detail: 'canary health check failed, rolled back safely',
          }
        }
        liveKeelVersion = '0.8.0'
        liveVerified = true
        return {
          status: 'applied',
          channelId: 'managed-rolling-channel',
          newVersion: '0.8.0',
          appliedCommit: mergeSha,
          appliedDigest: verifiedDigest,
          auditRef: `aud-${req.incidentId}-2`,
          detail: 'upgraded keel runtime to 0.8.0 cleanly',
        }
      },
    }
    const readComponents = () =>
      liveVerified
        ? {
            keel: liveKeelVersion,
            keelCommit: mergeSha,
            keelDigest: verifiedDigest,
            keelSourceRepo: keelRepo.remoteUrl,
            keelIncludedMergeShas: [mergeSha],
            keelManifestStatus: 'verified' as const,
          }
        : { keel: liveKeelVersion }
    const rDeployPend = await tickTianwenSupervisor(
      {
        issueGateway: stub,
        pullRequestStates: stub,
        requiredChecks: stub,
        componentVersions: readComponents,
        upgradeChannel,
        systemicHealing: healingConfig,
      },
      { repoId: bizA.repoId },
    )
    expect(rDeployPend.ok && rDeployPend.value?.kind).toBe('systemic_deployment_pending')
    const upgradeAuditEvents = (
      await asOwner((c) =>
        c.query(
          `SELECT payload FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedSupervisorSystemicUpgradeAttempted'`,
          [t1.taskIds[0]!],
        ),
      )
    ).rows
    expect(upgradeAuditEvents.length).toBe(1)
    expect(upgradeAuditEvents[0]?.payload?.rollbackRef).toBe('rb-sha-074')

    // 负例 4f-b：无 verified 清单与 digest 时，即使版本号变为 0.8.0 也绝不解锁
    const rUnverifiedVer = await tickTianwenSupervisor(
      {
        issueGateway: stub,
        pullRequestStates: stub,
        requiredChecks: stub,
        componentVersions: { keel: '0.8.0' },
        systemicFaultProbe: async (p) => ({
          passed: true,
          summary: 'untrusted version bump probe',
          checkedAt: p.now,
        }),
        systemicHealing: healingConfig,
      },
      { repoId: bizA.repoId },
    )
    expect(rUnverifiedVer.ok && rUnverifiedVer.value?.kind).toBe('systemic_deployment_pending')

    // 负例 4g：升级通道第二次应用 0.8.0（含 verified provenance）成功，但原故障定向探针返回 false -> 拒绝恢复
    const rBadProbe = await tickTianwenSupervisor(
      {
        issueGateway: stub,
        pullRequestStates: stub,
        requiredChecks: stub,
        componentVersions: readComponents,
        upgradeChannel,
        systemicFaultProbe: async (p) => ({
          passed: false,
          summary: 'repro still triggers panic',
          checkedAt: p.now,
        }),
        systemicHealing: healingConfig,
      },
      { repoId: bizA.repoId },
    )
    expect(rBadProbe.ok && rBadProbe.value?.kind).toBe('systemic_recovery_blocked')
    expect(liveKeelVersion).toBe('0.8.0')

    // 4h：定向探针实测通过 -> 全部门禁通过，原任务自动恢复为 READY！
    const rPass = await tickTianwenSupervisor(
      {
        issueGateway: stub,
        pullRequestStates: stub,
        requiredChecks: stub,
        componentVersions: readComponents,
        systemicFaultProbe: async (p) => ({
          passed: true,
          summary: 'repro passed on 0.8.0',
          checkedAt: p.now,
        }),
        systemicHealing: healingConfig,
      },
      { repoId: bizA.repoId },
    )
    expect(rPass.ok && rPass.value?.kind).toBe('systemic_reconciled')
    const t1After = await getManagedTicket(t1.taskIds[0]!)
    const t2After = await getManagedTicket(t2.taskIds[0]!)
    expect(t1After.ok && t1After.value.status).toBe('READY')
    expect(t2After.ok && t2After.value.status).toBe('READY')
  })

  it('5. 多仓全链路 E2E：防饥饿调度 + 同图/跨工作流独立兄弟持续交付 DONE + 修复 PR 合入部署验证后原任务恢复交付 DONE', async () => {
    const bizA = await initRepoFixture()
    const bizB = await initRepoFixture()
    const keelRepo = await initRepoFixture('keel-fix')
    const stub = new MultiRepoGitHubStub()
    const pushGw = new GitCliPushGateway()
    const healingConfig: SystemicHealingConfig = {
      targetRepos: {
        keel: { repoId: keelRepo.repoId, remoteUrl: keelRepo.remoteUrl, enabled: true },
      },
      probeBackoffBaseMs: 0,
    }

    // 在 bizA 创建一个双节点工作流（broken 节点受系统故障影响，sibling 节点完全独立），并在 bizB 创建另一个受影响单
    const bizAWf = await createTaskInRepo(bizA, stub, {
      title: 'bizA-multi-node',
      completionTarget: 'merged',
      multiNode: true,
    })
    const bizBrokenId = bizAWf.taskIds[0]!
    const bizSiblingId = bizAWf.taskIds[1]!
    const bizBWf = await createTaskInRepo(bizB, stub, {
      title: 'bizB-affected',
      completionTarget: 'merged',
    })
    const bizBTaskId = bizBWf.taskIds[0]!

    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='VERIFY_BUG: systemic runner defect' WHERE id=ANY($1::uuid[])`,
        [[bizBrokenId, bizBTaskId]],
      ),
    )

    const decide = (pid: string, pv: number) =>
      makeDecisionRunner(pid, pv, {
        fault_class: 'systemic_keel_defect',
        root_cause_code: 'keel.verify.runner_e2e',
        fault_attribution: 'keel',
        diagnosis: 'verify 运行器空指针导致异常退出',
        recommended_action: 'rework',
        guidance: '修复空指针并在探针确认后恢复',
        expected_effect: '仅向 keelRepo 创建修复单并放行独立兄弟',
        rescue_budget: { max_rescue_attempts: 1 },
        rollback_method: '保留',
        systemic: true,
        compatible_fix_hint: 'runtime:0.8.0',
      })

    const firstLinkRes = await tickTianwenSupervisor(
      {
        decide: decide(bizA.policyId, bizA.policyVersion),
        issueGateway: stub,
        runtimeVersion: '0.7.4',
        systemicHealing: healingConfig,
      },
      { taskId: bizBrokenId },
    )
    expect(firstLinkRes.ok && firstLinkRes.value?.kind).toBe('rescued')
    const linkRes = await tickTianwenSupervisor(
      {
        decide: decide(bizB.policyId, bizB.policyVersion),
        issueGateway: stub,
        runtimeVersion: '0.7.4',
        systemicHealing: healingConfig,
      },
      { taskId: bizBTaskId },
    )
    expect(linkRes.ok && linkRes.value?.kind).toBe('systemic_issue_linked')
    const fixIssueNum = (linkRes.ok && linkRes.value?.issueNumber) || 9001

    // 1. 验证同一工作流内的独立 sibling 节点照常执行交付至 MERGED -> DONE（不被 broken 阻塞！）
    const bizAWorker = createScriptedWorker(stub, 'src/sibling', true)
    for (let i = 0; i < 4; i++) {
      await tickManagedTicket(bizAWorker, bizSiblingId)
    }
    await runActionGatewayOnce({ push: pushGw, pullRequests: stub, now: currentIso })
    await observeThenEvaluateDelivery(
      { checks: stub, now: currentIso },
      { pullRequestStates: stub },
    )
    await evaluateAndQueueMergeForReadyTicket({
      taskId: bizSiblingId,
      pullRequestStates: stub,
      now: currentIso,
    })
    await runActionGatewayOnce({ push: pushGw, pullRequests: stub, now: currentIso })
    await tickManagedWorkflow(bizAWorker, bizAWf.workflowId, { inlineTicket: false })
    const siblingAfter = await getManagedTicket(bizSiblingId)
    expect(siblingAfter.ok && siblingAfter.value.status).toBe('DONE')

    // 2. 验证防修复任务饥饿调度：poller 扫描赋予 keel-systemic-fix 最高 urgent 优先级；
    //    在 keelRepo 先存在较早 backlog Issue #10，再建修复工作流 #<fixIssueNum>，
    //    claimManagedWorkflow / claimManagedTicketTask 依然优先抢占系统修复单！
    const ghKeelRemote = 'https://github.com/org/keel-core.git'
    stub.seedOpenIssue(ghKeelRemote, {
      number: 10,
      title: '旧 backlog 任务',
      body: '普通任务 #10',
      state: 'open',
      labels: ['keel-fix'],
    })
    stub.seedOpenIssue(ghKeelRemote, {
      number: fixIssueNum,
      title: `[P0] [keel] 修复系统缺陷 #${fixIssueNum}`,
      body: '系统修复单',
      state: 'open',
      labels: ['keel-systemic-fix', 'keel-fix'],
    })
    const pkgPathKeel = join(keelRepo.worktreeRoot, `pkg-keel-${randomUUID()}.json`)
    await writeFile(
      pkgPathKeel,
      JSON.stringify(fixtureRoutePackage({ completionTarget: 'merged' })),
    )
    const pollerDeps: PollerDeps = {
      listRepos: async () => [
        {
          id: keelRepo.repoId,
          remote_url: ghKeelRemote,
          default_branch: 'main',
          issue_label: 'keel-fix',
          ingress_engine: 'managed',
          local_path: keelRepo.root,
          route_package_path: pkgPathKeel,
          default_scope_paths: ['*'],
        },
      ],
      listIssues: async (repo) =>
        ok({
          issues: stub.listOpenIssuesSync(repo.remote_url, repo.issue_label),
          truncated: false,
        }),
      managed: {
        preflight: async () =>
          ok({
            routePackagePath: pkgPathKeel,
            scopePaths: ['*'],
            worktreeRoot: keelRepo.worktreeRoot,
          }),
        workflowStatus: async () => undefined,
      },
      runIssue: async () => ok({ created: false }),
      reconcile: {
        listIngestedTasks: async () => [],
        issueState: async (u, n) => {
          const r = await stub.getIssue(u, n)
          return r.ok ? ok({ state: r.value.state, closedAt: null }) : r
        },
        cancelTask: async () => ok({ advanced: false, transitionId: null, reason: null }),
        redactDetail: (s) => s,
        now: currentIso,
        log: () => undefined,
      },
      now: currentIso,
      log: () => undefined,
    }
    const scan = await scanOnce(pollerDeps)
    const ordered = orderDrivesForRound(scan.drives, new Map())
    expect(ordered[0]?.priority).toBe('urgent')
    expect(ordered[0]?.input.managed.issueNumber).toBe(fixIssueNum)

    const backlogWfRes = await createManagedWorkflow(keelRepo.repoId, pkgPathKeel, 'backlog #10', {
      scopePaths: ['src'],
      worktreeRoot: keelRepo.worktreeRoot,
      externalIssue: 'org/keel-core#10',
    })
    const fixWfRes = await createManagedWorkflow(
      keelRepo.repoId,
      pkgPathKeel,
      `修复系统缺陷 #${fixIssueNum}`,
      {
        scopePaths: ['src'],
        worktreeRoot: keelRepo.worktreeRoot,
        externalIssue: `org/keel-core#${fixIssueNum}`,
      },
    )
    if (!backlogWfRes.ok || !fixWfRes.ok) throw new Error('failed creating keel workflows')
    const backlogWf = { id: backlogWfRes.value }
    const fixWf = { id: fixWfRes.value }
    const keelWorker = createScriptedWorker(stub, 'src/keel-fix', false, fixIssueNum)
    await asOwner((c) =>
      c.query(
        `UPDATE managed_workflow SET updated_at = now() - interval '10 minutes' WHERE id=$1`,
        [backlogWf.id],
      ),
    )
    const firstClaimedWf = await claimManagedWorkflow(currentIso())
    expect(firstClaimedWf?.workflow.id).toBe(fixWf.id)

    await asOwner((c) =>
      c.query(
        `UPDATE managed_workflow SET status='ROUTING', lease_token=NULL, lease_until=NULL WHERE id=$1`,
        [fixWf.id],
      ),
    )
    // 把 fixWf 和 backlogWf 都规划物化成 ticket，故意把 backlog ticket 的 updated_at 设得更老，验证 claimManagedTicketTask 也优先系统修复 ticket！
    await tickManagedWorkflow(keelWorker, fixWf.id, { inlineTicket: false })
    await tickManagedWorkflow(keelWorker, fixWf.id, { inlineTicket: false })
    await tickManagedWorkflow(keelWorker, backlogWf.id, { inlineTicket: false })
    await tickManagedWorkflow(keelWorker, backlogWf.id, { inlineTicket: false })
    const fixTicketId = (
      await asOwner((c) =>
        c.query<{ ticket_task_id: string }>(
          'SELECT ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1',
          [fixWf.id],
        ),
      )
    ).rows[0]!.ticket_task_id
    const backlogTicketId = (
      await asOwner((c) =>
        c.query<{ ticket_task_id: string }>(
          'SELECT ticket_task_id FROM managed_workflow_node WHERE workflow_id=$1',
          [backlogWf.id],
        ),
      )
    ).rows[0]!.ticket_task_id
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET updated_at = now() - interval '10 minutes' WHERE id=$1`,
        [backlogTicketId],
      ),
    )

    // 验证 bizA 仍有其他阻塞任务时，claimManagedTicketTask 在 keelRepo 上先认领系统修复单 fixTicketId
    for (let s = 0; s < 4; s++) {
      const claim = await claimManagedTicketTask(currentIso())
      if (claim !== null) {
        if (s === 0) expect(claim.task.id).toBe(fixTicketId)
        await asOwner((c) =>
          c.query(
            `UPDATE managed_ticket_task SET status='READY', lease_token=NULL, lease_until=NULL WHERE id=$1`,
            [claim.task.id],
          ),
        )
      }
      await tickManagedTicket(keelWorker, fixTicketId)
    }
    await runActionGatewayOnce({ push: pushGw, pullRequests: stub, now: currentIso })
    await observeThenEvaluateDelivery(
      { checks: stub, now: currentIso },
      { pullRequestStates: stub },
    )
    await evaluateAndQueueMergeForReadyTicket({
      taskId: fixTicketId,
      pullRequestStates: stub,
      now: currentIso,
    })
    await runActionGatewayOnce({ push: pushGw, pullRequests: stub, now: currentIso })
    await tickManagedWorkflow(keelWorker, fixWf.id, { inlineTicket: false })
    const fixTicketDone = await getManagedTicket(fixTicketId)
    expect(fixTicketDone.ok && fixTicketDone.value.status).toBe('DONE')

    // 3. 修复 PR 已合入且 CI 全绿，但仍运行旧版本 0.7.4 -> 绝不误恢复，进入 FIX_MERGED_PENDING_DEPLOY
    await stub.closeIssue(keelRepo.remoteUrl, fixIssueNum, 'completed')
    const pend = await tickTianwenSupervisor(
      {
        issueGateway: stub,
        pullRequestStates: stub,
        requiredChecks: stub,
        runtimeVersion: '0.7.4',
        systemicHealing: healingConfig,
      },
      { repoId: bizA.repoId },
    )
    expect(pend.ok && pend.value?.kind).toBe('systemic_deployment_pending')

    // 4. 先断言无清单的新版本号 0.8.0 仍停留在 FIX_MERGED_PENDING_DEPLOY，随后提供可信清单与含 fixMergeSha 的 digest + 定向探针通过 -> 自动恢复！
    const linkedPrRes5 = await stub.listLinkedPullRequests(keelRepo.remoteUrl, fixIssueNum)
    const fixMergeSha5 =
      linkedPrRes5.ok && linkedPrRes5.value[0]?.mergeCommitSha
        ? linkedPrRes5.value[0].mergeCommitSha
        : null
    expect(fixMergeSha5).toBeTruthy()
    const pendUnverified = await tickTianwenSupervisor(
      {
        issueGateway: stub,
        pullRequestStates: stub,
        requiredChecks: stub,
        runtimeVersion: '0.8.0',
        systemicFaultProbe: async (p) => ({
          passed: true,
          summary: 'untrusted version bump probe',
          checkedAt: p.now,
        }),
        systemicHealing: healingConfig,
      },
      { repoId: bizA.repoId },
    )
    expect(pendUnverified.ok && pendUnverified.value?.kind).toBe('systemic_deployment_pending')

    const rec = await tickTianwenSupervisor(
      {
        issueGateway: stub,
        pullRequestStates: stub,
        requiredChecks: stub,
        runtimeVersion: '0.8.0',
        componentVersions: {
          keel: '0.8.0',
          keelCommit: fixMergeSha5,
          keelDigest: `sha256:${'d'.repeat(64)}`,
          keelSourceRepo: keelRepo.remoteUrl,
          keelIncludedMergeShas: fixMergeSha5 === null ? [] : [fixMergeSha5],
          keelManifestStatus: 'verified',
        },
        systemicFaultProbe: async (p) => ({
          passed: true,
          summary: 'e2e repro verified',
          checkedAt: p.now,
        }),
        systemicHealing: healingConfig,
      },
      { repoId: bizA.repoId },
    )
    expect(rec.ok && rec.value?.kind).toBe('systemic_reconciled')

    const bizBWorker = createScriptedWorker(stub, 'src/bizb', false)
    for (let i = 0; i < 4; i++) {
      await tickManagedTicket(bizAWorker, bizBrokenId)
      await tickManagedTicket(bizBWorker, bizBTaskId)
    }
    await runActionGatewayOnce({ push: pushGw, pullRequests: stub, now: currentIso })
    await runActionGatewayOnce({ push: pushGw, pullRequests: stub, now: currentIso })
    await observeThenEvaluateDelivery(
      { checks: stub, now: currentIso },
      { pullRequestStates: stub },
    )
    await observeThenEvaluateDelivery(
      { checks: stub, now: currentIso },
      { pullRequestStates: stub },
    )
    await evaluateAndQueueMergeForReadyTicket({
      taskId: bizBrokenId,
      pullRequestStates: stub,
      now: currentIso,
    })
    await evaluateAndQueueMergeForReadyTicket({
      taskId: bizBTaskId,
      pullRequestStates: stub,
      now: currentIso,
    })
    await runActionGatewayOnce({ push: pushGw, pullRequests: stub, now: currentIso })
    await runActionGatewayOnce({ push: pushGw, pullRequests: stub, now: currentIso })
    await tickManagedWorkflow(bizAWorker, bizAWf.workflowId, { inlineTicket: false })
    await tickManagedWorkflow(bizBWorker, bizBWf.workflowId, { inlineTicket: false })

    const bizBrokenFinal = await getManagedTicket(bizBrokenId)
    const bizBFinal = await getManagedTicket(bizBTaskId)
    expect(bizBrokenFinal.ok && bizBrokenFinal.value.status).toBe('DONE')
    expect(bizBFinal.ok && bizBFinal.value.status).toBe('DONE')
  })

  it('6. 外部依赖长期不可用有界退避/隔离、修复多次失败隔离与 C2 keel_execution 零权限', async () => {
    const bizA = await initRepoFixture()
    const stub = new MultiRepoGitHubStub()
    const healingConfig: SystemicHealingConfig = {
      maxRecoveryFailures: 2,
      externalDependencyRetryCooldownMs: 0,
      probeBackoffBaseMs: 0,
    }

    const te1 = await createTaskInRepo(bizA, stub, { title: 'ext-1' })
    const te2 = await createTaskInRepo(bizA, stub, { title: 'ext-2' })
    const sibling = await createTaskInRepo(bizA, stub, { title: 'ext-sibling' })
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='UPSTREAM_503' WHERE id=ANY($1::uuid[])`,
        [[te1.taskIds[0]!, te2.taskIds[0]!]],
      ),
    )

    const decideExt = makeDecisionRunner(bizA.policyId, bizA.policyVersion, {
      fault_class: 'model_or_harness_fault',
      root_cause_code: 'external.pypi_mirror.outage',
      fault_attribution: 'external_dependency',
      diagnosis: '外部包镜像服务 503 不可用',
      recommended_action: 'rework',
      guidance: '退避探针等待外部依赖恢复',
      expected_effect: '进入 EXTERNAL_WAIT 有界探针等待，不向代码仓建假修复单',
      rescue_budget: { max_rescue_attempts: 1 },
      rollback_method: '保留',
      systemic: true,
    })

    await tickTianwenSupervisor(
      {
        decide: decideExt,
        issueGateway: stub,
        runtimeVersion: '0.8.0',
        systemicHealing: healingConfig,
      },
      { taskId: te1.taskIds[0]! },
    )
    const extLinked = await tickTianwenSupervisor(
      {
        decide: decideExt,
        issueGateway: stub,
        runtimeVersion: '0.8.0',
        systemicHealing: healingConfig,
      },
      { taskId: te2.taskIds[0]! },
    )
    expect(extLinked.ok && extLinked.value?.kind).toBe('systemic_issue_linked')
    expect(stub.createdByRepo.size).toBe(0)

    // 探针第 1 次失败：退避重排
    const probeFail = async (p: { readonly now: string }) => ({
      passed: false,
      summary: 'upstream 503',
      checkedAt: p.now,
    })
    const f1 = await tickTianwenSupervisor(
      {
        issueGateway: stub,
        runtimeVersion: '0.8.0',
        systemicFaultProbe: probeFail,
        systemicHealing: healingConfig,
      },
      { repoId: bizA.repoId },
    )
    expect(f1.ok && f1.value?.kind).toBe('systemic_recovery_blocked')

    // 探针第 2 次失败达到 maxRecoveryFailures=2：干净隔离（high_autonomy 下 FAILED），独立 sibling 任务不受阻塞
    const f2 = await tickTianwenSupervisor(
      {
        issueGateway: stub,
        runtimeVersion: '0.8.0',
        systemicFaultProbe: probeFail,
        systemicHealing: healingConfig,
      },
      { repoId: bizA.repoId },
    )
    expect(f2.ok && f2.value?.kind).toBe('systemic_isolated')

    const te1After = await getManagedTicket(te1.taskIds[0]!)
    const te2After = await getManagedTicket(te2.taskIds[0]!)
    const sibAfter = await getManagedTicket(sibling.taskIds[0]!)
    expect(te1After.ok && te1After.value.status).toBe('FAILED')
    expect(te2After.ok && te2After.value.status).toBe('FAILED')
    expect(sibAfter.ok && sibAfter.value.status).toBe('READY')

    // C2 权限检验：keel_execution 对 managed_systemic_incident 零读写权限
    let execDenied = false
    try {
      await asRole('keel_execution', (c) =>
        c.query('SELECT * FROM managed_systemic_incident LIMIT 1'),
      )
    } catch (errVal) {
      execDenied = /permission denied/i.test(
        errVal instanceof Error ? errVal.message : String(errVal),
      )
    }
    expect(execDenied).toBe(true)
  })

  it('#568 正常服务驱动（buildDefaultComponents+runService）3+1+1 全链路验证、恢复守卫、防递归与有界 e1->e2 复发演进', async () => {
    const mustFirst = <T>(items: readonly T[], label: string): T => {
      const value = items[0]
      if (value === undefined) throw new Error(`missing ${label}`)
      return value
    }

    const keelTarget = await initRepoFixture('keel-568')
    const repoOk = await initRepoFixture('biz-568-a')
    const repoOther = await initRepoFixture('biz-568-b')
    const repoProtected = await initRepoFixture('biz-568-prot')
    const repoBudget = await initRepoFixture('biz-568-budget')
    const stub = new MultiRepoGitHubStub()
    const pushGw = new GitCliPushGateway()
    stub.failCreateOnceWithLostResponse = true

    const healingConfig: SystemicHealingConfig = {
      targetRepos: {
        keel: { repoId: keelTarget.repoId, remoteUrl: keelTarget.remoteUrl, enabled: true },
      },
      minAffectedTasks: 2,
      probeBackoffBaseMs: 0,
      maxRecoveryFailures: 5,
      maxIncidentEpochsPerFingerprint: 2,
    }

    // 3 个同源故障原单 + 1 个同类不同因 + 1 个健康无关单 + 3 个恢复保护对照单（人工暂停 / 策略撤销 / 预算耗尽）
    const same1 = await createTaskInRepo(repoOk, stub, {
      title: 'same-cause-1',
      completionTarget: 'merged',
    })
    const same2 = await createTaskInRepo(repoOk, stub, {
      title: 'same-cause-2',
      completionTarget: 'merged',
    })
    const same3 = await createTaskInRepo(repoOther, stub, {
      title: 'same-cause-3',
      completionTarget: 'merged',
    })
    const healthy = await createTaskInRepo(repoOther, stub, {
      title: 'unrelated-healthy',
      completionTarget: 'merged',
    })
    const diffCause = await createTaskInRepo(repoOk, stub, {
      title: 'similar-diff-cause',
      completionTarget: 'merged',
    })
    const protManual = await createTaskInRepo(repoOk, stub, {
      title: 'protected-manual',
      completionTarget: 'merged',
    })
    const protRevoked = await createTaskInRepo(repoProtected, stub, {
      title: 'protected-revoked',
      completionTarget: 'merged',
    })
    const protBudget = await createTaskInRepo(repoBudget, stub, {
      title: 'protected-budget',
      completionTarget: 'merged',
    })

    const same1Id = mustFirst(same1.taskIds, 'same1')
    const same2Id = mustFirst(same2.taskIds, 'same2')
    const same3Id = mustFirst(same3.taskIds, 'same3')
    const healthyId = mustFirst(healthy.taskIds, 'healthy')
    const diffCauseId = mustFirst(diffCause.taskIds, 'diffCause')
    const protManualId = mustFirst(protManual.taskIds, 'protManual')
    const protRevokedId = mustFirst(protRevoked.taskIds, 'protRevoked')
    const protBudgetId = mustFirst(protBudget.taskIds, 'protBudget')

    const sameIds = [same1Id, same2Id, same3Id, protManualId, protRevokedId, protBudgetId]
    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='SYS_568_MISSING_GUARD: crash' WHERE id=ANY($1::uuid[])`,
        [sameIds],
      )
      await c.query(
        `UPDATE managed_ticket_task SET status='PAUSED', last_error='BIZ_LOCAL_CACHE_MISMATCH' WHERE id=$1`,
        [diffCauseId],
      )
    })

    const taskRepoPolicy = new Map<string, { readonly id: string; readonly version: number }>([
      [same1Id, { id: repoOk.policyId, version: repoOk.policyVersion }],
      [same2Id, { id: repoOk.policyId, version: repoOk.policyVersion }],
      [same3Id, { id: repoOther.policyId, version: repoOther.policyVersion }],
      [diffCauseId, { id: repoOk.policyId, version: repoOk.policyVersion }],
      [protManualId, { id: repoOk.policyId, version: repoOk.policyVersion }],
      [protRevokedId, { id: repoProtected.policyId, version: repoProtected.policyVersion }],
      [protBudgetId, { id: repoBudget.policyId, version: repoBudget.policyVersion }],
    ])

    // 动态 worker + decide（在正常 buildDefaultComponents/runService 内驱动所有组件）
    let currentComp: ComponentVersionSnapshot = { keel: '0.7.4' }
    let capabilityDeployed = false
    let beforeUpgradePausedCount = 0
    const dynamicDecide: ManagedTicketDecisionRunner = async (input) => {
      const ctxJson = JSON.stringify(input.context)
      let taskId = same1Id
      for (const tid of taskRepoPolicy.keys()) {
        if (ctxJson.includes(tid)) {
          taskId = tid
          break
        }
      }
      const pol = taskRepoPolicy.get(taskId) ?? {
        id: repoOk.policyId,
        version: repoOk.policyVersion,
      }
      if (taskId === diffCauseId) {
        return makeDecisionRunner(pol.id, pol.version, {
          fault_class: 'systemic_keel_defect',
          root_cause_code: 'business.local.cache_mismatch',
          fault_attribution: 'business_project',
          diagnosis: '相似表象但属于仓库自身业务缓存问题，不应并入 keel 系统故障指纹',
          recommended_action: 'rework',
          guidance: '刷新本地缓存',
          expected_effect: '仅本地返工恢复',
          rescue_budget: { max_rescue_attempts: 1 },
          rollback_method: '保留',
          systemic: false,
        })(input)
      }
      return makeDecisionRunner(pol.id, pol.version, {
        fault_class: 'systemic_keel_defect',
        root_cause_code: 'keel.verify.runner_guard_568',
        fault_attribution: 'keel',
        diagnosis: '系统验证器缺失 runner guard',
        recommended_action: 'rework',
        guidance: '修复 guard 并验证 capability 上线后恢复原任务',
        expected_effect: '3+1+1 全局收敛且被保护任务不误唤醒',
        rescue_budget: { max_rescue_attempts: 1 },
        rollback_method: '保留',
        systemic: true,
        compatible_fix_hint: 'runtime:0.8.0 capability:keel_v2_runner_guard',
      })(input)
    }

    const baseWorker = createScriptedWorker(stub, 'src/svc568', false)
    const serviceWorker: ManagedWorkflowWorker = {
      ...baseWorker,
      decide: dynamicDecide,
    }

    // 1. 并发诊断 + 创建回执丢失(UNCERTAIN_ISSUE) + 重启游标：最终只建唯一 1 张系统修复单且 0 重复建单
    await Promise.all([
      tickTianwenSupervisor(
        {
          decide: dynamicDecide,
          issueGateway: stub,
          runtimeVersion: '0.7.4',
          systemicHealing: healingConfig,
        },
        { taskId: same1Id },
      ),
      tickTianwenSupervisor(
        {
          decide: dynamicDecide,
          issueGateway: stub,
          runtimeVersion: '0.7.4',
          systemicHealing: healingConfig,
        },
        { taskId: same2Id },
      ),
    ])
    resetSupervisorScanCursor()
    const linkCohort = await tickTianwenSupervisor(
      {
        decide: dynamicDecide,
        issueGateway: stub,
        runtimeVersion: '0.7.4',
        systemicHealing: healingConfig,
      },
      { taskId: same3Id },
    )
    expect(linkCohort.ok).toBe(true)
    // 也挂载 protManual、protRevoked、protBudget；随后冻结 protManual、撤销 protRevoked 策略、将 repoBudget 设为已超预算
    await tickTianwenSupervisor(
      {
        decide: dynamicDecide,
        issueGateway: stub,
        runtimeVersion: '0.7.4',
        systemicHealing: healingConfig,
      },
      { taskId: protManualId },
    )
    await tickTianwenSupervisor(
      {
        decide: dynamicDecide,
        issueGateway: stub,
        runtimeVersion: '0.7.4',
        systemicHealing: healingConfig,
      },
      { taskId: protRevokedId },
    )
    await tickTianwenSupervisor(
      {
        decide: dynamicDecide,
        issueGateway: stub,
        runtimeVersion: '0.7.4',
        systemicHealing: healingConfig,
      },
      { taskId: protBudgetId },
    )
    // diffCause 走独立非同源处理，绝不被吸收到同源修复单
    await tickTianwenSupervisor(
      {
        decide: dynamicDecide,
        issueGateway: stub,
        runtimeVersion: '0.7.4',
        systemicHealing: healingConfig,
      },
      { taskId: diffCauseId },
    )

    expect(stub.createdFor(keelTarget.remoteUrl).length).toBe(1)
    const incRow = mustFirst(
      (
        await asRole('keel_control', (c) =>
          c.query<{ id: string; issue_number: number; affected_task_ids: string[] }>(
            `SELECT id, issue_number, affected_task_ids FROM managed_systemic_incident
             WHERE root_cause_code='keel.verify.runner_guard_568' ORDER BY created_at DESC LIMIT 1`,
          ),
        )
      ).rows,
      'incRow',
    )
    expect(incRow.affected_task_ids).not.toContain(diffCauseId)
    expect(incRow.affected_task_ids).not.toContain(healthyId)

    // 修复目标仓的合入 PR + 关单先发生（但 runtime capability 尚缺失，defaultSystemicFaultProbe 必须 fail-closed 返回 not_configured）
    const fixHeadSha = '7'.repeat(40)
    const fixMergeSha = '8'.repeat(40)
    stub.seedMergedPrForIssue(
      keelTarget.remoteUrl,
      incRow.issue_number,
      {
        number: 777,
        url: 'https://github.com/stub/keel/pull/777',
        state: 'closed',
        merged: true,
        mergedAt: currentIso(),
        mergeSha: fixMergeSha,
        closedAt: currentIso(),
        headSha: fixHeadSha,
        headBranch: 'fix/guard-568',
        baseBranch: 'main',
        mergeableState: 'clean',
      },
      true,
    )
    await stub.closeIssue(keelTarget.remoteUrl, incRow.issue_number, 'completed')

    const notConfiguredProbe = await defaultSystemicFaultProbe({
      incidentId: incRow.id,
      attribution: 'keel',
      rootCauseCode: 'keel.verify.runner_guard_568',
      fingerprint: 'fp',
      targetRepoId: keelTarget.repoId,
      targetRemoteUrl: keelTarget.remoteUrl,
      issueNumber: incRow.issue_number,
      fixPrNumber: 777,
      fixMergeSha,
      componentVersions: { keel: '0.8.0', capabilities: {} },
      requiredSpec: {
        component: 'keel',
        requiredVersion: '0.8.0',
        requiredCapability: 'keel_v2_runner_guard',
        observedBrokenVersion: '0.7.4',
        fixProbeHint: null,
      },
      affectedTaskIds: [same1Id],
      now: currentIso(),
    })
    expect(notConfiguredProbe).toMatchObject({ passed: false, probeKind: 'not_configured' })

    // 预授权升级先失败回滚再部署上线：未部署能力时即使关单合并也不能提前唤醒原单
    let rollbackPhase = true
    const upgradeChannel: SystemicUpgradeChannel = {
      channelId: 'svc-channel-568',
      requestUpgrade: async (req) => {
        if (rollbackPhase) {
          rollbackPhase = false
          return {
            status: 'rolled_back',
            channelId: 'svc-channel-568',
            upgradeId: 'upg-568-rb',
            rollbackRef: 'prev-0.7.4',
            rollbackVerified: true,
            auditRef: 'audit-rb-568',
            detail: 'smoke probe failed, cleanly rolled back',
          }
        }
        beforeUpgradePausedCount =
          (
            await asRole('keel_control', (c) =>
              c.query<{ cnt: number }>(
                `SELECT count(*)::int AS cnt FROM managed_ticket_task
                 WHERE id = ANY($1::uuid[]) AND status = 'PAUSED'`,
                [[same1Id, same2Id, same3Id]],
              ),
            )
          ).rows[0]?.cnt ?? 0
        capabilityDeployed = true
        currentComp = {
          keel: '0.8.0',
          keelCommit: req.mergeSha,
          keelDigest: `sha256:${'d'.repeat(64)}`,
          keelSourceRepo: keelTarget.remoteUrl,
          keelIncludedMergeShas: [req.mergeSha],
          keelManifestStatus: 'verified',
          capabilities: { keel_v2_runner_guard: true },
        }
        return {
          status: 'applied',
          channelId: 'svc-channel-568',
          upgradeId: 'upg-568-ok',
          newVersion: '0.8.0',
          appliedCommit: req.mergeSha,
          appliedDigest: `sha256:${'d'.repeat(64)}`,
          auditRef: 'audit-ok-568',
          detail: 'upgraded and verified',
        }
      },
    }

    // 阻塞修复单：在升级成功前对 protManual 执行 pauseManagedTicket、撤销 protRevoked 策略、封顶 repoBudget 并记录超限消费
    await pauseManagedTicket(protManualId, 'operator hold during incident', currentIso())
    await revokeDelegationPolicy(
      repoProtected.policyId,
      'owner-alice',
      'revoke before systemic recover',
      currentIso(),
    )
    const cappedBudgetPol = await publishHighAutonomyPolicy({
      projectId: repoBudget.repoId,
      owner: 'owner-alice',
      now: currentIso(),
      maxCostUsd: 5,
    })
    if (!cappedBudgetPol.ok) throw new Error(cappedBudgetPol.error.detail)
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO managed_ticket_stage(
           id, task_id, stage, attempt, status, package_digest, baseline_commit, input_commit, input_digest, usage
         )
         SELECT $1,$2,'execute',1,'FAILED',t.package_digest,t.baseline_commit,t.baseline_commit,repeat('a',64),$3::jsonb
         FROM managed_ticket_task t WHERE t.id=$2`,
        [
          randomUUID(),
          protBudgetId,
          JSON.stringify({ tokens_in: 10, tokens_out: 10, cost_usd: 10 }),
        ],
      )
      await c.query(`UPDATE managed_ticket_task SET attempts=1 WHERE id=$1`, [protBudgetId])
    })

    const seedActiveFaultOnPausedTask = async (
      taskId: string,
      fingerprint: string,
      comp: ComponentVersionSnapshot,
      errText: string,
    ) => {
      await asOwner(async (c) => {
        const meta = mustFirst(
          (
            await c.query<{ gen: number; max_seq: number }>(
              `SELECT t.control_generation::int AS gen,
                      COALESCE((SELECT MAX(e.seq)::int FROM managed_ticket_event e WHERE e.task_id = t.id), 0) AS max_seq
               FROM managed_ticket_task t WHERE t.id = $1`,
              [taskId],
            )
          ).rows,
          `meta:${taskId}`,
        )
        await c.query(
          `UPDATE managed_ticket_task
           SET status='PAUSED', last_error=$2,
               handoff=jsonb_set(
                 jsonb_set(COALESCE(handoff,'{}'::jsonb), '{supervision}', COALESCE(handoff->'supervision','{}'::jsonb), true),
                 '{supervision,active_systemic_fault}',
                 $3::jsonb,
                 true
               )
           WHERE id=$1`,
          [
            taskId,
            errText,
            JSON.stringify({
              attribution: 'keel',
              root_cause_code: 'keel.verify.runner_guard_568',
              fingerprint,
              control_generation: meta.gen,
              diagnosed_event_seq: meta.max_seq,
              stage: 'verify',
              fault_error_digest: sha256Text(errText),
              component_fingerprint: comp,
              diagnosed_at: currentIso(),
            }),
          ],
        )
      })
    }

    // 2. 防递归验证：目标仓库修复工作流自身发生同根因诊断时，阻止递归衍生新修复单并审计
    const fixWfOnTarget = await createTaskInRepo(keelTarget, stub, {
      title: `systemic fix #${incRow.issue_number}`,
      externalIssue: `#${incRow.issue_number}`,
      completionTarget: 'merged',
    })
    const fixWfTaskId = mustFirst(fixWfOnTarget.taskIds, 'fixWfOnTarget')
    let fixWfFingerprint = ''
    await asOwner(async (c) => {
      await c.query(`UPDATE managed_systemic_incident SET fix_workflow_id=$2 WHERE id=$1`, [
        incRow.id,
        fixWfOnTarget.workflowId,
      ])
      const fpRow = mustFirst(
        (
          await c.query<{ fingerprint: string }>(
            'SELECT fingerprint FROM managed_systemic_incident WHERE id=$1',
            [incRow.id],
          )
        ).rows,
        'fingerprintRow',
      )
      fixWfFingerprint = fpRow.fingerprint
    })
    await seedActiveFaultOnPausedTask(
      fixWfTaskId,
      fixWfFingerprint,
      currentComp,
      'SYS_568_MISSING_GUARD',
    )
    const recursionRes = await aggregateAndLinkSystemicFault({
      originRepoId: keelTarget.repoId,
      rootCauseCode: 'keel.verify.runner_guard_568',
      faultClass: 'systemic_keel_defect',
      diagnosis: '修复单本身复现',
      latestTaskId: fixWfTaskId,
      componentVersions: currentComp,
      healingConfig: { ...healingConfig, minAffectedTasks: 1 },
      issueGateway: stub,
      now: currentIso(),
    })
    expect(recursionRes.outcome).toBe('not_ready')
    expect(stub.createdFor(keelTarget.remoteUrl).length).toBe(1)
    const recEv = await asRole('keel_control', (c) =>
      c.query(
        `SELECT 1 FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedSupervisorSystemicRecursionBlocked'`,
        [fixWfTaskId],
      ),
    )
    expect(recEv.rowCount).toBe(1)
    await asOwner((c) =>
      c.query(`UPDATE managed_ticket_task SET status='CANCELLED' WHERE id=$1`, [fixWfTaskId]),
    )

    // 3. 使用 buildDefaultComponents + runService 启动正常后台服务循环：
    //    - 第1轮 upgrade 回滚、能力未部署前不唤醒；第2轮升级并注入能力 + 定向探针通过后：
    //      healthyTask + diffCause + same1 + same2 + same3 全部自动收敛至 DONE；
    //      protManual + protRevoked 保持 PAUSED（带 ManagedSupervisorSystemicResumeProtected）且 incident 干净结算 VERIFIED_RECOVERED
    const routingSettings = loadModelRoutingSettings({})
    if (!routingSettings.ok) throw new Error(routingSettings.error.detail)
    const components = buildDefaultComponents({
      worker: serviceWorker,
      push: pushGw,
      provider: stub as unknown as GitHubProvider,
      modelRouting: routingSettings.value,
      now: currentIso,
      ticketWorkers: 1,
      systemicSettings: {
        componentVersions: currentComp,
        getComponentVersions: () => currentComp,
        systemicHealing: healingConfig,
        upgradeChannel,
      },
      systemicFaultProbe: async (p) => ({
        passed:
          capabilityDeployed && p.componentVersions.capabilities?.keel_v2_runner_guard === true,
        probeKind: 'targeted',
        faultEliminationVerified: capabilityDeployed,
        summary: capabilityDeployed ? 'runtime guard capability verified' : 'awaiting upgrade',
        checkedAt: p.now,
      }),
      intervals: { managed: 15, issueScan: 60_000, outbox: 15, checks: 15 },
    })

    const svcStop = createStopToken()
    const svcPromise = runService({
      components,
      externalStop: svcStop,
      signals: { on() {}, off() {} },
      heartbeatMs: 5_000,
      onLog: () => undefined,
      recordHealth: async () => undefined,
    })

    const targetDoneIds = [same1Id, same2Id, same3Id, healthyId, diffCauseId]
    const deadline = Date.now() + 25_000
    while (Date.now() < deadline) {
      const doneRes = await asRole('keel_control', async (c) => {
        const t = await c.query<{ id: string; status: string }>(
          'SELECT id, status FROM managed_ticket_task WHERE id=ANY($1::uuid[])',
          [targetDoneIds],
        )
        const inc = await c.query<{ status: string }>(
          'SELECT status FROM managed_systemic_incident WHERE id=$1',
          [incRow.id],
        )
        return {
          allDone:
            t.rows.length === targetDoneIds.length && t.rows.every((r) => r.status === 'DONE'),
          incStatus: inc.rows[0]?.status,
        }
      })
      if (doneRes.allDone && doneRes.incStatus === 'VERIFIED_RECOVERED') break
      await new Promise((resolve) => setTimeout(resolve, 60))
    }
    svcStop.request()
    await svcPromise

    expect(beforeUpgradePausedCount).toBe(3)
    const snapshotRows = await asRole('keel_control', async (c) => {
      const tasks = await c.query<{
        id: string
        ticket_title: string
        status: string
        last_error: string | null
      }>(
        'SELECT id, ticket_title, status, last_error FROM managed_ticket_task WHERE id=ANY($1::uuid[])',
        [targetDoneIds],
      )
      const inc = await c.query<{
        status: string
        last_error: string | null
        recovery_failures: number
      }>(
        'SELECT status, last_error, recovery_failures FROM managed_systemic_incident WHERE id=$1',
        [incRow.id],
      )
      return { tasks: tasks.rows, inc: inc.rows[0], rollbackPhase, capabilityDeployed }
    })
    expect(snapshotRows.inc?.status).toBe('VERIFIED_RECOVERED')
    for (const row of snapshotRows.tasks) {
      expect(row).toMatchObject({ status: 'DONE' })
    }
    const manAfter = await getManagedTicket(protManualId)
    const revAfter = await getManagedTicket(protRevokedId)
    const budgetAfter = await getManagedTicket(protBudgetId)
    expect(manAfter.ok && manAfter.value.status).toBe('PAUSED')
    expect(budgetAfter.ok && budgetAfter.value.status).toBe('PAUSED')
    expect(
      budgetAfter.ok && budgetAfter.value.last_error?.startsWith('OWNER_BUDGET_EXHAUSTED:'),
    ).toBe(true)
    expect(revAfter.ok && revAfter.value.status).toBe('WAITING_HUMAN')

    const protStages = await asRole('keel_control', (c) =>
      c.query<{ task_id: string; cnt: number }>(
        `SELECT task_id, count(*)::int AS cnt FROM managed_ticket_stage
         WHERE task_id=ANY($1::uuid[]) GROUP BY task_id`,
        [[protManualId, protRevokedId, protBudgetId]],
      ),
    )
    const stageCountByTask = new Map(protStages.rows.map((r) => [r.task_id, r.cnt]))
    expect(stageCountByTask.get(protManualId) ?? 0).toBe(0)
    expect(stageCountByTask.get(protRevokedId) ?? 0).toBe(0)
    expect(stageCountByTask.get(protBudgetId) ?? 0).toBe(1)

    const protEvs = await asRole('keel_control', (c) =>
      c.query<{ task_id: string; guard_reason: string | null }>(
        `SELECT task_id, payload->>'guardReason' AS guard_reason
         FROM managed_ticket_event
         WHERE type='ManagedSupervisorSystemicResumeProtected' AND task_id=ANY($1::uuid[])`,
        [[protManualId, protRevokedId, protBudgetId]],
      ),
    )
    const guardReasonByTask = new Map(protEvs.rows.map((r) => [r.task_id, r.guard_reason]))
    expect(guardReasonByTask.get(protManualId)).toBe('manual_pause')
    expect(guardReasonByTask.get(protRevokedId)).toBe('policy_revoked')
    expect(guardReasonByTask.get(protBudgetId)).toBe('owner_budget_exhausted')

    const e1After = mustFirst(
      (
        await asRole('keel_control', (c) =>
          c.query<{
            id: string
            status: string
            fingerprint: string
            fix_evidence: Record<string, unknown>
          }>(
            'SELECT id, status, fingerprint, fix_evidence FROM managed_systemic_incident WHERE id=$1',
            [incRow.id],
          ),
        )
      ).rows,
      'e1After',
    )
    expect(e1After.status).toBe('VERIFIED_RECOVERED')
    expect(e1After.fix_evidence).toBeTruthy()

    // 4. 升级后同类型新任务可直接恢复交付 DONE；接着注入回归复发验证 e1 -> e2 渊源保存与 e3 有界阻断
    const reg2 = await createTaskInRepo(repoOk, stub, {
      title: 'recurrence-e2',
      completionTarget: 'merged',
    })
    const reg2Id = mustFirst(reg2.taskIds, 'reg2')
    await seedActiveFaultOnPausedTask(
      reg2Id,
      e1After.fingerprint,
      currentComp,
      'SYS_568_REGRESSION',
    )
    const e2Res = await aggregateAndLinkSystemicFault({
      originRepoId: repoOk.repoId,
      rootCauseCode: 'keel.verify.runner_guard_568',
      faultClass: 'systemic_keel_defect',
      diagnosis: 'e2 regression',
      latestTaskId: reg2Id,
      componentVersions: currentComp,
      healingConfig: { ...healingConfig, minAffectedTasks: 1 },
      issueGateway: stub,
      now: currentIso(),
    })
    expect(e2Res.outcome).toBe('linked')
    const e2Row = mustFirst(
      (
        await asRole('keel_control', (c) =>
          c.query<{
            id: string
            idempotency_key: string
            required_fix_spec: { recurrence_lineage?: { previousIncidentId: string } }
          }>(
            'SELECT id, idempotency_key, required_fix_spec FROM managed_systemic_incident WHERE id=$1',
            [e2Res.incidentId],
          ),
        )
      ).rows,
      'e2Row',
    )
    expect(e2Row.idempotency_key).toContain(':e2')
    expect(e2Row.required_fix_spec.recurrence_lineage?.previousIncidentId).toBe(e1After.id)

    // 保留 e1 的 fix_evidence 不被破坏
    const e1Preserved = mustFirst(
      (
        await asRole('keel_control', (c) =>
          c.query<{ status: string; fix_evidence: Record<string, unknown> }>(
            'SELECT status, fix_evidence FROM managed_systemic_incident WHERE id=$1',
            [e1After.id],
          ),
        )
      ).rows,
      'e1Preserved',
    )
    expect(e1Preserved).toEqual({
      status: 'VERIFIED_RECOVERED',
      fix_evidence: e1After.fix_evidence,
    })

    // e2 终结后尝试触发第 3 轮 (e3) -> 达到 maxIncidentEpochsPerFingerprint=2 被有界阻断，不建新单
    await asOwner((c) =>
      c.query(
        `UPDATE managed_systemic_incident SET status='VERIFIED_RECOVERED', updated_at=$2 WHERE id=$1`,
        [e2Row.id, currentIso()],
      ),
    )
    const reg3 = await createTaskInRepo(repoOk, stub, {
      title: 'recurrence-e3',
      completionTarget: 'merged',
    })
    const reg3Id = mustFirst(reg3.taskIds, 'reg3')
    await seedActiveFaultOnPausedTask(
      reg3Id,
      e1After.fingerprint,
      { ...currentComp, keel: '0.8.1' },
      'SYS_568_REGRESSION_3',
    )
    const e3Res = await aggregateAndLinkSystemicFault({
      originRepoId: repoOk.repoId,
      rootCauseCode: 'keel.verify.runner_guard_568',
      faultClass: 'systemic_keel_defect',
      diagnosis: 'e3 overflow',
      latestTaskId: reg3Id,
      componentVersions: { ...currentComp, keel: '0.8.1' },
      healingConfig: { ...healingConfig, minAffectedTasks: 1 },
      issueGateway: stub,
      now: currentIso(),
    })
    expect(e3Res.outcome).toBe('budget_exhausted')
    expect(stub.createdFor(keelTarget.remoteUrl).length).toBe(2)
    const recBlockEv = await asRole('keel_control', (c) =>
      c.query(
        `SELECT 1 FROM managed_ticket_event WHERE task_id=$1 AND type='ManagedSupervisorSystemicRecurrenceBlocked'`,
        [reg3Id],
      ),
    )
    expect(recBlockEv.rowCount).toBe(1)
  })
})
