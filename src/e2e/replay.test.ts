import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, expect, it, onTestFinished } from 'vitest'
import { ok, type Result } from '../contracts/errors.js'
import type { ManagedTicketStageRunner } from '../contracts/managed.js'
import type { ProjectVerificationRunner } from '../contracts/project-verification.js'
import { ZERO_USAGE } from '../contracts/types.js'
import { runActionGatewayOnce } from '../control/managed/action-gateway.js'
import { runCheckGatewayOnce } from '../control/managed/check-gateway.js'
import {
  answerCheckReobservation,
  requestCheckReobservation,
} from '../control/managed/check-recovery.js'
import { listCheckEvidence } from '../control/managed/check-store.js'
import { recordDelegationPolicy } from '../control/managed/decision-store.js'
import { listManagedTicketStages } from '../control/managed/ticket-store.js'
import { diffDigest } from '../control/managed/ticket-workspace.js'
import {
  commitManagedWorkflowPlan,
  createManagedWorkflow,
  getManagedWorkflowProjection,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from '../control/managed/workflow-runtime.js'
import { asOwner, closePool } from '../fact/db.js'
import { GitCliPushGateway } from '../fact/git-push.js'
import { GitHubProvider } from '../fact/github-provider.js'
import type { ManagedTicketStageResult, RepoVerificationContract } from '../generated/managed.js'
import { listenTestServer } from '../test-support/http-server.js'
import {
  fixtureReviewEvidence,
  fixtureRoutePackage,
  fixtureRoutePlan,
} from '../test-support/route-test-utils.js'

const repoUrl = 'https://github.example.test/acme/replay'
const apiRepo = '/api/v3/repos/acme/replay'
const prNumber = 7
const prUrl = `${repoUrl}/pull/${prNumber}`
const runId = 42
const suiteId = 11
const now = '2026-08-23T13:00:00Z'
const token = 'replay-fixture-token'

function check(headSha: string, id: number, conclusion: 'failure' | 'success' | null) {
  return {
    id,
    name: 'verify',
    head_sha: headSha,
    status: conclusion === null ? 'in_progress' : 'completed',
    conclusion,
    app: { id: 17, slug: 'github-actions' },
    check_suite: { id: suiteId },
  }
}

type Check = ReturnType<typeof check>
type StatusFault = 401 | 429 | 'disconnect'
type CommitStatus = { id: number; context: string; state: 'success' | 'failure' }

async function githubFixture(headSha: string, branch: string) {
  const pr = { headSha, mergeSha: null as string | null }
  const checks = new Map<string, Check[]>()
  const statuses = new Map<string, CommitStatus[]>()
  const statusFaults: StatusFault[] = []
  const statusReads: string[] = []
  const unexpectedRequests: string[] = []
  let moveHeadOnStatus: string | undefined
  let posts = 0
  let disconnectRerun = false
  let actions: { attempt: number; current: Check } | undefined
  const actionsPath = `${apiRepo}/actions/runs`
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture.test')
    const path = url.pathname
    const reply = (body: unknown, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      unexpectedRequests.push(`${req.method} ${path} 缺少夹具鉴权`)
      return reply({}, 401)
    }
    if (
      req.method === 'GET' &&
      path === `${apiRepo}/pulls` &&
      url.searchParams.get('head') === `acme:${branch}`
    ) {
      return reply([
        {
          number: prNumber,
          html_url: prUrl,
          state: pr.mergeSha === null ? 'open' : 'closed',
          merged_at: pr.mergeSha === null ? null : now,
          head: { ref: branch, sha: pr.headSha, repo: { full_name: 'acme/replay' } },
          base: { ref: 'main' },
        },
      ])
    }
    if (req.method === 'GET' && path === `${apiRepo}/pulls/${prNumber}`) {
      return reply({
        number: prNumber,
        html_url: prUrl,
        state: pr.mergeSha === null ? 'open' : 'closed',
        merged: pr.mergeSha !== null,
        merged_at: pr.mergeSha === null ? null : now,
        closed_at: pr.mergeSha === null ? null : now,
        merge_commit_sha: pr.mergeSha,
        head: { sha: pr.headSha, ref: branch },
        base: { ref: 'main' },
      })
    }

    const commit = path.slice(`${apiRepo}/commits/`.length)
    const [sha, endpoint] = commit.split('/')
    if (req.method === 'GET' && path.startsWith(`${apiRepo}/commits/`) && sha !== undefined) {
      if (endpoint === 'check-runs') {
        const all = checks.get(sha) ?? []
        const visible = url.searchParams.get('filter') === 'all' ? all : all.slice(-1)
        return reply({ total_count: visible.length, check_runs: visible })
      }
      if (endpoint === 'status' || endpoint === 'statuses') {
        statusReads.push(sha)
        if (moveHeadOnStatus !== undefined) {
          pr.headSha = moveHeadOnStatus
          moveHeadOnStatus = undefined
        }
        const fault = statusFaults.shift()
        if (fault === 'disconnect') return req.socket.destroy()
        if (fault !== undefined) return reply({}, fault)
        const posted = statuses.get(sha) ?? []
        if (endpoint === 'statuses') return reply(posted)
        return reply({
          sha,
          total_count: posted.length,
          state: posted.length === 0 ? 'pending' : 'success',
          statuses: posted,
        })
      }
    }

    if (actions !== undefined) {
      const { current, attempt } = actions
      const workflow = {
        id: runId,
        head_sha: current.head_sha,
        check_suite_id: suiteId,
        run_attempt: attempt,
        status: current.status,
        conclusion: current.conclusion,
        event: 'pull_request',
        pull_requests: [{ number: prNumber, head: { sha: current.head_sha } }],
      }
      const job = {
        name: current.name,
        head_sha: current.head_sha,
        check_run_url: `${repoUrl}/check-runs/${current.id}`,
        run_id: runId,
        run_attempt: attempt,
        status: current.status,
        conclusion: current.conclusion,
        steps: [{ name: 'Run Vitest', conclusion: current.conclusion }],
      }
      if (req.method === 'GET' && path === actionsPath) {
        const runs = url.searchParams.get('head_sha') === current.head_sha ? [workflow] : []
        return reply({ total_count: runs.length, workflow_runs: runs })
      }
      if (req.method === 'GET' && path === `${actionsPath}/${runId}`) return reply(workflow)
      if (
        req.method === 'GET' &&
        (path === `${actionsPath}/${runId}/jobs` ||
          path === `${actionsPath}/${runId}/attempts/${attempt}/jobs`)
      ) {
        return reply({ total_count: 1, jobs: [job] })
      }
      if (req.method === 'POST' && path === `${actionsPath}/${runId}/rerun-failed-jobs`) {
        posts++
        if (disconnectRerun) return req.socket.destroy()
        return reply({}, 201)
      }
    }
    if (req.method === 'GET' && path === actionsPath)
      return reply({ total_count: 0, workflow_runs: [] })

    unexpectedRequests.push(`${req.method} ${url.pathname}${url.search}`)
    return reply({}, 404)
  })
  const http = await listenTestServer(server)
  onTestFinished(async () => {
    await http.close()
    expect(unexpectedRequests).toEqual([])
  })
  return {
    provider: new GitHubProvider({
      token,
      apiRoot: `${http.baseUrl}/api/v3`,
      fetchFn: http.fetch,
    }),
    pr,
    checks,
    statuses,
    statusFaults,
    statusReads,
    rerunPosts: () => posts,
    disconnectOnRerun: () => {
      disconnectRerun = true
    },
    raceHeadTo: (sha: string) => {
      moveHeadOnStatus = sha
    },
    publishActions: (attempt: number, current: Check, history: Check[] = []) => {
      actions = { attempt, current }
      checks.set(current.head_sha, [...history, current])
    },
  }
}

function temporaryReplayRoot() {
  const root = mkdtempSync(join(tmpdir(), 'keel-replay-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function gitAt(cwd: string, args: string[]) {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Keel Replay',
      '-c',
      'user.email=replay@example.test',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.hooksPath=/dev/null',
      ...args,
    ],
    {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
      },
    },
  ).trim()
}

function requireOk<Value>(result: Result<Value>): Value {
  if (!result.ok) throw new Error(`${result.error.kind}: ${result.error.detail}`)
  return result.value
}

afterAll(closePool)

const runMixedTicket: ManagedTicketStageRunner = async (input) => {
  const root = input.workspace_path
  const success = (
    output: Omit<ManagedTicketStageResult, 'schema_version' | 'status' | 'summary'>,
  ): Awaited<ReturnType<ManagedTicketStageRunner>> => ({
    ok: true,
    value: {
      output: { ...output, schema_version: '1.0', status: 'completed', summary: '混合栈回放' },
      usage: ZERO_USAGE,
    },
  })
  if (input.stage === 'execute') {
    writeFileSync(join(root, 'src/frontend.ts'), 'export const label = "updated"\n')
    writeFileSync(join(root, 'src/backend.py'), 'limit = 2\n')
    gitAt(root, ['add', 'src'])
    gitAt(root, ['commit', '-m', 'update frontend and backend'])
    const commit = gitAt(root, ['rev-parse', 'HEAD'])
    return success({ stage: 'execute', commit, worktree_head: commit })
  }
  const head = gitAt(root, ['rev-parse', 'HEAD'])
  if (input.stage === 'verify') throw new Error('固定的项目检查不应派发 Harness verify')
  if (input.stage === 'review') {
    const digest = requireOk(await diffDigest(root, input.baseline_commit, head))
    return success({
      stage: 'review',
      obligation_verifications: fixtureReviewEvidence(input.context),
      review: { reviewed_commit: head, diff_digest: digest, findings: [] },
    })
  }
  return success({
    stage: 'land',
    land: {
      branch: gitAt(root, ['branch', '--show-current']),
      commit: head,
      action_intent: {
        kind: 'push_and_pr',
        remote: 'origin',
        pr_title: '混合栈回放',
        pr_body: '验证双栈 required checks',
      },
    },
  })
}

it.each([false, true])(
  'managed 双栈验证与远端重观测绑定同一提交（遗漏本地后端证据=%s）',
  { timeout: 30_000 },
  async (omitBackend) => {
    await asOwner((client) =>
      client.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'),
    )
    const root = temporaryReplayRoot()
    const source = join(root, 'source')
    const remote = join(root, 'remote.git')
    mkdirSync(join(source, 'src'), { recursive: true })
    gitAt(root, ['init', '--bare', '-b', 'main', remote])
    gitAt(source, ['init', '-b', 'main'])
    writeFileSync(join(source, 'src/frontend.ts'), 'export const label = "initial"\n')
    writeFileSync(join(source, 'src/backend.py'), 'limit = 1\n')
    writeFileSync(join(source, 'AGENTS.md'), 'node -e "throw new Error(\'untrusted rule\')"\n')
    gitAt(source, ['add', 'src', 'AGENTS.md'])
    gitAt(source, ['commit', '-m', 'seed mixed repository'])

    const contract: RepoVerificationContract = {
      version: '1',
      checks: [
        {
          id: 'frontend-guard',
          kind: 'local',
          argv: [
            process.execPath,
            '-e',
            'if (!require("node:fs").readFileSync("src/frontend.ts","utf8").includes("updated")) process.exit(1); console.log("frontend verified")',
          ],
          paths: ['src'],
        },
        {
          id: 'backend-guard',
          kind: 'local',
          argv: [
            'python3',
            '-I',
            '-B',
            '-c',
            'import runpy; assert runpy.run_path("src/backend.py")["limit"] == 2; print("backend verified")',
          ],
          paths: ['src'],
        },
        { id: 'backend-ci', kind: 'remote', name: 'backend/tests', paths: ['src'] },
      ],
    }
    const repoId = randomUUID()
    await asOwner((client) =>
      client.query(
        `INSERT INTO repo (id,provider,remote_url,default_branch,local_path,verification_contract)
       VALUES ($1,'github',$2,'main',$3,$4)`,
        [repoId, repoUrl, source, JSON.stringify(contract)],
      ),
    )
    const approved = '2026-08-22T00:00:00Z'
    requireOk(
      await recordDelegationPolicy({
        schema_version: '1.0',
        id: randomUUID(),
        policy_id: 'replay-mixed-checks',
        version: 1,
        project_id: repoId,
        approved_by_owner: 'fixture-owner',
        approved_at: approved,
        valid_from: approved,
        created_at: approved,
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
            required_checks: ['frontend/build'],
            mode: 'delegated',
          },
        ],
      }),
    )
    const packagePath = join(root, 'route-package.json')
    writeFileSync(packagePath, JSON.stringify(fixtureRoutePackage()))
    const workflowId = requireOk(
      await createManagedWorkflow(repoId, packagePath, '混合栈回放', {
        scopePaths: ['src'],
        worktreeRoot: join(root, 'worktrees'),
      }),
    )
    requireOk(await commitManagedWorkflowPlan(workflowId, fixtureRoutePlan('S', 1)))

    const verifiedLocally: string[] = []
    const verifyProject: ProjectVerificationRunner = async ({ workspace, checks }) => {
      expect(checks.map(({ id }) => id)).toEqual(['frontend-guard', 'backend-guard'])
      const local = contract.checks.filter((check) => check.kind === 'local')
      expect(checks.map(({ argv }) => argv)).toEqual(local.map(({ argv }) => argv))
      return ok(
        checks.slice(0, omitBackend ? 1 : checks.length).map(({ id, argv }) => {
          const [program, ...args] = argv
          if (program === undefined) throw new Error(`项目验证缺少可执行文件：${id}`)
          const output = execFileSync(program, args, {
            cwd: workspace,
            encoding: 'utf8',
            env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
            stdio: ['ignore', 'pipe', 'pipe'],
          })
          verifiedLocally.push(id)
          return { id, argv, exit_code: 0, output_excerpt: output.trim() }
        }),
      )
    }
    let remoteFacts: ManagedWorkflowWorker['pullRequests']
    const worker: ManagedWorkflowWorker = {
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
      run: runMixedTicket,
      verifyProject,
    }
    const tick = async () =>
      requireOk(
        await tickManagedWorkflow(
          remoteFacts === undefined ? worker : { ...worker, pullRequests: remoteFacts },
          workflowId,
        ),
      )
    const projection = async () => requireOk(await getManagedWorkflowProjection(workflowId))
    for (let count = 0; count < 8; count += 1) {
      const result = await tick()
      if (result?.status === 'WAITING_GATEWAY' || result?.status === 'PAUSED' || result === null)
        break
    }
    const waiting = await projection()
    const ticketId = waiting.nodes[0]?.ticket_task_id
    if (!ticketId) throw new Error('混合栈 ticket 未创建')
    const stages = await listManagedTicketStages(ticketId)
    if (omitBackend) {
      expect(verifiedLocally).toEqual(['frontend-guard'])
      expect(stages.find(({ stage }) => stage === 'verify')?.status).toBe('FAILED')
      expect(stages.some(({ stage }) => stage === 'land')).toBe(false)
      expect(waiting.evidence.some(({ stage }) => stage === 'archive')).toBe(false)
      expect(gitAt(remote, ['for-each-ref', 'refs/heads'])).toBe('')
      return
    }
    expect(
      waiting.workflow.status,
      waiting.nodes[0]?.last_error ?? waiting.workflow.last_error ?? undefined,
    ).toBe('WAITING_GATEWAY')
    const node = waiting.nodes[0]
    if (node?.worktree_path == null || node.ticket_task_id === null)
      throw new Error('混合栈 ticket 未绑定工作区')
    const branch = gitAt(node.worktree_path, ['branch', '--show-current'])
    const headSha = gitAt(node.worktree_path, ['rev-parse', 'HEAD'])
    const baseline = gitAt(source, ['rev-parse', 'HEAD'])
    const http = await githubFixture(headSha, branch)
    remoteFacts = http.provider
    expect(verifiedLocally).toEqual(['frontend-guard', 'backend-guard'])
    expect(stages.find(({ stage }) => stage === 'verify')).toMatchObject({
      status: 'SUCCEEDED',
      input_commit: headSha,
      evidence: {
        project_verification: {
          required_check_ids: ['frontend-guard', 'backend-guard', 'backend-ci'],
          local: [
            { id: 'frontend-guard', exit_code: 0 },
            { id: 'backend-guard', exit_code: 0 },
          ],
        },
      },
    })
    const push = new GitCliPushGateway(null)
    const remoteUrl = pathToFileURL(remote).href
    const actionAt = new Date(Date.now() + 1_000).toISOString()
    const action = requireOk(
      await runActionGatewayOnce({
        now: () => actionAt,
        push: {
          push: (input) => push.push({ ...input, remoteUrl }),
          inspect: (input) => push.inspect({ ...input, remoteUrl }),
        },
        pullRequests: http.provider,
      }),
    )
    expect(action).toMatchObject({ status: 'SUCCEEDED', prNumber })
    expect(gitAt(remote, ['rev-parse', `refs/heads/${branch}`])).toBe(headSha)

    const frontend = { id: 1, context: 'frontend/build', state: 'success' } satisfies CommitStatus
    const backend = { id: 2, context: 'backend/tests', state: 'success' } satisfies CommitStatus
    http.statuses.set(baseline, [backend])
    http.statuses.set(headSha, [frontend])
    const observe = async (offset: number) =>
      requireOk(
        await runCheckGatewayOnce({
          checks: http.provider,
          now: () => new Date(Date.parse(actionAt) + offset).toISOString(),
          pollIntervalMs: 1,
        }),
      )
    expect(await observe(1)).toMatchObject({ status: 'CHECKING', headSha, prNumber })
    await tick()
    expect((await projection()).evidence.some(({ stage }) => stage === 'archive')).toBe(false)
    const waitingChecks = await listCheckEvidence({ taskId: node.ticket_task_id })
    expect(waitingChecks[0]?.observations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          check_name: 'backend/tests',
          conclusion: 'missing',
          head_sha: headSha,
        }),
      ]),
    )

    http.statuses.set(headSha, [frontend, { ...backend, state: 'failure' }])
    expect(await observe(2)).toMatchObject({ status: 'FAILED', headSha, prNumber })
    expect(await tick()).toMatchObject({ status: 'PAUSED' })
    const targetId = waitingChecks[0]?.target.id
    if (!targetId) throw new Error('混合栈回放未建立远端检查目标')
    const recoveryAt = new Date(Date.parse(actionAt) + 3).toISOString()
    const recovery = requireOk(await requestCheckReobservation(targetId, recoveryAt))
    const approval = {
      targetId,
      requestId: recovery.id,
      revision: recovery.revision,
      optionId: 'option-1',
    } as const
    expect(await answerCheckReobservation(approval, http.provider, () => recoveryAt)).toMatchObject(
      { ok: true, value: { status: 'CHECKING' } },
    )
    expect(await answerCheckReobservation(approval, http.provider, () => recoveryAt)).toMatchObject(
      { ok: false, error: { kind: 'CONFLICT' } },
    )
    http.statuses.set(headSha, [frontend, { ...backend, id: 3 }])
    const ready = await observe(5_000)
    expect(ready).toMatchObject({
      status: 'READY',
      headSha,
      prNumber,
      evidenceDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    expect(await tick()).toMatchObject({ status: 'DONE' })
    const archived = await projection()
    expect(archived.nodes).toMatchObject([{ status: 'ARCHIVED', output_commit: headSha }])
    expect(archived.evidence.filter(({ stage }) => stage === 'archive')).toMatchObject([
      {
        status: 'VALID',
        input_commit: headSha,
        result: { head_sha: headSha, ticket_status: 'PR_READY' },
        evidence: { pr: { evidence_digest: ready?.evidenceDigest } },
      },
    ])
    expect(new Set(http.statusReads)).toEqual(new Set([headSha]))
    expect(
      (await listManagedTicketStages(ticketId)).filter(({ stage }) => stage === 'execute'),
    ).toHaveLength(1)
  },
)
