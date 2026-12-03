import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ok } from '../contracts/errors.js'
import { fixtureRoutePackage } from '../control/managed/route-test-utils.js'
import { asOwner, asRole, closePool } from '../fact/db.js'
import type { IssueInfo } from '../fact/github-provider.js'
import type { RepoRow } from '../ingress/poller.js'
import {
  findManagedIssueWorkflowStatus,
  managedIngressPreflight,
  runManagedIssue,
} from './managed-ingress.js'
import { loadGithubRepos } from './poller.js'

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

  async function seedFixture(
    options: {
      readonly completionTarget?: 'pr_ready' | 'branch_ready'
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
      expect(res).toEqual(ok({ routePackagePath: f.envPkg, scopePaths: ['*'] }))
    })

    it('repo.route_package_path 与环境变量同时存在时以 repo 配置优先', async () => {
      const f = await seedFixture()
      const res = await managedIngressPreflight(f.row, {
        KEEL_JSTACK_ROUTE_PACKAGE: f.envPkg,
      })
      expect(res).toEqual(ok({ routePackagePath: f.routePkg, scopePaths: ['*'] }))
    })

    it('拒绝 completion_target=branch_ready 的 route 包', async () => {
      const f = await seedFixture({ completionTarget: 'branch_ready' })
      const res = await managedIngressPreflight(f.row, {})
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.kind).toBe('SCHEMA_VIOLATION')
    })

    it('default_scope_paths 为空默认全仓通配，配置后按配置传递', async () => {
      const fDefault = await seedFixture({ defaultScopePaths: null })
      expect(await managedIngressPreflight(fDefault.row, {})).toEqual(
        ok({ routePackagePath: fDefault.routePkg, scopePaths: ['*'] }),
      )

      const fCustom = await seedFixture({ defaultScopePaths: ['src'] })
      expect(await managedIngressPreflight(fCustom.row, {})).toEqual(
        ok({ routePackagePath: fCustom.routePkg, scopePaths: ['src'] }),
      )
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
        }>(
          'SELECT external_issue, baseline_source, completion_target, request FROM managed_workflow WHERE repo_id=$1',
          [f.repoId],
        ),
      )
      expect(rows.rows).toHaveLength(1)
      expect(rows.rows[0]).toMatchObject({
        external_issue: 'acme/demo#7',
        baseline_source: 'remote_mirror',
        completion_target: 'pr_ready',
      })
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
})
