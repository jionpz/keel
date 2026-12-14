import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ok } from '../contracts/errors.js'
import type { PullRequestStateGateway } from '../contracts/pull-request-state.js'
import type { ManagedCheckTargetRecord } from '../control/managed/check-store.js'
import { cancelManagedWorkflow } from '../control/managed/workflow-control.js'
import { asOwner, asRole, closePool } from '../fact/db.js'
import type { IssueInfo } from '../fact/github-provider.js'
import type { RepoRow } from '../ingress/poller.js'
import { fixtureRoutePackage } from '../test-support/route-test-utils.js'
import {
  buildPollerRuntime,
  cancelManagedIssueWorkflow,
  findManagedIssueWorkflowStatus,
  findManagedRedriveCandidate,
  loadGithubRepos,
  loadIngestedManagedWorkflows,
  MANAGED_REDRIVE_CANCEL_MARKER,
  managedIngressPreflight,
  runManagedIssue,
} from './managed-ingress.js'

const run = promisify(execFile)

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

describe('managed-ingress CLI 接线与数据库集成', () => {
  const tempRoots: string[] = []

  beforeEach(async () => {
    await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    for (const root of tempRoots.splice(0)) {
      await rm(root, { recursive: true, force: true })
    }
  })

  afterAll(closePool)

  it('独立 poller 在启动预检返回缺凭据 host，尚未扫描 issue', async () => {
    const listIssues = vi.fn()
    const runtime = await buildPollerRuntime({
      harness: 'pi',
      deps: {
        listRepos: async () =>
          ['github.com', 'github.example.test'].map((host) => ({
            id: host,
            remote_url: `https://${host}/acme/widget.git`,
            default_branch: 'main',
            issue_label: 'keel',
          })),
        tokenResolver: async (host) => (host === 'github.com' ? 'test-token' : undefined),
        listIssues,
      },
    })
    expect(runtime.missingHosts).toEqual(['github.example.test'])
    expect(listIssues).not.toHaveBeenCalled()
  })

  async function seedFixture(
    options: {
      readonly completionTarget?: 'pr_ready' | 'branch_ready' | 'merged'
      readonly attachLocalPath?: boolean
      readonly routePackagePath?: string | null
      readonly defaultScopePaths?: readonly string[] | null
    } = {},
  ) {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'keel-managed-ingress-')))
    tempRoots.push(base)
    const keelHome = join(base, 'home')
    await mkdir(keelHome, { recursive: true })
    vi.stubEnv('KEEL_HOME', keelHome)

    const originBare = join(base, 'origin.git')
    const seedClone = join(base, 'seed')
    const localRepo = join(base, 'repo')

    await run('git', ['init', '--bare', '-b', 'main', originBare])
    await run('git', ['clone', originBare, seedClone])
    await git(seedClone, 'config', 'user.name', 'Keel Test')
    await git(seedClone, 'config', 'user.email', 'keel@example.test')
    await git(seedClone, 'config', 'commit.gpgsign', 'false')
    await mkdir(join(seedClone, 'src'), { recursive: true })
    await writeFile(join(seedClone, 'src', 'README.md'), '# demo\n')
    await git(seedClone, 'add', '-A')
    await git(seedClone, 'commit', '-m', 'init')
    await git(seedClone, 'push', 'origin', 'main')
    await run('git', ['clone', originBare, localRepo])

    const routePkg = join(base, 'route-package.json')
    await writeFile(
      routePkg,
      JSON.stringify(
        fixtureRoutePackage({ completionTarget: options.completionTarget ?? 'pr_ready' }),
      ),
    )

    const envPkg = join(base, 'env-route-package.json')
    await writeFile(envPkg, JSON.stringify(fixtureRoutePackage({ completionTarget: 'pr_ready' })))

    const repoId = randomUUID()
    const repoRoutePkg =
      options.routePackagePath === undefined ? routePkg : options.routePackagePath
    const localPath = options.attachLocalPath === false ? null : localRepo
    const scopes = options.defaultScopePaths ?? null

    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(
           id, provider, remote_url, default_branch, local_path,
           ingress_engine, route_package_path, default_scope_paths
         ) VALUES($1, 'github', $2, 'main', $3, 'managed', $4, $5::jsonb)`,
        [
          repoId,
          `file://${originBare}`,
          localPath,
          repoRoutePkg,
          scopes === null ? null : JSON.stringify(scopes),
        ],
      ),
    )

    const row: RepoRow = {
      id: repoId,
      remote_url: `file://${originBare}`,
      default_branch: 'main',
      issue_label: 'keel',
      ingress_engine: 'managed',
      local_path: localPath,
      route_package_path: repoRoutePkg,
      default_scope_paths: scopes,
    }
    return { base, keelHome, originBare, localRepo, routePkg, envPkg, repoId, row }
  }

  describe('managedIngressPreflight', () => {
    it('local_path 为空时返回 WORKSPACE_ERROR', async () => {
      const f = await seedFixture({ attachLocalPath: false })
      const res = await managedIngressPreflight(f.row, {})
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.kind).toBe('WORKSPACE_ERROR')
    })

    it('repo.route_package_path 与环境变量都缺失时返回 SCHEMA_VIOLATION', async () => {
      const f = await seedFixture({ routePackagePath: null })
      const res = await managedIngressPreflight(f.row, {})
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.kind).toBe('SCHEMA_VIOLATION')
    })

    it('仅设置 KEEL_JSTACK_ROUTE_PACKAGE 时回退读取环境变量并校验通过', async () => {
      const f = await seedFixture({ routePackagePath: null })
      const res = await managedIngressPreflight(f.row, {
        KEEL_JSTACK_ROUTE_PACKAGE: `  ${f.envPkg}  `,
      })
      expect(res).toEqual(
        ok({
          routePackagePath: f.envPkg,
          scopePaths: ['*'],
          worktreeRoot: expect.any(String),
        }),
      )
    })

    it('repo.route_package_path 与环境变量同时存在时以 repo 配置优先', async () => {
      const f = await seedFixture()
      const res = await managedIngressPreflight(f.row, {
        KEEL_JSTACK_ROUTE_PACKAGE: f.envPkg,
      })
      expect(res).toEqual(
        ok({
          routePackagePath: f.routePkg,
          scopePaths: ['*'],
          worktreeRoot: expect.any(String),
        }),
      )
    })

    it('拒绝 completion_target=branch_ready 的 route 包', async () => {
      const f = await seedFixture({ completionTarget: 'branch_ready' })
      const res = await managedIngressPreflight(f.row, {})
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.kind).toBe('SCHEMA_VIOLATION')
    })

    it('允许 completion_target=merged 的 route 包', async () => {
      const f = await seedFixture({ completionTarget: 'merged' })
      const res = await managedIngressPreflight(f.row, {})
      expect(res).toEqual(
        ok({
          routePackagePath: f.routePkg,
          scopePaths: ['*'],
          worktreeRoot: expect.any(String),
        }),
      )
    })

    it('default_scope_paths 为空默认全仓通配，配置后按配置传递', async () => {
      const fDefault = await seedFixture({ defaultScopePaths: null })
      expect(await managedIngressPreflight(fDefault.row, {})).toEqual(
        ok({
          routePackagePath: fDefault.routePkg,
          scopePaths: ['*'],
          worktreeRoot: expect.any(String),
        }),
      )

      const fCustom = await seedFixture({ defaultScopePaths: ['src'] })
      expect(await managedIngressPreflight(fCustom.row, {})).toEqual(
        ok({
          routePackagePath: fCustom.routePkg,
          scopePaths: ['src'],
          worktreeRoot: expect.any(String),
        }),
      )
    })

    it('未设 KEEL_HOME 且从绑定仓库工作树内启动时自动回退外部 worktreeRoot (#304)', async () => {
      const f = await seedFixture()
      const xdgState = join(f.base, 'xdg-state')
      const subDir = join(f.localRepo, 'src')
      const resDefault = await managedIngressPreflight(f.row, {}, f.localRepo)
      expect(resDefault.ok).toBe(true)
      if (resDefault.ok) {
        expect(resDefault.value.worktreeRoot).not.toContain(f.localRepo)
      }

      const res = await managedIngressPreflight(f.row, { XDG_STATE_HOME: xdgState }, subDir)
      expect(res).toEqual(
        ok({
          routePackagePath: f.routePkg,
          scopePaths: ['*'],
          worktreeRoot: join(xdgState, 'keel', 'workflows', f.repoId),
        }),
      )
      if (!res.ok) return

      const issue: IssueInfo = {
        number: 304,
        title: 'repo root serve',
        body: 'verify fallback worktreeRoot outside repo',
        labels: ['keel'],
        state: 'open',
        isPullRequest: false,
        closedAt: null,
        openBlockers: null,
      }
      const created = await runManagedIssue(
        {
          issueUrl: 'https://github.com/acme/demo/issues/304',
          repoId: f.repoId,
          label: 'keel',
          managed: {
            externalRef: 'acme/demo#304',
            issueNumber: 304,
            remoteUrl: f.row.remote_url,
            routePackagePath: res.value.routePackagePath,
            scopePaths: res.value.scopePaths,
            ...(res.value.worktreeRoot === undefined
              ? {}
              : { worktreeRoot: res.value.worktreeRoot }),
          },
        },
        { getIssue: async () => ok(issue) },
      )
      expect(created).toEqual(ok({ created: true }))

      const wfRow = (
        await asRole('keel_control', (c) =>
          c.query<{ worktree_root: string }>(
            'SELECT worktree_root FROM managed_workflow WHERE repo_id=$1',
            [f.repoId],
          ),
        )
      ).rows[0]
      expect(wfRow?.worktree_root).toBe(join(xdgState, 'keel', 'workflows', f.repoId))
    })

    it('显式设置仓库外 KEEL_HOME 时沿用该目录下 workflows/<repoId> (#304)', async () => {
      const f = await seedFixture()
      const res = await managedIngressPreflight(f.row, { KEEL_HOME: f.keelHome }, f.localRepo)
      expect(res).toEqual(
        ok({
          routePackagePath: f.routePkg,
          scopePaths: ['*'],
          worktreeRoot: join(f.keelHome, 'workflows', f.repoId),
        }),
      )
    })

    it('显式设置重叠在绑定仓库内的 KEEL_HOME 时在预检阶段拒绝并给出指引 (#304)', async () => {
      const f = await seedFixture()
      const insideKeelHome = join(f.localRepo, '.keel-nested')
      const res = await managedIngressPreflight(f.row, { KEEL_HOME: insideKeelHome }, f.localRepo)
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.error.kind).toBe('WORKSPACE_ERROR')
        expect(res.error.detail).toContain('KEEL_HOME')
        expect(res.error.detail).toContain('工作树内')
      }
    })
  })

  describe('runManagedIssue 与 findManagedIssueWorkflowStatus', () => {
    it('open issue 创建 remote_mirror/pr_ready workflow，再次调用返回 created=false 不重复建单', async () => {
      const f = await seedFixture({ defaultScopePaths: ['src'] })
      expect(await findManagedIssueWorkflowStatus(f.repoId, 'acme/demo#7')).toBeUndefined()

      const issue: IssueInfo = {
        number: 7,
        title: '自动接入测试标题',
        body: '修复示例问题正文',
        labels: ['keel'],
        state: 'open',
        isPullRequest: false,
        closedAt: null,
        openBlockers: null,
      }
      const input = {
        issueUrl: 'https://github.com/acme/demo/issues/7',
        repoId: f.repoId,
        label: 'keel',
        managed: {
          externalRef: 'acme/demo#7',
          issueNumber: 7,
          remoteUrl: f.row.remote_url,
          routePackagePath: f.routePkg,
          scopePaths: ['src'],
        },
      }

      const first = await runManagedIssue(input, { getIssue: async () => ok(issue) })
      expect(first).toEqual(ok({ created: true }))

      const rows = await asRole('keel_control', (c) =>
        c.query<{
          external_issue: string
          baseline_source: string
          completion_target: string
          request: string
          intake_issue_body_digest: string | null
        }>(
          'SELECT external_issue, baseline_source, completion_target, request, intake_issue_body_digest FROM managed_workflow WHERE repo_id=$1',
          [f.repoId],
        ),
      )
      expect(rows.rows).toHaveLength(1)
      expect(rows.rows[0]).toMatchObject({
        external_issue: 'acme/demo#7',
        baseline_source: 'remote_mirror',
        completion_target: 'pr_ready',
      })
      expect(rows.rows[0]?.intake_issue_body_digest).toMatch(/^[a-f0-9]{64}$/)
      expect(rows.rows[0]?.request).toContain('自动接入测试标题')
      expect(await findManagedIssueWorkflowStatus(f.repoId, 'acme/demo#7')).toBe('ROUTING')

      const second = await runManagedIssue(input, { getIssue: async () => ok(issue) })
      expect(second).toEqual(ok({ created: false }))
      const afterSecond = await asRole('keel_control', (c) =>
        c.query('SELECT id FROM managed_workflow WHERE repo_id=$1', [f.repoId]),
      )
      expect(afterSecond.rowCount).toBe(1)
    })

    it('getIssue 返回已关闭 issue 时不创建 workflow', async () => {
      const f = await seedFixture()
      const closedIssue: IssueInfo = {
        number: 9,
        title: '已关闭',
        body: '',
        labels: ['keel'],
        state: 'closed',
        isPullRequest: false,
        closedAt: '2026-12-03T10:00:00Z',
        openBlockers: null,
      }
      const res = await runManagedIssue(
        {
          issueUrl: 'https://github.com/acme/demo/issues/9',
          repoId: f.repoId,
          label: 'keel',
          managed: {
            externalRef: 'acme/demo#9',
            issueNumber: 9,
            remoteUrl: f.row.remote_url,
            routePackagePath: f.routePkg,
            scopePaths: ['*'],
          },
        },
        { getIssue: async () => ok(closedIssue) },
      )
      expect(res).toEqual(ok({ created: false }))
      const rows = await asRole('keel_control', (c) =>
        c.query('SELECT id FROM managed_workflow WHERE repo_id=$1', [f.repoId]),
      )
      expect(rows.rowCount).toBe(0)
    })
  })

  it('loadGithubRepos 选出 ingress_engine、local_path、route_package_path 与 default_scope_paths', async () => {
    const f = await seedFixture({ defaultScopePaths: ['src', 'docs'] })
    const repos = await loadGithubRepos()
    expect(repos).toHaveLength(1)
    expect(repos[0]).toMatchObject({
      id: f.repoId,
      ingress_engine: 'managed',
      local_path: f.localRepo,
      route_package_path: f.routePkg,
      default_scope_paths: ['src', 'docs'],
    })
  })

  describe('关闭对账与 PR 未合并重驱动', () => {
    function openIssue(number = 7): IssueInfo {
      return {
        number,
        title: `issue-${number}`,
        body: '修复示例问题',
        labels: ['keel'],
        state: 'open',
        isPullRequest: false,
        closedAt: null,
        openBlockers: null,
      }
    }

    function issueInput(f: Awaited<ReturnType<typeof seedFixture>>, number = 7) {
      return {
        issueUrl: `https://github.com/acme/demo/issues/${number}`,
        repoId: f.repoId,
        label: 'keel',
        managed: {
          externalRef: `acme/demo#${number}`,
          issueNumber: number,
          remoteUrl: f.row.remote_url,
          routePackagePath: f.routePkg,
          scopePaths: ['src'],
        },
      }
    }

    it('loadIngestedManagedWorkflows 列出活跃 workflow，取消后不再列出', async () => {
      const f = await seedFixture()
      expect(
        await runManagedIssue(issueInput(f), { getIssue: async () => ok(openIssue()) }),
      ).toEqual(ok({ created: true }))

      const list = await loadIngestedManagedWorkflows()
      expect(list).toHaveLength(1)
      expect(list[0]).toMatchObject({
        externalRef: 'acme/demo#7',
        status: 'ROUTING',
        hasBoundPr: false,
        engine: 'managed',
      })

      const wfId = list[0]?.taskId ?? ''
      await cancelManagedWorkflow(wfId, 0, 'test cancel', new Date().toISOString())
      expect(await loadIngestedManagedWorkflows()).toEqual([])
    })

    it('cancelManagedIssueWorkflow 安全取消 ROUTING workflow 并释放 claim', async () => {
      const f = await seedFixture()
      await runManagedIssue(issueInput(f), { getIssue: async () => ok(openIssue()) })
      const [task] = await loadIngestedManagedWorkflows()
      expect(task).toBeDefined()
      if (task === undefined) return

      const res = await cancelManagedIssueWorkflow(
        task,
        { state: 'closed', closedAt: '2026-12-03T12:00:00Z' },
        new Date().toISOString(),
      )
      expect(res).toEqual(
        ok({ advanced: true, transitionId: 'ManagedWorkflowCancelled', reason: null }),
      )

      const wf = await asRole('keel_control', (c) =>
        c.query<{ status: string }>('SELECT status FROM managed_workflow WHERE id=$1', [
          task.taskId,
        ]),
      )
      expect(wf.rows[0]?.status).toBe('CANCELLED')
      const claims = await asRole('keel_control', (c) =>
        c.query(`SELECT id FROM managed_issue_claim WHERE status='ACTIVE'`),
      )
      expect(claims.rowCount).toBe(0)
      expect(await findManagedIssueWorkflowStatus(f.repoId, 'acme/demo#7')).toBe('CANCELLED')
    })

    it('findManagedRedriveCandidate 按 workflow 状态、bound targets 与 PR 状态正确判定', async () => {
      const f = await seedFixture()
      await runManagedIssue(issueInput(f), { getIssue: async () => ok(openIssue()) })
      const [wfRow] = (
        await asRole('keel_control', (c) =>
          c.query<{ id: string }>('SELECT id FROM managed_workflow WHERE repo_id=$1', [f.repoId]),
        )
      ).rows
      const wfId = wfRow?.id ?? ''
      const fakeTarget: ManagedCheckTargetRecord = {
        id: randomUUID(),
        action_intent_id: randomUUID(),
        permit_id: randomUUID(),
        task_id: randomUUID(),
        project_id: f.repoId,
        repo_id: f.repoId,
        remote_url: f.row.remote_url,
        pr_number: 5,
        pr_url: 'https://github.com/acme/demo/pull/5',
        head_branch: 'ai/wf-5',
        base_branch: 'main',
        head_sha: 'a'.repeat(40),
      } as never

      const gatewayWith = (state: 'open' | 'closed', merged: boolean): PullRequestStateGateway => ({
        getPullRequest: async () =>
          ok({
            number: 5,
            url: 'https://github.com/acme/demo/pull/5',
            state,
            merged,
            mergedAt: null,
            mergeSha: null,
            closedAt: state === 'closed' ? '2026-12-03T13:00:00Z' : null,
            headSha: 'a'.repeat(40),
            headBranch: 'ai/wf-5',
            baseBranch: 'main',
          }),
      })

      await asOwner((c) =>
        c.query("UPDATE managed_workflow SET status='PAUSED' WHERE id=$1", [wfId]),
      )
      expect(
        await findManagedRedriveCandidate(f.repoId, 'acme/demo#7', {
          gateway: gatewayWith('closed', false),
          listBoundTargets: async () => [fakeTarget],
        }),
      ).toEqual({
        previousWorkflowId: wfId,
        previousStatus: 'PAUSED',
        prNumber: 5,
        prUrl: 'https://github.com/acme/demo/pull/5',
      })

      expect(
        await findManagedRedriveCandidate(f.repoId, 'acme/demo#7', {
          gateway: gatewayWith('open', false),
          listBoundTargets: async () => [fakeTarget],
        }),
      ).toBeUndefined()

      expect(
        await findManagedRedriveCandidate(f.repoId, 'acme/demo#7', {
          gateway: gatewayWith('closed', false),
          listBoundTargets: async () => [],
        }),
      ).toBeUndefined()

      await asOwner((c) =>
        c.query("UPDATE managed_workflow SET status='FAILED' WHERE id=$1", [wfId]),
      )
      expect(
        await findManagedRedriveCandidate(f.repoId, 'acme/demo#7', {
          gateway: gatewayWith('closed', false),
          listBoundTargets: async () => [fakeTarget],
        }),
      ).toBeUndefined()
    })

    it('从 PAUSED 重驱动：取消旧 workflow，新建带 PR #5 上下文的 ROUTING workflow', async () => {
      const f = await seedFixture()
      await runManagedIssue(issueInput(f), { getIssue: async () => ok(openIssue()) })
      const [firstWf] = (
        await asRole('keel_control', (c) =>
          c.query<{ id: string }>('SELECT id FROM managed_workflow WHERE repo_id=$1', [f.repoId]),
        )
      ).rows
      const firstId = firstWf?.id ?? ''
      await asOwner((c) =>
        c.query("UPDATE managed_workflow SET status='PAUSED' WHERE id=$1", [firstId]),
      )

      const base = issueInput(f)
      const res = await runManagedIssue(
        {
          ...base,
          managed: {
            ...base.managed,
            redrive: {
              previousWorkflowId: firstId,
              previousStatus: 'PAUSED',
              prNumber: 5,
              prUrl: 'https://github.com/acme/demo/pull/5',
            },
          },
        },
        { getIssue: async () => ok(openIssue()) },
      )
      expect(res).toEqual(ok({ created: true }))

      const rows = (
        await asRole('keel_control', (c) =>
          c.query<{ id: string; status: string; request: string }>(
            'SELECT id, status, request FROM managed_workflow WHERE repo_id=$1 ORDER BY created_at ASC',
            [f.repoId],
          ),
        )
      ).rows
      expect(rows).toHaveLength(2)
      expect(rows[0]).toMatchObject({ id: firstId, status: 'CANCELLED' })
      expect(rows[1]?.status).toBe('ROUTING')
      expect(rows[1]?.request).toContain('PR #5')
      const cancellation = await asRole('keel_control', (c) =>
        c.query(
          "SELECT payload FROM managed_workflow_event WHERE workflow_id=$1 AND type='ManagedWorkflowCancelled'",
          [firstId],
        ),
      )
      expect(cancellation.rows[0]?.payload).toMatchObject({ automated: true })
      expect(await findManagedIssueWorkflowStatus(f.repoId, 'acme/demo#7')).toBe('ROUTING')
    })

    it('从 DONE 重驱动：保持旧行 DONE 不变，释放旧 claim 并新建 ROUTING workflow', async () => {
      const f = await seedFixture()
      await runManagedIssue(issueInput(f), { getIssue: async () => ok(openIssue()) })
      const [firstWf] = (
        await asRole('keel_control', (c) =>
          c.query<{ id: string }>('SELECT id FROM managed_workflow WHERE repo_id=$1', [f.repoId]),
        )
      ).rows
      const firstId = firstWf?.id ?? ''
      await asOwner((c) =>
        c.query("UPDATE managed_workflow SET status='DONE' WHERE id=$1", [firstId]),
      )

      const base = issueInput(f)
      const res = await runManagedIssue(
        {
          ...base,
          managed: {
            ...base.managed,
            redrive: {
              previousWorkflowId: firstId,
              previousStatus: 'DONE',
              prNumber: 5,
              prUrl: 'https://github.com/acme/demo/pull/5',
            },
          },
        },
        { getIssue: async () => ok(openIssue()) },
      )
      expect(res).toEqual(ok({ created: true }))

      const rows = (
        await asRole('keel_control', (c) =>
          c.query<{ id: string; status: string }>(
            'SELECT id, status FROM managed_workflow WHERE repo_id=$1 ORDER BY created_at ASC',
            [f.repoId],
          ),
        )
      ).rows
      expect(rows).toHaveLength(2)
      expect(rows[0]).toMatchObject({ id: firstId, status: 'DONE' })
      expect(rows[1]?.status).toBe('ROUTING')

      const oldActiveClaims = await asRole('keel_control', (c) =>
        c.query(
          "SELECT id FROM managed_issue_claim WHERE owner_kind='managed_workflow' AND owner_id=$1 AND status='ACTIVE'",
          [firstId],
        ),
      )
      expect(oldActiveClaims.rowCount).toBe(0)
    })

    it('重驱动取消后建单中断遗留的 CANCELLED 工作流可由下轮自动续传完成，普通人工 CANCELLED 仍跳过', async () => {
      const f = await seedFixture()
      await runManagedIssue(issueInput(f), { getIssue: async () => ok(openIssue()) })
      const [firstWf] = (
        await asRole('keel_control', (c) =>
          c.query<{ id: string }>('SELECT id FROM managed_workflow WHERE repo_id=$1', [f.repoId]),
        )
      ).rows
      const firstId = firstWf?.id ?? ''
      const fakeTarget: ManagedCheckTargetRecord = {
        id: randomUUID(),
        action_intent_id: randomUUID(),
        permit_id: randomUUID(),
        task_id: randomUUID(),
        project_id: f.repoId,
        repo_id: f.repoId,
        remote_url: f.row.remote_url,
        pr_number: 5,
        pr_url: 'https://github.com/acme/demo/pull/5',
        head_branch: 'ai/wf-5',
        base_branch: 'main',
        head_sha: 'a'.repeat(40),
      } as never
      const closedUnmergedGateway: PullRequestStateGateway = {
        getPullRequest: async () =>
          ok({
            number: 5,
            url: 'https://github.com/acme/demo/pull/5',
            state: 'closed',
            merged: false,
            mergedAt: null,
            mergeSha: null,
            closedAt: '2026-12-03T13:00:00Z',
            headSha: 'a'.repeat(40),
            headBranch: 'ai/wf-5',
            baseBranch: 'main',
          }),
      }

      // 1) 普通人工 CANCELLED 不得触发重驱动
      await cancelManagedWorkflow(firstId, 0, '人工取消不再执行', '2026-12-06T00:00:00Z')
      const manualSkip = await findManagedRedriveCandidate(f.repoId, 'acme/demo#7', {
        gateway: closedUnmergedGateway,
        listBoundTargets: async () => [fakeTarget],
      })
      expect(manualSkip).toBeUndefined()

      // 2) 重驱动标志导致的 CANCELLED（例如建单前 git fetch 瞬断或崩溃）必须可被续传
      const base = issueInput(f)
      await runManagedIssue(
        {
          ...base,
          issueUrl: 'https://github.com/acme/demo/issues/8',
          managed: {
            ...base.managed,
            externalRef: 'acme/demo#8',
            issueNumber: 8,
          },
        },
        { getIssue: async () => ok({ ...openIssue(), number: 8 }) },
      )
      const [secondWf] = (
        await asRole('keel_control', (c) =>
          c.query<{ id: string }>(
            "SELECT id FROM managed_workflow WHERE repo_id=$1 AND external_issue='acme/demo#8'",
            [f.repoId],
          ),
        )
      ).rows
      const secondId = secondWf?.id ?? ''
      await cancelManagedWorkflow(
        secondId,
        0,
        `PR #5 ${MANAGED_REDRIVE_CANCEL_MARKER}`,
        '2026-12-06T00:00:00Z',
      )
      const resumedCandidate = await findManagedRedriveCandidate(f.repoId, 'acme/demo#8', {
        gateway: closedUnmergedGateway,
        listBoundTargets: async () => [fakeTarget],
      })
      expect(resumedCandidate).toMatchObject({
        previousWorkflowId: secondId,
        previousStatus: 'CANCELLED',
        prNumber: 5,
      })
      if (resumedCandidate === undefined) return

      const created = await runManagedIssue(
        {
          ...base,
          issueUrl: 'https://github.com/acme/demo/issues/8',
          managed: {
            ...base.managed,
            externalRef: 'acme/demo#8',
            issueNumber: 8,
            redrive: resumedCandidate,
          },
        },
        { getIssue: async () => ok({ ...openIssue(), number: 8 }) },
      )
      expect(created).toEqual(ok({ created: true }))
      expect(await findManagedIssueWorkflowStatus(f.repoId, 'acme/demo#8')).toBe('ROUTING')
    })

    it('#538/#556 明确 reject 终止的 workflow 即使处于 PAUSED/CANCELLED 且 PR 未合并关闭也不得被重驱动', async () => {
      const f = await seedFixture()
      await runManagedIssue(issueInput(f), { getIssue: async () => ok(openIssue()) })
      const [wfRow] = (
        await asRole('keel_control', (c) =>
          c.query<{ id: string }>('SELECT id FROM managed_workflow WHERE repo_id=$1', [f.repoId]),
        )
      ).rows
      const wfId = wfRow?.id ?? ''
      expect(wfId).not.toBe('')

      const fakeTarget: ManagedCheckTargetRecord = {
        id: randomUUID(),
        action_intent_id: randomUUID(),
        permit_id: randomUUID(),
        task_id: randomUUID(),
        project_id: f.repoId,
        repo_id: f.repoId,
        remote_url: f.row.remote_url,
        pr_number: 5,
        pr_url: 'https://github.com/acme/demo/pull/5',
        head_branch: 'ai/wf-5',
        base_branch: 'main',
        head_sha: 'a'.repeat(40),
      } as never
      const closedUnmergedGateway = {
        getPullRequest: async () =>
          ok({
            number: 5,
            url: 'https://github.com/acme/demo/pull/5',
            state: 'closed' as const,
            merged: false,
            mergedAt: null,
            mergeSha: null,
            closedAt: '2026-12-06T00:00:00Z',
            headSha: 'a'.repeat(40),
            headBranch: 'ai/wf-5',
            baseBranch: 'main',
          }),
      }

      // 1) 多节点中某一节点被 PR reject（node=CANCELLED）且另一节点 FAILED 致父 workflow 为 PAUSED：不得重驱动
      await asOwner(async (c) => {
        await c.query(
          `INSERT INTO managed_workflow_graph(workflow_id, version, plan_digest, plan, status)
           VALUES ($1, 1, $2, '{}'::jsonb, 'COMMITTED')`,
          [wfId, 'c'.repeat(64)],
        )
        await c.query(
          "UPDATE managed_workflow SET status='PAUSED', current_graph_version=1, last_error='RUN_TIMEOUT' WHERE id=$1",
          [wfId],
        )
        await c.query(
          `INSERT INTO managed_workflow_node(
             id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
             depends_on, scope_paths, acceptance, status, last_error
           ) VALUES ($1, $2, 1, 'ticket-1', 'T-1', 'n1', 'S', '[]'::jsonb, '["src"]'::jsonb, '["ok"]'::jsonb, 'CANCELLED', 'PR_REJECTED: rejected')`,
          [randomUUID(), wfId],
        )
      })
      expect(
        await findManagedRedriveCandidate(f.repoId, 'acme/demo#7', {
          gateway: closedUnmergedGateway,
          listBoundTargets: async () => [fakeTarget],
        }),
      ).toBeUndefined()

      // 2) 单节点 reject 收敛为 CANCELLED（带 PR_REJECTED）：绝不重驱动
      await asOwner((c) =>
        c.query(
          "UPDATE managed_workflow SET status='CANCELLED', last_error='PR_REJECTED: rejected' WHERE id=$1",
          [wfId],
        ),
      )
      expect(
        await findManagedRedriveCandidate(f.repoId, 'acme/demo#7', {
          gateway: closedUnmergedGateway,
          listBoundTargets: async () => [fakeTarget],
        }),
      ).toBeUndefined()
    })

    it('#565 runManagedIssue 补接参数在 ManagedWorkflowBound 与来源台账永久保留 firstEligibleAt 与 backfilled 事实', async () => {
      const f = await seedFixture({ completionTarget: 'pr_ready', attachLocalPath: true })
      const firstElig = '2026-10-01T00:00:00.000Z'
      const nowBackfill = '2026-10-02T10:00:00.000Z'
      const res = await runManagedIssue(
        {
          issueUrl: 'https://github.com/acme/demo/issues/565',
          repoId: f.repoId,
          label: 'keel',
          managed: {
            externalRef: 'acme/demo#565',
            issueNumber: 565,
            remoteUrl: f.row.remote_url,
            routePackagePath: f.routePkg,
            scopePaths: ['*'],
            worktreeRoot: join(f.keelHome, 'workflows', f.repoId),
            firstEligibleAt: firstElig,
            backfill: true,
          },
        },
        {
          getIssue: async () =>
            ok({
              number: 565,
              title: 'Backfill preservation test',
              body: 'backfill issue body',
              labels: ['keel'],
              state: 'open',
              isPullRequest: false,
              closedAt: null,
              openBlockers: 0,
            }),
          now: () => nowBackfill,
        },
      )
      expect(res).toEqual(ok({ created: true }))
      if (!res.ok) return

      const wfRow = await asRole('keel_control', (c) =>
        c.query<{ id: string }>(
          `SELECT id FROM managed_workflow WHERE repo_id = $1 AND external_issue = 'acme/demo#565'`,
          [f.repoId],
        ),
      )
      const wfId = wfRow.rows[0]?.id
      expect(wfId).toBeTruthy()

      const boundEv = await asRole('keel_control', (c) =>
        c.query<{ payload: Record<string, unknown> }>(
          `SELECT payload FROM managed_workflow_event
           WHERE workflow_id = $1 AND type = 'ManagedWorkflowBound'
           ORDER BY seq ASC LIMIT 1`,
          [wfId],
        ),
      )
      const cohort = boundEv.rows[0]?.payload?.intakeAutonomyCohort as Record<string, unknown>
      expect(cohort?.first_eligible_at).toBe(firstElig)
      expect(boundEv.rows[0]?.payload?.backfillOfMissedIntake).toBe(true)

      const ledger = await asRole('keel_control', (c) =>
        c.query<{
          disposition: string
          was_missed: boolean
          first_eligible_at: Date
          original_due_deadline_at: Date
          disposed_workflow_id: string
        }>(
          `SELECT disposition, was_missed, first_eligible_at, original_due_deadline_at, disposed_workflow_id
           FROM managed_source_issue_ledger WHERE repo_id = $1 AND issue_number = 565`,
          [f.repoId],
        ),
      )
      expect(ledger.rows[0]?.disposition).toBe('backfilled')
      expect(ledger.rows[0]?.was_missed).toBe(true)
      expect(ledger.rows[0]?.first_eligible_at.toISOString()).toBe(firstElig)
      expect(ledger.rows[0]?.original_due_deadline_at.toISOString()).toBe(
        '2026-10-02T00:00:00.000Z',
      )
      expect(ledger.rows[0]?.disposed_workflow_id).toBe(wfId)
    })
  })
})
