import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeError, ok } from '../contracts/errors.js'
import type { GitPushGateway } from '../contracts/git-push.js'
import type { ManagedTicketDecisionRunner } from '../contracts/managed.js'
import { ZERO_USAGE } from '../contracts/types.js'
import { runCheckGatewayOnce } from '../control/managed/check-gateway.js'
import {
  recordDelegationPolicy,
  recordProjectDecision,
  revokeDelegationPolicy,
} from '../control/managed/decision-store.js'
import {
  createProjectMemorySummary,
  getProjectMemoryState,
} from '../control/managed/memory-store.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../control/managed/route-test-utils.js'
import { diffDigest } from '../control/managed/ticket-workspace.js'
import type { ManagedWorkflowWorker } from '../control/managed/workflow-runtime.js'
import type { ServiceSignalSource } from '../control/service/runtime.js'
import { CLAUDE_TOOL_INVENTORY_2_1_314 } from '../execution/adapters/claude-code.js'
import { asOwner, asRole, closePool } from '../fact/db.js'
import { GitHubProvider } from '../fact/github-provider.js'
import type { ResidentLock, ResidentRole } from '../fact/resident-lock.js'
import type { DelegationPolicyVersion, JstackRoutePackage } from '../generated/managed.js'
import { sha256Text } from '../shared/canonical-json.js'
import { serveMain } from './service.js'

vi.setConfig({ testTimeout: 30_000 })

const run = promisify(execFile)
const REMOTE_URL = 'https://github.com/acme/widget.git'
const PAST = '2026-11-01T00:00:00.000Z'

type ServiceSignal = 'SIGINT' | 'SIGTERM'

class FakeSignals implements ServiceSignalSource {
  private readonly handlers = new Map<ServiceSignal, Set<() => void>>()

  on(signal: ServiceSignal, handler: () => void): void {
    const existing = this.handlers.get(signal) ?? new Set<() => void>()
    existing.add(handler)
    this.handlers.set(signal, existing)
  }

  off(signal: ServiceSignal, handler: () => void): void {
    this.handlers.get(signal)?.delete(handler)
  }

  emit(signal: ServiceSignal): void {
    for (const handler of [...(this.handlers.get(signal) ?? [])]) handler()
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

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 15_000,
  describeTimeout?: () => Promise<string>,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  const detail = describeTimeout === undefined ? '' : `\n${await describeTimeout()}`
  throw new Error(`等待条件成立超时 (${timeoutMs}ms)${detail}`)
}

async function dumpRepoState(repoId: string, fakeState: FakeGitHubState): Promise<string> {
  return asRole('keel_control', async (c) => {
    const task = await c.query(
      'SELECT id, status, current_stage, attempts, last_error, pending_decision_id FROM managed_ticket_task WHERE repo_id=$1',
      [repoId],
    )
    const wf = await c.query('SELECT status, last_error FROM managed_workflow WHERE repo_id=$1', [
      repoId,
    ])
    const target = await c.query(
      'SELECT status, pr_number, head_sha, failure_kind, last_error FROM managed_check_target WHERE repo_id=$1',
      [repoId],
    )
    const outbox = await c.query(
      'SELECT i.action, o.status, o.last_error FROM managed_action_outbox o JOIN managed_action_intent i ON i.id=o.action_intent_id WHERE i.repo_id=$1',
      [repoId],
    )
    const decisions = await c.query(
      'SELECT decision_key, status FROM managed_decision_request WHERE repo_id=$1',
      [repoId],
    )
    const resolutions = await c.query(
      'SELECT disposition, evidence_grade, rationale FROM managed_decision_resolution ORDER BY resolved_at DESC LIMIT 3',
    )
    return JSON.stringify({
      task: task.rows,
      wf: wf.rows,
      target: target.rows,
      outbox: outbox.rows,
      decisions: decisions.rows,
      resolutions: resolutions.rows,
      gh: {
        issueState: fakeState.issueState,
        prNumber: fakeState.prNumber,
        prMerged: fakeState.prMerged,
        mergeCalls: fakeState.mergeCalls,
        failedSha: fakeState.failedSha,
      },
    })
  })
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      resolve(raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>))
    })
    req.on('error', reject)
  })
}

function jsonResponse(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(body === undefined ? '' : JSON.stringify(body))
}

interface FakeGitHubState {
  readonly issueNumber: number
  readonly issueTitle: string
  readonly issueLabels: string[]
  issueState: 'open' | 'closed'
  issueStateReason: string | null
  readonly issueComments: Array<{ id: number; body: string }>
  prNumber: number | null
  prUrl: string | null
  prHeadBranch: string | null
  prHeadSha: string | null
  prState: 'open' | 'closed'
  prMerged: boolean
  prMergeSha: string | null
  readonly deletedBranches: string[]
  mergeCalls: number
  checkMode: 'in_progress' | 'failure_then_success' | 'success'
  failedSha: string | null
}

async function startFakeGitHub(
  initial: Pick<FakeGitHubState, 'issueNumber' | 'issueTitle' | 'issueLabels' | 'checkMode'>,
): Promise<{
  url: string
  state: FakeGitHubState
  close: () => Promise<void>
}> {
  const state: FakeGitHubState = {
    issueNumber: initial.issueNumber,
    issueTitle: initial.issueTitle,
    issueLabels: [...initial.issueLabels],
    issueState: 'open',
    issueStateReason: null,
    issueComments: [],
    prNumber: null,
    prUrl: null,
    prHeadBranch: null,
    prHeadSha: null,
    prState: 'open',
    prMerged: false,
    prMergeSha: null,
    deletedBranches: [],
    mergeCalls: 0,
    checkMode: initial.checkMode,
    failedSha: null,
  }

  const server = createServer(async (req, res) => {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = parsedUrl.pathname
    const method = req.method ?? 'GET'

    if (method === 'GET' && pathname === '/repos/acme/widget/issues') {
      const wanted = parsedUrl.searchParams.get('labels')
      const matched =
        state.issueState === 'open' && (wanted === null || state.issueLabels.includes(wanted))
          ? [
              {
                number: state.issueNumber,
                title: state.issueTitle,
                body: '请自动完成变更并合并',
                html_url: `https://github.com/acme/widget/issues/${state.issueNumber}`,
                state: state.issueState,
                labels: state.issueLabels.map((name) => ({ name })),
              },
            ]
          : []
      jsonResponse(res, 200, matched)
      return
    }

    if (method === 'GET' && pathname === `/repos/acme/widget/issues/${state.issueNumber}`) {
      jsonResponse(res, 200, {
        number: state.issueNumber,
        title: state.issueTitle,
        body: '请自动完成变更并合并',
        html_url: `https://github.com/acme/widget/issues/${state.issueNumber}`,
        state: state.issueState,
        labels: state.issueLabels.map((name) => ({ name })),
      })
      return
    }

    if (method === 'GET' && pathname === '/user') {
      jsonResponse(res, 200, { login: 'keel-bot' })
      return
    }

    if (
      method === 'GET' &&
      pathname === `/repos/acme/widget/issues/${state.issueNumber}/comments`
    ) {
      jsonResponse(
        res,
        200,
        state.issueComments.map((comment) => ({
          ...comment,
          created_at: PAST,
          user: { login: 'keel-bot' },
        })),
      )
      return
    }

    if (
      method === 'POST' &&
      pathname === `/repos/acme/widget/issues/${state.issueNumber}/comments`
    ) {
      const body = await readJsonBody(req)
      const created = {
        id: state.issueComments.length + 1,
        body: String(body.body ?? ''),
        created_at: PAST,
        user: { login: 'keel-bot' },
      }
      state.issueComments.push({ id: created.id, body: created.body })
      jsonResponse(res, 201, created)
      return
    }

    if (method === 'PATCH' && pathname === `/repos/acme/widget/issues/${state.issueNumber}`) {
      const body = await readJsonBody(req)
      if (body.state === 'closed' || body.state === 'open') {
        state.issueState = body.state
      }
      if (typeof body.state_reason === 'string') {
        state.issueStateReason = body.state_reason
      }
      jsonResponse(res, 200, {
        number: state.issueNumber,
        state: state.issueState,
        state_reason: state.issueStateReason,
      })
      return
    }

    if (method === 'GET' && pathname === '/repos/acme/widget/pulls') {
      if (state.prNumber === null || state.prState !== 'open') {
        jsonResponse(res, 200, [])
        return
      }
      jsonResponse(res, 200, [
        {
          number: state.prNumber,
          html_url: state.prUrl,
          state: state.prState,
          head: { sha: state.prHeadSha, ref: state.prHeadBranch },
          base: { ref: 'main' },
        },
      ])
      return
    }

    if (method === 'POST' && pathname === '/repos/acme/widget/pulls') {
      const body = await readJsonBody(req)
      state.prNumber = 71
      state.prUrl = 'https://github.com/acme/widget/pull/71'
      state.prHeadBranch = String(body.head ?? '')
      state.prState = 'open'
      state.prMerged = false
      jsonResponse(res, 201, {
        number: state.prNumber,
        html_url: state.prUrl,
        state: state.prState,
        head: { sha: state.prHeadSha, ref: state.prHeadBranch },
        base: { ref: 'main' },
      })
      return
    }

    if (method === 'GET' && pathname === `/repos/acme/widget/pulls/${state.prNumber ?? 71}`) {
      jsonResponse(res, 200, {
        number: state.prNumber ?? 71,
        html_url: state.prUrl ?? 'https://github.com/acme/widget/pull/71',
        state: state.prState,
        merged: state.prMerged,
        merge_commit_sha: state.prMergeSha,
        mergeable_state: 'clean',
        head: { sha: state.prHeadSha, ref: state.prHeadBranch },
        base: { ref: 'main' },
      })
      return
    }

    if (method === 'GET' && pathname === `/repos/acme/widget/pulls/${state.prNumber ?? 71}/files`) {
      jsonResponse(res, 200, [])
      return
    }

    if (method === 'PUT' && pathname === `/repos/acme/widget/pulls/${state.prNumber ?? 71}/merge`) {
      const body = await readJsonBody(req)
      state.mergeCalls += 1
      if (
        typeof body.sha === 'string' &&
        state.prHeadSha !== null &&
        body.sha !== state.prHeadSha
      ) {
        jsonResponse(res, 409, { message: 'Head branch was modified' })
        return
      }
      state.prMerged = true
      state.prState = 'closed'
      state.prMergeSha = sha256Text(`merge:${state.prHeadSha ?? ''}`).slice(0, 40)
      jsonResponse(res, 200, {
        sha: state.prMergeSha,
        merged: true,
        message: 'Pull Request successfully merged',
      })
      return
    }

    if (method === 'DELETE' && pathname.startsWith('/repos/acme/widget/git/refs/heads/')) {
      const branch = decodeURIComponent(pathname.slice('/repos/acme/widget/git/refs/heads/'.length))
      state.deletedBranches.push(branch)
      res.writeHead(204)
      res.end()
      return
    }

    const checkRunsMatch = /^\/repos\/acme\/widget\/commits\/([0-9a-f]{40})\/check-runs$/.exec(
      pathname,
    )
    if (method === 'GET' && checkRunsMatch !== null) {
      const sha = checkRunsMatch[1] ?? ''
      let status: 'in_progress' | 'completed' = 'completed'
      let conclusion: 'success' | 'failure' | null = 'success'
      if (state.checkMode === 'in_progress') {
        status = 'in_progress'
        conclusion = null
      } else if (state.checkMode === 'failure_then_success') {
        if (state.failedSha === null || state.failedSha === sha) {
          state.failedSha = sha
          conclusion = 'failure'
        } else {
          conclusion = 'success'
        }
      }
      jsonResponse(res, 200, {
        total_count: 1,
        check_runs: [
          {
            id: 901,
            name: 'ci/test',
            head_sha: sha,
            status,
            conclusion,
            details_url: `https://github.com/acme/widget/runs/901?sha=${sha.slice(0, 7)}`,
          },
        ],
      })
      return
    }

    if (method === 'GET' && pathname.endsWith('/annotations')) {
      jsonResponse(res, 200, [])
      return
    }

    const statusMatch = /^\/repos\/acme\/widget\/commits\/([0-9a-f]{40})\/status$/.exec(pathname)
    if (method === 'GET' && statusMatch !== null) {
      jsonResponse(res, 200, {
        sha: statusMatch[1],
        total_count: 0,
        state: 'success',
        statuses: [],
      })
      return
    }

    if (method === 'GET' && pathname === '/repos/acme/widget/actions/runs') {
      jsonResponse(res, 200, { total_count: 0, workflow_runs: [] })
      return
    }

    jsonResponse(res, 404, { message: `Unhandled fake GitHub route: ${method} ${pathname}` })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('Fake GitHub server address unavailable')
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    state,
    close: () =>
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  }
}

async function initFixtureRepos(
  base: string,
  ghState: FakeGitHubState,
): Promise<{
  originBare: string
  localMirror: string
  packagePath: string
  pushGateway: GitPushGateway
}> {
  const originBare = join(base, 'origin.git')
  const seedWork = join(base, 'seed')
  const localMirror = join(base, 'local-repo')
  const keelHome = join(base, 'keel-home')
  await run('git', ['init', '--bare', '-b', 'main', originBare])
  await run('git', ['init', '-b', 'main', seedWork])
  await git(seedWork, 'config', 'user.name', 'Keel Test')
  await git(seedWork, 'config', 'user.email', 'keel@example.test')
  await git(seedWork, 'config', 'commit.gpgsign', 'false')
  await mkdir(join(seedWork, '.github', 'workflows'), { recursive: true })
  await mkdir(join(seedWork, 'docs'), { recursive: true })
  await mkdir(join(seedWork, 'src'), { recursive: true })
  await writeFile(join(seedWork, 'README.md'), '# Widget\n')
  await writeFile(join(seedWork, 'docs', 'guide.md'), '# Guide\n')
  await writeFile(join(seedWork, '.github', 'workflows', 'ci.yml'), 'name: CI\non: pull_request\n')
  await writeFile(join(seedWork, 'src', 'index.ts'), 'export const version = 1\n')
  await git(seedWork, 'add', '-A')
  await git(seedWork, 'commit', '-m', 'chore: initial base commit')
  await git(seedWork, 'remote', 'add', 'origin', originBare)
  await git(seedWork, 'push', '-u', 'origin', 'main')

  await run('git', ['clone', originBare, localMirror])
  await git(localMirror, 'config', 'user.name', 'Keel Test')
  await git(localMirror, 'config', 'user.email', 'keel@example.test')
  await git(localMirror, 'config', 'commit.gpgsign', 'false')
  await git(localMirror, 'remote', 'set-url', 'origin', REMOTE_URL)

  vi.stubEnv('KEEL_HOME', keelHome)
  vi.stubEnv('KEEL_GITHUB_TOKEN', 'ghs_test_token')
  vi.stubEnv('GIT_CONFIG_COUNT', '1')
  vi.stubEnv('GIT_CONFIG_KEY_0', `url.file://${originBare}.insteadOf`)
  vi.stubEnv('GIT_CONFIG_VALUE_0', REMOTE_URL)

  const routePkg = fixtureRoutePackage({
    completionTarget: 'merged',
    capabilityMode: 'needs-only',
  }) as unknown as JstackRoutePackage
  const packagePath = join(base, 'merged-route-package.json')
  await writeFile(packagePath, JSON.stringify(routePkg))

  const resolveRemoteBranch = async (headBranch: string): Promise<string | null> => {
    try {
      const res = await run(
        'git',
        ['--git-dir', originBare, 'rev-parse', '--verify', `refs/heads/${headBranch}`],
        {
          encoding: 'utf8',
        },
      )
      return res.stdout.trim()
    } catch {
      return null
    }
  }

  const pushGateway: GitPushGateway = {
    async push(input) {
      const existing = await resolveRemoteBranch(input.headBranch)
      await git(
        input.worktreePath,
        'push',
        originBare,
        `${input.headSha}:refs/heads/${input.headBranch}`,
      )
      ghState.prHeadSha = input.headSha
      return ok({ headSha: input.headSha, created: existing === null })
    },
    async inspect(input) {
      const headSha = await resolveRemoteBranch(input.headBranch)
      return ok({
        state: headSha === null ? 'absent' : 'present',
        headSha,
      })
    },
  }
  return { originBare, localMirror, packagePath, pushGateway }
}

function zeroTouchMergePolicy(
  projectId: string,
  extraRules: DelegationPolicyVersion['rules'][number][] = [],
): DelegationPolicyVersion {
  return {
    schema_version: '1.0',
    id: randomUUID(),
    policy_id: 'zero-touch-e2e',
    version: 1,
    project_id: projectId,
    approved_by_owner: 'owner-e2e',
    approved_at: PAST,
    valid_from: PAST,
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
        resource_selectors: [REMOTE_URL, 'base:main'],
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
      ...extraRules,
    ],
    created_at: PAST,
  } as unknown as DelegationPolicyVersion
}

async function seedManagedRepo(opts: {
  readonly repoId: string
  readonly localMirror: string
  readonly packagePath: string
  readonly protectedPaths?: readonly string[] | null
}): Promise<void> {
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(
         id, provider, remote_url, default_branch, local_path,
         route_package_path, ingress_engine, issue_label, issue_writeback,
         merge_method, delete_branch_on_merge, protected_paths, max_auto_merge_files
       ) VALUES($1, 'github', $2, 'main', $3, $4, 'managed', 'keel', 'comment_and_close', 'squash', true, $5, 20)`,
      [
        opts.repoId,
        REMOTE_URL,
        opts.localMirror,
        opts.packagePath,
        opts.protectedPaths == null ? null : JSON.stringify(opts.protectedPaths),
      ],
    ),
  )
}

function createScriptedWorker(opts: {
  readonly editFiles: (workspacePath: string, attemptRound: number) => Promise<string>
  readonly failFirstVerify?: boolean
  readonly failFirstReview?: boolean
  readonly blockExecuteForDecisionOnce?: (executeRound: number) => Promise<boolean>
  readonly decide?: ManagedTicketDecisionRunner
}): ManagedWorkflowWorker {
  let executeRound = 0
  let verifyRound = 0
  let reviewRound = 0
  let decisionTriggered = false

  const piStageWorker = {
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
    run: async (input: Parameters<ManagedWorkflowWorker['run']>[0]) => {
      await git(input.workspace_path, 'config', 'user.name', 'Keel Worker')
      await git(input.workspace_path, 'config', 'user.email', 'worker@keel.test')
      await git(input.workspace_path, 'config', 'commit.gpgsign', 'false')

      if (input.stage === 'execute') {
        if (
          !decisionTriggered &&
          opts.blockExecuteForDecisionOnce !== undefined &&
          (await opts.blockExecuteForDecisionOnce(executeRound))
        ) {
          decisionTriggered = true
          return {
            ok: true as const,
            value: {
              usage: ZERO_USAGE,
              output: {
                schema_version: '1.0' as const,
                stage: 'execute' as const,
                status: 'blocked' as const,
                summary: '需要确定文档风格偏好',
                decision: {
                  decision_key: 'docs.style',
                  kind: 'preference' as const,
                  question: '选择文档风格？',
                  options: ['使用 concise 模板', '使用 verbose 模板'] as [string, string],
                  action_category: 'write_file',
                  impact: {
                    environment: 'local' as const,
                    reversibility: 'reversible' as const,
                    affected_resources: ['docs/guide.md'] as [string, ...string[]],
                  },
                },
              },
            },
          }
        }

        executeRound += 1
        const commitMsg = await opts.editFiles(input.workspace_path, executeRound)
        await git(input.workspace_path, 'add', '-A')
        await git(input.workspace_path, 'commit', '-m', commitMsg)
        const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
        return {
          ok: true as const,
          value: {
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0' as const,
              stage: 'execute' as const,
              status: 'completed' as const,
              summary: `execute round ${executeRound} committed ${sha.slice(0, 8)}`,
              commit: sha,
            },
          },
        }
      }

      if (input.stage === 'verify') {
        verifyRound += 1
        const shouldFail = opts.failFirstVerify === true && verifyRound === 1
        const log = shouldFail ? 'transient flaky test failure' : 'all checks green'
        return {
          ok: true as const,
          value: {
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0' as const,
              stage: 'verify' as const,
              status: 'completed' as const,
              summary: shouldFail ? '首轮 verify 失败，触发同提交重验' : 'verify passed',
              worktree_head: input.input_commit,
              checks: [
                {
                  command: 'pnpm test',
                  exit_code: shouldFail ? 1 : 0,
                  passed: !shouldFail,
                  output_digest: sha256Text(log),
                  output_excerpt: log,
                },
              ],
            },
          },
        }
      }

      if (input.stage === 'review') {
        reviewRound += 1
        const digest = await diffDigest(
          input.workspace_path,
          input.baseline_commit,
          input.input_commit,
        )
        if (!digest.ok) throw new Error(digest.error.detail)
        const requestRework = opts.failFirstReview === true && reviewRound === 1
        return {
          ok: true as const,
          value: {
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0' as const,
              stage: 'review' as const,
              status: requestRework ? ('rework' as const) : ('completed' as const),
              summary: requestRework
                ? 'review requested doc template update'
                : 'independent review passed with zero findings',
              review: {
                reviewed_commit: input.input_commit,
                diff_digest: digest.value,
                findings: requestRework
                  ? [
                      {
                        id: 'f-1',
                        severity: 'low' as const,
                        summary: '补充 docs/guide.md 风格模板',
                        disposition: 'open' as const,
                        reason: '需要依据项目模板决策完成文档更新',
                      },
                    ]
                  : [],
              },
            },
          },
        }
      }

      const branch = await git(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
      return {
        ok: true as const,
        value: {
          usage: ZERO_USAGE,
          output: {
            schema_version: '1.0' as const,
            stage: 'land' as const,
            status: 'completed' as const,
            summary: 'ready to push_and_pr',
            land: {
              commit: input.input_commit,
              branch,
              action_intent: {
                kind: 'push_and_pr' as const,
                remote: 'origin',
                pr_title: 'feat: automated zero-touch change',
                pr_body: 'Generated by keel serve zero-touch test',
              },
            },
          },
        },
      }
    },
  }

  const claudeReviewWorker = {
    ...piStageWorker,
    harness: 'claude-code',
    toolInventory: [...CLAUDE_TOOL_INVENTORY_2_1_314],
  }

  return {
    ...piStageWorker,
    selectStage: (stage) => (stage === 'review' ? claudeReviewWorker : piStageWorker),
    ...(opts.decide === undefined ? {} : { decide: opts.decide }),
    plan: async () => ({
      ok: true as const,
      value: {
        usage: ZERO_USAGE,
        output: {
          ...fixtureRoutePlan('XS', 1),
          tickets: [
            {
              key: 'ticket-1',
              ticket_id: 'JT-ZT-1',
              title: 'Automated zero-touch ticket',
              size: 'XS',
              depends_on: [],
              scope_paths: ['.github', 'docs', 'src', 'README.md'],
              acceptance: ['checks pass'],
            },
          ],
        },
      },
    }),
  }
}

function makeFakeLockAcquire() {
  const held = new Set<ResidentRole>()
  return async (role: ResidentRole): Promise<ResidentLock | null> => {
    if (held.has(role)) return null
    held.add(role)
    return {
      role,
      release: async () => {
        held.delete(role)
      },
    }
  }
}

const SERVICE_FAST_ARGS = [
  '--ingress-interval',
  '25',
  '--managed-interval',
  '25',
  '--outbox-interval',
  '25',
  '--checks-interval',
  '25',
  '--maintenance-interval',
  '25',
  '--memory-interval',
  '25',
] as const

const tempDirs: string[] = []
const closeFns: Array<() => Promise<void>> = []

beforeEach(async () => {
  process.exitCode = 0
  await asOwner((c) =>
    c.query('TRUNCATE repo, managed_package, feedback, worker_health RESTART IDENTITY CASCADE'),
  )
})

afterEach(async () => {
  vi.unstubAllEnvs()
  process.exitCode = 0
  for (const fn of closeFns.splice(0)) {
    await fn()
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

afterAll(closePool)

describe('serveMain 零干预交付端到端集成测试', () => {
  it('正常单全自动闭环：首轮 verify 失败重验 -> PR_CHECKS_FAILED 自动返工 -> 独立 review -> 受控 squash 合并 + 删分支 + 自动关闭 issue', async () => {
    const base = await mkdtemp(join(tmpdir(), 'keel-zt-1-'))
    tempDirs.push(base)

    const fakeGh = await startFakeGitHub({
      issueNumber: 101,
      issueTitle: '正常零干预交付',
      issueLabels: ['keel'],
      checkMode: 'failure_then_success',
    })
    closeFns.push(fakeGh.close)

    const { localMirror, packagePath, pushGateway } = await initFixtureRepos(base, fakeGh.state)
    const repoId = randomUUID()
    await seedManagedRepo({
      repoId,
      localMirror,
      packagePath,
      protectedPaths: ['.github/workflows/**'],
    })
    const recordedPolicy = await recordDelegationPolicy(zeroTouchMergePolicy(repoId))
    if (!recordedPolicy.ok) throw new Error(recordedPolicy.error.detail)

    const signals = new FakeSignals()
    const provider = new GitHubProvider({ apiRoot: fakeGh.url, token: 'test-token' })
    const worker = createScriptedWorker({
      failFirstVerify: true,
      editFiles: async (workspace, round) => {
        await writeFile(join(workspace, 'src', 'index.ts'), `export const version = ${round + 1}\n`)
        return `feat: update version round ${round}`
      },
    })

    const running = serveMain([...SERVICE_FAST_ARGS], {
      acquireLock: makeFakeLockAcquire(),
      signals,
      worker,
      infer: async () => ({
        ok: false as const,
        error: makeError('NOT_FOUND', 'unused in ticket e2e'),
        usage: ZERO_USAGE,
      }),
      push: pushGateway,
      provider,
    })
    let stopped = false
    const stopService = async () => {
      if (stopped) return
      stopped = true
      signals.emit('SIGTERM')
      await running
    }
    closeFns.push(stopService)

    await waitUntil(
      async () => {
        const done = await asRole('keel_control', (c) =>
          c.query<{ status: string }>('SELECT status FROM managed_ticket_task WHERE repo_id=$1', [
            repoId,
          ]),
        )
        return (
          (done.rows[0]?.status === 'MERGED' || done.rows[0]?.status === 'DONE') &&
          fakeGh.state.issueState === 'closed'
        )
      },
      20_000,
      () => dumpRepoState(repoId, fakeGh.state),
    )

    await stopService()
    expect(process.exitCode).toBe(0)

    expect(fakeGh.state.mergeCalls).toBe(1)
    expect(fakeGh.state.prMerged).toBe(true)
    expect(fakeGh.state.prMergeSha).toMatch(/^[0-9a-f]{40}$/)
    expect(fakeGh.state.deletedBranches).toHaveLength(1)
    expect(fakeGh.state.issueState).toBe('closed')
    expect(fakeGh.state.issueStateReason).toBe('completed')
    expect(fakeGh.state.issueComments.some((comment) => comment.body.includes('已自动合并'))).toBe(
      true,
    )

    const taskAfter = await asRole('keel_control', (c) =>
      c.query<{ status: string; handoff: { merge_gate?: { merge_sha?: string } } | null }>(
        'SELECT status, handoff FROM managed_ticket_task WHERE repo_id=$1',
        [repoId],
      ),
    )
    expect(['MERGED', 'DONE']).toContain(taskAfter.rows[0]?.status)
    expect(taskAfter.rows[0]?.handoff?.merge_gate?.merge_sha).toBe(fakeGh.state.prMergeSha)

    const wf = await asRole('keel_control', (c) =>
      c.query<{ status: string }>('SELECT status FROM managed_workflow WHERE repo_id=$1', [repoId]),
    )
    expect(wf.rows[0]?.status).toBe('DONE')

    const reworkEvents = await asRole('keel_control', (c) =>
      c.query<{ type: string }>(
        "SELECT type FROM managed_ticket_event WHERE type = 'ManagedCiReworkRequested'",
      ),
    )
    expect(reworkEvents.rows.length).toBeGreaterThanOrEqual(1)
  })

  it('红线路径自动降级：改动 .github/workflows/ci.yml 后门禁通过仍停在 WAITING_HUMAN 且不调用 merge_pr', async () => {
    const base = await mkdtemp(join(tmpdir(), 'keel-zt-2-'))
    tempDirs.push(base)

    const fakeGh = await startFakeGitHub({
      issueNumber: 102,
      issueTitle: '红线工作流修改',
      issueLabels: ['keel'],
      checkMode: 'success',
    })
    closeFns.push(fakeGh.close)

    const { localMirror, packagePath, pushGateway } = await initFixtureRepos(base, fakeGh.state)
    const repoId = randomUUID()
    await seedManagedRepo({
      repoId,
      localMirror,
      packagePath,
      protectedPaths: ['.github/workflows/**', 'migrations/**'],
    })
    const recordedPolicy = await recordDelegationPolicy(zeroTouchMergePolicy(repoId))
    if (!recordedPolicy.ok) throw new Error(recordedPolicy.error.detail)

    const signals = new FakeSignals()
    const provider = new GitHubProvider({ apiRoot: fakeGh.url, token: 'test-token' })
    const worker = createScriptedWorker({
      editFiles: async (workspace) => {
        await writeFile(
          join(workspace, '.github', 'workflows', 'ci.yml'),
          'name: CI\non: pull_request\n# redline change\n',
        )
        return 'chore: touch redline workflow file'
      },
    })

    const running = serveMain([...SERVICE_FAST_ARGS], {
      acquireLock: makeFakeLockAcquire(),
      signals,
      worker,
      infer: async () => ({
        ok: false as const,
        error: makeError('NOT_FOUND', 'unused'),
        usage: ZERO_USAGE,
      }),
      push: pushGateway,
      provider,
    })
    let stopped = false
    const stopService = async () => {
      if (stopped) return
      stopped = true
      signals.emit('SIGTERM')
      await running
    }
    closeFns.push(stopService)

    await waitUntil(async () => {
      const task = await asRole('keel_control', (c) =>
        c.query<{ status: string; pending_decision_id: string | null }>(
          'SELECT status, pending_decision_id FROM managed_ticket_task WHERE repo_id=$1',
          [repoId],
        ),
      )
      return task.rows[0]?.status === 'WAITING_HUMAN' && task.rows[0]?.pending_decision_id !== null
    }, 20_000)

    await stopService()
    expect(process.exitCode).toBe(0)

    expect(fakeGh.state.mergeCalls).toBe(0)
    expect(fakeGh.state.prState).toBe('open')
    expect(fakeGh.state.prMerged).toBe(false)
    expect(fakeGh.state.issueState).toBe('open')

    const req = await asRole('keel_control', (c) =>
      c.query<{ action_category: string; status: string }>(
        'SELECT action_category, status FROM managed_decision_request WHERE repo_id=$1 ORDER BY created_at DESC LIMIT 1',
        [repoId],
      ),
    )
    expect(req.rows[0]).toEqual({
      action_category: 'merge_pr.redline',
      status: 'WAITING_HUMAN',
    })
  })

  it('天问 E2 自主接纳与记忆自动发布：memory 将陈旧 DRAFT 升为 ACTIVE 后，天问基于委托策略自主放行并闭环合并', async () => {
    const base = await mkdtemp(join(tmpdir(), 'keel-zt-3-'))
    tempDirs.push(base)

    const fakeGh = await startFakeGitHub({
      issueNumber: 103,
      issueTitle: '天问 E2 与自动记忆发布',
      issueLabels: ['keel'],
      checkMode: 'success',
    })
    closeFns.push(fakeGh.close)

    const { localMirror, packagePath, pushGateway } = await initFixtureRepos(base, fakeGh.state)
    const repoId = randomUUID()
    await seedManagedRepo({
      repoId,
      localMirror,
      packagePath,
      protectedPaths: ['.github/workflows/**'],
    })

    const decisionRes = await recordProjectDecision({
      schema_version: '1.0',
      id: randomUUID(),
      project_id: repoId,
      decision_key: 'project.coding_style',
      version: 1,
      statement: '项目统一保持简洁风格。',
      selected_option_id: 'option-1',
      options: [
        { id: 'option-1', text: '简洁' },
        { id: 'option-2', text: '详细' },
      ],
      scope: {
        decision_kinds: ['preference'],
        actions: ['write_file'],
        resource_selectors: ['src/*'],
        environments: ['local'],
        reversibilities: ['reversible'],
      },
      source_type: 'owner_confirmed',
      source_ref: 'owner-e2e',
      created_by: 'owner-e2e',
      valid_from: PAST,
      created_at: PAST,
    })
    if (!decisionRes.ok) throw new Error(decisionRes.error.detail)

    // 先创建一个未发布的 DRAFT 摘要（active_summary_id 仍为空），交由 serveMain 中的 memory 组件自动发布
    const initialDraft = await createProjectMemorySummary({
      project_id: repoId,
      generated_by: 'test-seed-draft',
      now: PAST,
    })
    if (!initialDraft.ok) throw new Error(initialDraft.error.detail)
    const stateBefore = await getProjectMemoryState(repoId)
    expect(stateBefore.ok && stateBefore.value.active_summary_id === null).toBe(true)

    const docDelegationPolicy = zeroTouchMergePolicy(repoId, [
      {
        id: 'docs-style-preference',
        decision_kinds: ['preference'],
        actions: ['write_file'],
        resource_selectors: ['docs/*'],
        environments: ['local'],
        reversibility: 'reversible',
        impact_limits: {
          environments: ['local'],
          reversibilities: ['reversible'],
          max_affected_resources: 2,
        },
        budget_limits: {},
        required_evidence: ['observed_facts'],
        required_checks: [],
        default_option_id: 'option-1',
        mode: 'delegated',
      },
    ])
    const recordedPolicy = await recordDelegationPolicy(docDelegationPolicy)
    if (!recordedPolicy.ok) throw new Error(recordedPolicy.error.detail)

    const decide: ManagedTicketDecisionRunner = async (input) => {
      const factsRaw = input.context.sections.find((s) => s.id === 'facts')?.content
      const facts = factsRaw
        ? (JSON.parse(factsRaw) as {
            observed_facts?: Array<{ ref: string }>
          })
        : {}
      const observedRefs = (facts.observed_facts ?? []).slice(0, 1).map((fact) => fact.ref)
      return {
        ok: true as const,
        value: {
          usage: ZERO_USAGE,
          output: {
            recommendation: 'answer',
            answer_option_id: 'option-1',
            rationale:
              '依据已发布项目记忆、前置阶段观测事实及委托策略 docs-style-preference（E2）自动选用简洁模板',
            basis_refs: [
              {
                kind: 'delegation_policy' as const,
                id: docDelegationPolicy.id,
                version: docDelegationPolicy.version,
              },
            ],
            observed_fact_refs: observedRefs,
            assumptions: [],
            alternatives: [],
            unresolved_conflicts: [],
            missing_authority: [],
          },
        },
      }
    }

    const worker = createScriptedWorker({
      failFirstReview: true,
      blockExecuteForDecisionOnce: async (round) => {
        if (round < 1) return false
        const memState = await getProjectMemoryState(repoId)
        return memState.ok && memState.value.active_summary_id !== null
      },
      editFiles: async (workspace, round) => {
        if (round === 1) {
          await writeFile(join(workspace, 'src', 'index.ts'), 'export const version = 2\n')
          return 'feat: prepare baseline change'
        }
        await writeFile(join(workspace, 'docs', 'guide.md'), '# Guide\nConcise mode applied\n')
        return 'docs: apply concise template'
      },
      decide,
    })

    const signals = new FakeSignals()
    const provider = new GitHubProvider({ apiRoot: fakeGh.url, token: 'test-token' })
    const running = serveMain([...SERVICE_FAST_ARGS], {
      acquireLock: makeFakeLockAcquire(),
      signals,
      worker,
      infer: async () => ({
        ok: false as const,
        error: makeError('NOT_FOUND', 'unused'),
        usage: ZERO_USAGE,
      }),
      push: pushGateway,
      provider,
    })
    let stopped = false
    const stopService = async () => {
      if (stopped) return
      stopped = true
      signals.emit('SIGTERM')
      await running
    }
    closeFns.push(stopService)

    await waitUntil(
      async () => {
        const done = await asRole('keel_control', (c) =>
          c.query<{ status: string }>('SELECT status FROM managed_ticket_task WHERE repo_id=$1', [
            repoId,
          ]),
        )
        return (
          (done.rows[0]?.status === 'MERGED' || done.rows[0]?.status === 'DONE') &&
          fakeGh.state.issueState === 'closed'
        )
      },
      20_000,
      () => dumpRepoState(repoId, fakeGh.state),
    )

    await stopService()
    expect(process.exitCode).toBe(0)

    const memAfter = await getProjectMemoryState(repoId)
    expect(memAfter.ok).toBe(true)
    if (memAfter.ok) {
      expect(memAfter.value.active_summary_id).not.toBeNull()
      expect(memAfter.value.active_summary_version).toBeGreaterThanOrEqual(1)
    }

    const resolution = await asRole('keel_control', (c) =>
      c.query<{ disposition: string; evidence_grade: string }>(
        "SELECT disposition, evidence_grade FROM managed_decision_resolution WHERE disposition='delegated' ORDER BY resolved_at DESC LIMIT 1",
      ),
    )
    expect(resolution.rows[0]).toEqual({
      disposition: 'delegated',
      evidence_grade: 'E2',
    })
    expect(fakeGh.state.mergeCalls).toBe(1)
  })

  it('委托策略撤销竞争保护：merge_pr 入队后撤销策略，动作网关阻断合并且 0 次调用 PUT .../merge', async () => {
    const base = await mkdtemp(join(tmpdir(), 'keel-zt-4-'))
    tempDirs.push(base)

    const fakeGh = await startFakeGitHub({
      issueNumber: 104,
      issueTitle: '策略撤销竞争测试',
      issueLabels: ['keel'],
      checkMode: 'in_progress',
    })
    closeFns.push(fakeGh.close)

    const { localMirror, packagePath, pushGateway } = await initFixtureRepos(base, fakeGh.state)
    const repoId = randomUUID()
    await seedManagedRepo({
      repoId,
      localMirror,
      packagePath,
      protectedPaths: ['.github/workflows/**'],
    })
    const policy = zeroTouchMergePolicy(repoId)
    const recordedPolicy = await recordDelegationPolicy(policy)
    if (!recordedPolicy.ok) throw new Error(recordedPolicy.error.detail)

    const provider = new GitHubProvider({ apiRoot: fakeGh.url, token: 'test-token' })
    const worker = createScriptedWorker({
      editFiles: async (workspace) => {
        await writeFile(join(workspace, 'src', 'index.ts'), 'export const version = 99\n')
        return 'feat: change pending check'
      },
    })

    // 阶段 1：运行至 PR 已创建且进入 CHECKING（CI 故意保持 in_progress），随后优雅停机
    const signalsPhase1 = new FakeSignals()
    const phase1 = serveMain([...SERVICE_FAST_ARGS], {
      acquireLock: makeFakeLockAcquire(),
      signals: signalsPhase1,
      worker,
      infer: async () => ({
        ok: false as const,
        error: makeError('NOT_FOUND', 'unused'),
        usage: ZERO_USAGE,
      }),
      push: pushGateway,
      provider,
    })
    let stoppedPhase1 = false
    const stopPhase1 = async () => {
      if (stoppedPhase1) return
      stoppedPhase1 = true
      signalsPhase1.emit('SIGTERM')
      await phase1
    }
    closeFns.push(stopPhase1)

    await waitUntil(async () => {
      const target = await asRole('keel_control', (c) =>
        c.query<{ status: string }>(
          'SELECT status FROM managed_check_target WHERE repo_id=$1 LIMIT 1',
          [repoId],
        ),
      )
      return fakeGh.state.prNumber === 71 && target.rows[0]?.status === 'CHECKING'
    }, 20_000)

    await stopPhase1()

    // 阶段 2：将检查置绿并入队 merge_pr（PENDING），立刻在真实合并前撤销委托策略
    fakeGh.state.checkMode = 'success'
    const checkTick = await runCheckGatewayOnce({ checks: provider, pollIntervalMs: 25 })
    expect(checkTick.ok).toBe(true)

    const pendingMerge = await asRole('keel_control', (c) =>
      c.query<{ id: string; status: string }>(
        `SELECT o.id, o.status
         FROM managed_action_outbox o
         JOIN managed_action_intent i ON i.id = o.action_intent_id
         WHERE i.repo_id=$1 AND i.action='merge_pr'`,
        [repoId],
      ),
    )
    expect(pendingMerge.rows[0]?.status).toBe('PENDING')

    const revoked = await revokeDelegationPolicy(
      policy.id,
      'owner-e2e',
      '人工紧急撤销自动合并授权',
      new Date().toISOString(),
    )
    expect(revoked.ok).toBe(true)

    // 阶段 3：重启 serveMain，动作网关重新校验策略后必须阻断该 merge_pr，绝不打合并接口
    const signalsPhase2 = new FakeSignals()
    const phase2 = serveMain(['--no-ingress', ...SERVICE_FAST_ARGS.slice(2)], {
      acquireLock: makeFakeLockAcquire(),
      signals: signalsPhase2,
      worker,
      infer: async () => ({
        ok: false as const,
        error: makeError('NOT_FOUND', 'unused'),
        usage: ZERO_USAGE,
      }),
      push: pushGateway,
      provider,
    })
    let stoppedPhase2 = false
    const stopPhase2 = async () => {
      if (stoppedPhase2) return
      stoppedPhase2 = true
      signalsPhase2.emit('SIGTERM')
      await phase2
    }
    closeFns.push(stopPhase2)

    await waitUntil(async () => {
      const outbox = await asRole('keel_control', (c) =>
        c.query<{ status: string }>(
          `SELECT o.status
           FROM managed_action_outbox o
           JOIN managed_action_intent i ON i.id = o.action_intent_id
           WHERE i.repo_id=$1 AND i.action='merge_pr'`,
          [repoId],
        ),
      )
      return outbox.rows[0]?.status === 'BLOCKED'
    }, 15_000)

    await stopPhase2()
    expect(process.exitCode).toBe(0)

    expect(fakeGh.state.mergeCalls).toBe(0)
    expect(fakeGh.state.prMerged).toBe(false)
    expect(fakeGh.state.prState).toBe('open')
    expect(fakeGh.state.issueState).toBe('open')

    const taskAfter = await asRole('keel_control', (c) =>
      c.query<{ status: string }>('SELECT status FROM managed_ticket_task WHERE repo_id=$1', [
        repoId,
      ]),
    )
    expect(taskAfter.rows[0]?.status).not.toBe('MERGED')
    expect(taskAfter.rows[0]?.status).not.toBe('DONE')
  })
})
