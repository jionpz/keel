/**
 * Zero-Touch Merge + 红线降级真实 GitHub 验收（T6 / #235）。
 *
 * 使用真实 `serveMain`、真实 `GitHubProvider`、真实 `GitCliPushGateway` 与
 * 真实远程仓库（默认 `jionpz/keel-demo-app`），验证两条端到端路径：
 *   1. 正常改动（新增无害 `test/keel-zero-touch-*.test.mjs`）：
 *      真 Issue → remote_mirror → 执行 → 本地真 `npm test` → 独立 review →
 *      开真实 PR → 等真实 GitHub Actions `test` 变绿 → 受控 squash 合并 →
 *      删除远程分支 → 自动评论并关闭 Issue（state_reason=completed）。
 *   2. 红线改动（给 `.github/workflows/ci.yml` 追加注释）：
 *      真 PR 且真实 GitHub Actions `test` 变绿后，因命中红线路径自动降级
 *      `WAITING_HUMAN`（`merge_pr.redline`），保持 PR 开放未合并并由 `finally` 清理。
 *
 * 运行方式：
 *   export KEEL_GITHUB_TOKEN="$(gh auth token)"
 *   export KEEL_TEST_REMOTE_REPO="https://github.com/jionpz/keel-demo-app.git"
 *   pnpm run test:acceptance -- src/acceptance/zero-touch-merge.acceptance.test.ts
 */

import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { serveMain } from '../cli/service.js'
import { makeError } from '../contracts/errors.js'
import { ZERO_USAGE } from '../contracts/types.js'
import { recordDelegationPolicy } from '../control/managed/decision-store.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../control/managed/route-test-utils.js'
import { diffDigest } from '../control/managed/ticket-workspace.js'
import type { ManagedWorkflowWorker } from '../control/managed/workflow-runtime.js'
import type { ServiceSignalSource } from '../control/service/runtime.js'
import { CLAUDE_TOOL_INVENTORY_2_1_314 } from '../execution/adapters/claude-code.js'
import { asOwner, asRole, closePool } from '../fact/db.js'
import { GitCliPushGateway } from '../fact/git-push.js'
import { readTokenFromEnv } from '../fact/github-auth.js'
import { GitHubProvider, ownerRepo } from '../fact/github-provider.js'
import type { ResidentLock, ResidentRole } from '../fact/resident-lock.js'
import type { DelegationPolicyVersion, JstackRoutePackage } from '../generated/managed.js'
import { sha256Text } from '../shared/canonical-json.js'

function gh(args: readonly string[]): string {
  const t = readTokenFromEnv()
  const env = t === undefined ? process.env : { ...process.env, GH_TOKEN: t, GITHUB_TOKEN: t }
  return execFileSync('gh', [...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  })
}

async function preflightGitHub(remoteUrl: string, ghToken: string): Promise<void> {
  const slug = ownerRepo(remoteUrl)
  const headers = {
    Authorization: `Bearer ${ghToken}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  const repoRes = await fetch(`https://api.github.com/repos/${slug}`, { headers })
  await repoRes.text()
  if (repoRes.status !== 200) {
    throw new Error(`token 读不到 ${slug}（GET /repos → HTTP ${repoRes.status}）`)
  }
  const prRes = await fetch(`https://api.github.com/repos/${slug}/pulls`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: '[keel-preflight] permission probe',
      head: `ai/keel-preflight-${randomUUID().slice(0, 8)}`,
      base: 'main',
    }),
  })
  await prRes.text()
  if (prRes.status !== 422) {
    throw new Error(`PR 写权限探针返回非预期状态（POST /pulls → HTTP ${prRes.status}）`)
  }
}

const run = promisify(execFile)
const token = readTokenFromEnv()
const remote = process.env.KEEL_TEST_REMOTE_REPO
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
  timeoutMs: number,
  describeTimeout?: () => Promise<string>,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  const detail = describeTimeout === undefined ? '' : `\n${await describeTimeout()}`
  throw new Error(`真实 GitHub 验收等待超时 (${timeoutMs}ms)${detail}`)
}

async function dumpAcceptanceState(repoId: string): Promise<string> {
  return asRole('keel_control', async (c) => {
    const task = await c.query(
      'SELECT id, status, current_stage, attempts, last_error, pending_decision_id FROM managed_ticket_task WHERE repo_id=$1',
      [repoId],
    )
    const wf = await c.query('SELECT status, last_error FROM managed_workflow WHERE repo_id=$1', [
      repoId,
    ])
    const target = await c.query(
      'SELECT status, pr_number, pr_url, head_sha, failure_kind, last_error FROM managed_check_target WHERE repo_id=$1',
      [repoId],
    )
    const outbox = await c.query(
      'SELECT i.action, o.status, o.last_error FROM managed_action_outbox o JOIN managed_action_intent i ON i.id=o.action_intent_id WHERE i.repo_id=$1',
      [repoId],
    )
    return JSON.stringify({
      task: task.rows,
      wf: wf.rows,
      target: target.rows,
      outbox: outbox.rows,
    })
  })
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

async function createTempLabelAndIssue(opts: {
  readonly slug: string
  readonly remoteUrl: string
  readonly label: string
  readonly title: string
  readonly body: string
  readonly provider: GitHubProvider
}): Promise<{ readonly number: number; readonly url: string }> {
  try {
    gh([
      'label',
      'create',
      opts.label,
      '--repo',
      opts.slug,
      '--description',
      'Keel 零干预合并真实验收临时标签',
      '--color',
      '0e8a16',
    ])
  } catch {
    // 标签可能已存在
  }
  const out = gh([
    'issue',
    'create',
    '--repo',
    opts.slug,
    '--title',
    opts.title,
    '--body',
    opts.body,
    '--label',
    opts.label,
  ])
  const url = out
    .trim()
    .split('\n')
    .map((line: string) => line.trim())
    .filter((line: string) => line.startsWith('https://'))
    .at(-1)
  if (url === undefined) {
    throw new Error(`gh issue create 未返回 URL: ${out}`)
  }
  const number = Number(url.split('/').at(-1))
  await waitUntil(async () => {
    const info = await opts.provider.getIssue(opts.remoteUrl, number)
    return info.ok && info.value.labels.includes(opts.label)
  }, 20_000)
  return { number, url }
}

function realZeroTouchPolicy(projectId: string, remoteUrl: string): DelegationPolicyVersion {
  return {
    schema_version: '1.0',
    id: randomUUID(),
    policy_id: 'zero-touch-real-acceptance',
    version: 1,
    project_id: projectId,
    approved_by_owner: 'owner-acceptance',
    approved_at: PAST,
    valid_from: PAST,
    created_at: PAST,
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
          reversibilities: ['partially_reversible'],
          max_affected_resources: 4,
        },
        budget_limits: { max_attempts: 3 },
        required_evidence: ['diff', 'verify', 'review', 'checks'],
        required_checks: ['test'],
        mode: 'delegated',
      },
    ],
  } as unknown as DelegationPolicyVersion
}

function createRealAcceptanceWorker(opts: {
  readonly scopePaths: readonly string[]
  readonly prTitle: string
  readonly prBody: string
  readonly editWorkspace: (workspacePath: string) => Promise<string>
}): ManagedWorkflowWorker {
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
      await git(input.workspace_path, 'config', 'user.name', 'Keel Acceptance')
      await git(input.workspace_path, 'config', 'user.email', 'keel-acceptance@invalid')
      await git(input.workspace_path, 'config', 'commit.gpgsign', 'false')

      if (input.stage === 'execute') {
        const message = await opts.editWorkspace(input.workspace_path)
        await git(input.workspace_path, 'add', '-A')
        await git(input.workspace_path, 'commit', '-m', message)
        const sha = await git(input.workspace_path, 'rev-parse', 'HEAD')
        return {
          ok: true as const,
          value: {
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0' as const,
              stage: 'execute' as const,
              status: 'completed' as const,
              summary: `committed ${sha.slice(0, 8)}`,
              commit: sha,
            },
          },
        }
      }

      if (input.stage === 'verify') {
        const testRun = await run('npm', ['test'], {
          cwd: input.workspace_path,
          encoding: 'utf8',
          timeout: 60_000,
        })
        const combined = `${testRun.stdout}\n${testRun.stderr}`.trim()
        return {
          ok: true as const,
          value: {
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0' as const,
              stage: 'verify' as const,
              status: 'completed' as const,
              summary: 'local npm test passed',
              worktree_head: input.input_commit,
              checks: [
                {
                  command: 'npm test',
                  exit_code: 0,
                  passed: true,
                  output_digest: sha256Text(combined),
                  output_excerpt: combined.slice(0, 400),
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
            usage: ZERO_USAGE,
            output: {
              schema_version: '1.0' as const,
              stage: 'review' as const,
              status: 'completed' as const,
              summary: 'independent review passed with zero findings',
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
                pr_title: opts.prTitle,
                pr_body: opts.prBody,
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
    plan: async () => ({
      ok: true as const,
      value: {
        usage: ZERO_USAGE,
        output: {
          ...fixtureRoutePlan('XS', 1),
          tickets: [
            {
              key: 'ticket-1',
              ticket_id: 'JT-ZT-REAL-1',
              title: opts.prTitle,
              size: 'XS',
              depends_on: [],
              scope_paths: [...opts.scopePaths] as [string, ...string[]],
              acceptance: ['npm test passes', 'GitHub Actions test passes'],
            },
          ],
        },
      },
    }),
  }
}

async function prepareAcceptanceRepo(opts: {
  readonly remoteUrl: string
  readonly label: string
}): Promise<{
  readonly base: string
  readonly repoId: string
  readonly slug: string
}> {
  const parsed = ownerRepo(opts.remoteUrl)
  if (!parsed.ok) throw new Error(parsed.error.detail)
  const slug = parsed.value

  const base = await mkdtemp(join(tmpdir(), 'keel-zt-acc-'))
  const localRepo = join(base, 'local-repo')
  const keelHome = join(base, 'keel-home')
  const routePackagePath = join(base, 'merged-route-package.json')
  await mkdir(keelHome, { recursive: true })
  await run('git', ['clone', '--branch', 'main', opts.remoteUrl, localRepo], { encoding: 'utf8' })
  await git(localRepo, 'config', 'user.name', 'Keel Acceptance')
  await git(localRepo, 'config', 'user.email', 'keel-acceptance@invalid')
  await git(localRepo, 'config', 'commit.gpgsign', 'false')

  vi.stubEnv('KEEL_HOME', keelHome)
  await writeFile(
    routePackagePath,
    JSON.stringify(
      fixtureRoutePackage({
        completionTarget: 'merged',
        capabilityMode: 'needs-only',
      }) as unknown as JstackRoutePackage,
    ),
  )

  const repoId = randomUUID()
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(
         id, provider, remote_url, default_branch, local_path,
         route_package_path, ingress_engine, issue_label, issue_writeback,
         merge_method, delete_branch_on_merge, protected_paths, max_auto_merge_files
       ) VALUES($1, 'github', $2, 'main', $3, $4, 'managed', $5, 'comment_and_close', 'squash', true, $6, 20)`,
      [
        repoId,
        opts.remoteUrl,
        localRepo,
        routePackagePath,
        opts.label,
        JSON.stringify(['.github/workflows/**', 'migrations/**', 'package.json']),
      ],
    ),
  )
  const policy = await recordDelegationPolicy(realZeroTouchPolicy(repoId, opts.remoteUrl))
  if (!policy.ok) throw new Error(policy.error.detail)

  return { base, repoId, slug }
}

const cleanupQueue: Array<() => Promise<void> | void> = []

beforeEach(async () => {
  if (token === undefined) {
    throw new Error('缺少 KEEL_GITHUB_TOKEN / GITHUB_TOKEN，请先 export KEEL_GITHUB_TOKEN')
  }
  if (remote === undefined || remote.trim() === '') {
    throw new Error(
      '缺少 KEEL_TEST_REMOTE_REPO，例如 export KEEL_TEST_REMOTE_REPO=https://github.com/jionpz/keel-demo-app.git',
    )
  }
  await preflightGitHub(remote, token)
  process.exitCode = 0
  await asOwner((c) =>
    c.query('TRUNCATE repo, managed_package, feedback, worker_health RESTART IDENTITY CASCADE'),
  )
})

afterEach(async () => {
  vi.unstubAllEnvs()
  process.exitCode = 0
  for (const fn of cleanupQueue.splice(0).reverse()) {
    await fn()
  }
})

afterAll(closePool)

describe('Zero-Touch Merge + 红线降级真实 GitHub 验收', () => {
  it('场景 1（正常单）：真 Issue -> 真实 PR -> 真实 Actions 变绿 -> 自动 squash 合并 + 删分支 + 自动关闭 Issue', {
    timeout: 300_000,
  }, async () => {
    if (token === undefined || remote === undefined) throw new Error('missing acceptance env')
    const startedAt = Date.now()
    const stamp = new Date()
      .toISOString()
      .replace(/[^0-9]/g, '')
      .slice(0, 14)
    const label = `keel-zt-ok-${stamp}`
    const { base, repoId, slug } = await prepareAcceptanceRepo({ remoteUrl: remote, label })
    cleanupQueue.push(() => rm(base, { recursive: true, force: true }))

    const provider = new GitHubProvider({ token })
    const issue = await createTempLabelAndIssue({
      slug,
      remoteUrl: remote,
      label,
      title: `[keel-zt-acc] 正常零干预交付 ${stamp}`,
      body: `真实零干预合并验收探针 ${stamp}：新增 test/keel-zero-touch-${stamp}.test.mjs 并等待真实 CI 变绿后自动合并。`,
      provider,
    })
    cleanupQueue.push(() => {
      try {
        gh(['label', 'delete', label, '--repo', slug, '--yes'])
      } catch {
        /* ignore */
      }
    })

    let createdPrNumber: number | null = null
    let createdHeadBranch: string | null = null
    try {
      const signals = new FakeSignals()
      const worker = createRealAcceptanceWorker({
        scopePaths: ['test'],
        prTitle: `test(keel): zero-touch acceptance probe ${stamp}`,
        prBody: `Ref #${issue.number}\n\nAutomated zero-touch merge acceptance probe (${stamp}).`,
        editWorkspace: async (workspace) => {
          await mkdir(join(workspace, 'test'), { recursive: true })
          await writeFile(
            join(workspace, 'test', `keel-zero-touch-${stamp}.test.mjs`),
            [
              "import { describe, it } from 'node:test'",
              "import assert from 'node:assert/strict'",
              `describe('keel zero-touch acceptance ${stamp}', () => {`,
              "  it('passes smoke assertion', () => {",
              '    assert.equal(1 + 1, 2)',
              '  })',
              '})',
              '',
            ].join('\n'),
          )
          return `test: zero-touch acceptance probe ${stamp}`
        },
      })

      const running = serveMain(
        [
          '--ingress-interval',
          '1500',
          '--managed-interval',
          '500',
          '--outbox-interval',
          '1000',
          '--checks-interval',
          '2000',
          '--memory-interval',
          '10000',
        ],
        {
          acquireLock: makeFakeLockAcquire(),
          signals,
          worker,
          infer: async () => ({
            ok: false as const,
            error: makeError('NOT_FOUND', 'unused in scripted acceptance worker'),
            usage: ZERO_USAGE,
          }),
          push: new GitCliPushGateway(),
          provider,
        },
      )
      let stopped = false
      const stopService = async () => {
        if (stopped) return
        stopped = true
        signals.emit('SIGTERM')
        await running
      }
      cleanupQueue.push(stopService)

      await waitUntil(
        async () => {
          const target = await asRole('keel_control', (c) =>
            c.query<{ pr_number: number | null; head_branch: string | null }>(
              'SELECT pr_number, head_branch FROM managed_check_target WHERE repo_id=$1 ORDER BY updated_at DESC LIMIT 1',
              [repoId],
            ),
          )
          if (target.rows[0]?.pr_number != null) {
            createdPrNumber = target.rows[0].pr_number
            createdHeadBranch = target.rows[0].head_branch
          }
          const task = await asRole('keel_control', (c) =>
            c.query<{ status: string }>(
              'SELECT status FROM managed_ticket_task WHERE repo_id=$1 LIMIT 1',
              [repoId],
            ),
          )
          const delivered = await asRole('keel_control', (c) =>
            c.query<{ ok: boolean }>(
              `SELECT EXISTS (
                 SELECT 1 FROM issue_delivery
                 WHERE repo_id=$1 AND event_name='merged' AND delivered_at IS NOT NULL
               ) AS ok`,
              [repoId],
            ),
          )
          const remoteIssue = await provider.getIssue(remote, issue.number)
          return (
            (task.rows[0]?.status === 'MERGED' || task.rows[0]?.status === 'DONE') &&
            delivered.rows[0]?.ok === true &&
            remoteIssue.ok &&
            remoteIssue.value.state === 'closed'
          )
        },
        240_000,
        () => dumpAcceptanceState(repoId),
      )

      await stopService()
      expect(process.exitCode).toBe(0)

      const taskRow = await asRole('keel_control', (c) =>
        c.query<{
          status: string
          handoff: {
            merge_gate?: {
              pr_number?: number
              pr_url?: string
              merge_sha?: string
              branch_deleted?: boolean
            }
          } | null
        }>('SELECT status, handoff FROM managed_ticket_task WHERE repo_id=$1 LIMIT 1', [repoId]),
      )
      const mergeGate = taskRow.rows[0]?.handoff?.merge_gate
      expect(mergeGate?.pr_number).toBeTypeOf('number')
      const prNum = mergeGate?.pr_number ?? createdPrNumber
      expect(prNum).not.toBeNull()
      if (prNum === null) return

      // 直接用 gh api 回核真实 GitHub PR、check-runs、分支与 Issue 状态
      const prJson = JSON.parse(gh(['api', `/repos/${slug}/pulls/${prNum}`])) as {
        html_url: string
        state: string
        merged: boolean
        merge_commit_sha: string | null
        head: { sha: string; ref: string }
      }
      expect(prJson.merged).toBe(true)
      expect(prJson.state).toBe('closed')
      expect(prJson.merge_commit_sha).toMatch(/^[0-9a-f]{40}$/)

      const checksJson = JSON.parse(
        gh(['api', `/repos/${slug}/commits/${prJson.head.sha}/check-runs`]),
      ) as {
        check_runs: Array<{ name: string; status: string; conclusion: string | null }>
      }
      const testCheck = checksJson.check_runs.find((c) => c.name === 'test')
      expect(testCheck?.status).toBe('completed')
      expect(testCheck?.conclusion).toBe('success')

      let remoteBranchPresent = true
      try {
        gh(['api', `/repos/${slug}/git/ref/heads/${encodeURIComponent(prJson.head.ref)}`])
      } catch {
        remoteBranchPresent = false
      }
      expect(remoteBranchPresent).toBe(false)

      const issueJson = JSON.parse(gh(['api', `/repos/${slug}/issues/${issue.number}`])) as {
        state: string
        state_reason: string | null
      }
      expect(issueJson.state).toBe('closed')
      expect(issueJson.state_reason).toBe('completed')

      const commentsJson = JSON.parse(
        gh(['api', `/repos/${slug}/issues/${issue.number}/comments`]),
      ) as Array<{ body: string }>
      expect(commentsJson.some((c) => c.body.includes('已自动合并'))).toBe(true)

      console.log(
        'ZERO_TOUCH_ACCEPTANCE_SCENARIO_1:',
        JSON.stringify({
          issueUrl: issue.url,
          prUrl: prJson.html_url,
          prNumber: prNum,
          headBranch: prJson.head.ref,
          headSha: prJson.head.sha,
          mergeSha: prJson.merge_commit_sha,
          branchDeleted: !remoteBranchPresent,
          checkName: testCheck?.name,
          checkConclusion: testCheck?.conclusion,
          issueState: issueJson.state,
          issueStateReason: issueJson.state_reason,
          elapsedMs: Date.now() - startedAt,
        }),
      )
    } finally {
      try {
        const checkIssue = JSON.parse(gh(['api', `/repos/${slug}/issues/${issue.number}`])) as {
          state: string
        }
        if (checkIssue.state === 'open') {
          if (createdPrNumber !== null) {
            try {
              gh(['pr', 'close', String(createdPrNumber), '--repo', slug])
            } catch {
              /* ignore */
            }
          }
          if (createdHeadBranch !== null) {
            try {
              gh([
                'api',
                '-X',
                'DELETE',
                `/repos/${slug}/git/refs/heads/${encodeURIComponent(createdHeadBranch)}`,
              ])
            } catch {
              /* ignore */
            }
          }
          gh(['issue', 'close', String(issue.number), '--repo', slug, '--reason', 'not planned'])
        }
      } catch {
        /* ignore */
      }
    }
  })

  it('场景 2（红线单）：修改 .github/workflows/ci.yml -> 真实 Actions test 变绿 -> 自动降级 WAITING_HUMAN 且保持 PR 未合并', {
    timeout: 300_000,
  }, async () => {
    if (token === undefined || remote === undefined) throw new Error('missing acceptance env')
    const startedAt = Date.now()
    const stamp = new Date()
      .toISOString()
      .replace(/[^0-9]/g, '')
      .slice(0, 14)
    const label = `keel-zt-red-${stamp}`
    const { base, repoId, slug } = await prepareAcceptanceRepo({ remoteUrl: remote, label })
    cleanupQueue.push(() => rm(base, { recursive: true, force: true }))

    const provider = new GitHubProvider({ token })
    const issue = await createTempLabelAndIssue({
      slug,
      remoteUrl: remote,
      label,
      title: `[keel-zt-acc] 红线工作流降级探针 ${stamp}`,
      body: `红线降级真实验收探针 ${stamp}：给 .github/workflows/ci.yml 追加注释，CI 变绿后必须降级 WAITING_HUMAN。`,
      provider,
    })
    cleanupQueue.push(() => {
      try {
        gh(['label', 'delete', label, '--repo', slug, '--yes'])
      } catch {
        /* ignore */
      }
    })

    let prNumberToClean: number | null = null
    let headBranchToClean: string | null = null
    try {
      const signals = new FakeSignals()
      const worker = createRealAcceptanceWorker({
        scopePaths: ['.github'],
        prTitle: `chore(ci): redline acceptance probe ${stamp}`,
        prBody: `Ref #${issue.number}\n\nRedline path downgrade probe (${stamp}) - MUST NOT auto-merge.`,
        editWorkspace: async (workspace) => {
          const ciPath = join(workspace, '.github', 'workflows', 'ci.yml')
          const current = await readFile(ciPath, 'utf8')
          await writeFile(ciPath, `${current.trimEnd()}\n# keel redline probe ${stamp}\n`)
          return `chore(ci): redline acceptance probe ${stamp}`
        },
      })

      const running = serveMain(
        [
          '--ingress-interval',
          '1500',
          '--managed-interval',
          '500',
          '--outbox-interval',
          '1000',
          '--checks-interval',
          '2000',
          '--memory-interval',
          '10000',
        ],
        {
          acquireLock: makeFakeLockAcquire(),
          signals,
          worker,
          infer: async () => ({
            ok: false as const,
            error: makeError('NOT_FOUND', 'unused in scripted acceptance worker'),
            usage: ZERO_USAGE,
          }),
          push: new GitCliPushGateway(),
          provider,
        },
      )
      let stopped = false
      const stopService = async () => {
        if (stopped) return
        stopped = true
        signals.emit('SIGTERM')
        await running
      }
      cleanupQueue.push(stopService)

      await waitUntil(
        async () => {
          const target = await asRole('keel_control', (c) =>
            c.query<{ pr_number: number | null; head_branch: string | null }>(
              'SELECT pr_number, head_branch FROM managed_check_target WHERE repo_id=$1 ORDER BY updated_at DESC LIMIT 1',
              [repoId],
            ),
          )
          if (target.rows[0]?.pr_number != null) {
            prNumberToClean = target.rows[0].pr_number
            headBranchToClean = target.rows[0].head_branch
          }
          const task = await asRole('keel_control', (c) =>
            c.query<{ status: string; pending_decision_id: string | null }>(
              'SELECT status, pending_decision_id FROM managed_ticket_task WHERE repo_id=$1 LIMIT 1',
              [repoId],
            ),
          )
          return (
            task.rows[0]?.status === 'WAITING_HUMAN' && task.rows[0]?.pending_decision_id !== null
          )
        },
        240_000,
        () => dumpAcceptanceState(repoId),
      )

      await stopService()
      expect(process.exitCode).toBe(0)

      const reqRow = await asRole('keel_control', (c) =>
        c.query<{ action_category: string; status: string }>(
          'SELECT action_category, status FROM managed_decision_request WHERE repo_id=$1 ORDER BY created_at DESC LIMIT 1',
          [repoId],
        ),
      )
      expect(reqRow.rows[0]).toEqual({
        action_category: 'merge_pr.redline',
        status: 'WAITING_HUMAN',
      })

      expect(prNumberToClean).not.toBeNull()
      if (prNumberToClean === null) return

      const prJson = JSON.parse(gh(['api', `/repos/${slug}/pulls/${prNumberToClean}`])) as {
        html_url: string
        state: string
        merged: boolean
        head: { sha: string; ref: string }
      }
      expect(prJson.state).toBe('open')
      expect(prJson.merged).toBe(false)

      const checksJson = JSON.parse(
        gh(['api', `/repos/${slug}/commits/${prJson.head.sha}/check-runs`]),
      ) as {
        check_runs: Array<{ name: string; status: string; conclusion: string | null }>
      }
      const testCheck = checksJson.check_runs.find((c) => c.name === 'test')
      expect(testCheck?.status).toBe('completed')
      expect(testCheck?.conclusion).toBe('success')

      const issueJson = JSON.parse(gh(['api', `/repos/${slug}/issues/${issue.number}`])) as {
        state: string
      }
      expect(issueJson.state).toBe('open')

      console.log(
        'ZERO_TOUCH_ACCEPTANCE_SCENARIO_2:',
        JSON.stringify({
          issueUrl: issue.url,
          prUrl: prJson.html_url,
          prNumber: prNumberToClean,
          headBranch: prJson.head.ref,
          headSha: prJson.head.sha,
          checkName: testCheck?.name,
          checkConclusion: testCheck?.conclusion,
          prState: prJson.state,
          prMerged: prJson.merged,
          decisionActionCategory: reqRow.rows[0]?.action_category,
          issueState: issueJson.state,
          elapsedMs: Date.now() - startedAt,
        }),
      )
    } finally {
      if (prNumberToClean !== null) {
        try {
          gh(['pr', 'close', String(prNumberToClean), '--repo', slug])
        } catch {
          /* ignore */
        }
      }
      if (headBranchToClean !== null) {
        try {
          gh([
            'api',
            '-X',
            'DELETE',
            `/repos/${slug}/git/refs/heads/${encodeURIComponent(headBranchToClean)}`,
          ])
        } catch {
          /* ignore */
        }
      }
      try {
        gh(['issue', 'close', String(issue.number), '--repo', slug, '--reason', 'not planned'])
      } catch {
        /* ignore */
      }
    }
  })
})
