import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ok, type Result } from '../contracts/errors.js'
import { fixtureRoutePackage } from '../control/managed/route-test-utils.js'
import { asOwner, closePool } from '../fact/db.js'
import type { IssueList } from '../fact/github-provider.js'
import { scanOnce } from '../ingress/poller.js'
import { migrateRepo, migrateRepoMain } from './migrate-repo.js'
import { buildPollerRuntime, loadGithubRepos } from './poller.js'
import { registerRepoMain } from './register-repo.js'

vi.setConfig({ testTimeout: 30_000 })

const run = promisify(execFile)
const NOW = '2026-12-04T09:00:00.000Z'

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

describe('R7（#250）· keel migrate-repo 平滑迁移与在途处置', () => {
  beforeEach(async () => {
    await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
    process.exitCode = undefined
  })

  afterAll(async () => {
    process.exitCode = undefined
    await closePool()
  })

  it('校验 --dry-run 零写入、缺失 --confirm 拒绝、非法 route 包及缺失 local_path 拒绝', async () => {
    const base = await mkdtemp(join(tmpdir(), 'keel-migrate-dry-'))
    try {
      const localRepo = join(base, 'app')
      const remoteUrl = 'https://github.com/acme/legacy-app'
      await run('git', ['init', '-b', 'main', localRepo])
      await git(localRepo, 'config', 'user.name', 'Keel Test')
      await git(localRepo, 'config', 'user.email', 'keel@example.test')
      await writeFile(join(localRepo, 'README.md'), '# legacy\n')
      await git(localRepo, 'add', '-A')
      await git(localRepo, 'commit', '-m', 'init')
      await git(localRepo, 'remote', 'add', 'origin', remoteUrl)

      await registerRepoMain([remoteUrl, '--local-path', localRepo, '--ingress-engine', 'legacy'])
      const repoId = (await asOwner((c) => c.query<{ id: string }>('SELECT id FROM repo LIMIT 1')))
        .rows[0]?.id
      expect(repoId).toBeDefined()
      if (repoId === undefined) return

      const legacyTaskId = randomUUID()
      await asOwner((c) =>
        c.query(
          `INSERT INTO task(id, status, control_mode, title, repo_id, base_branch, work_branch)
           VALUES ($1, 'S-DEVELOPING', 'auto', 'legacy in flight', $2, 'main', 'ai/legacy-1')`,
          [legacyTaskId, repoId],
        ),
      )

      const branchOnlyPkgPath = join(base, 'branch-route.json')
      await writeFile(
        branchOnlyPkgPath,
        JSON.stringify(fixtureRoutePackage({ completionTarget: 'branch_ready' })),
      )
      const invalidRoute = await migrateRepo({
        repo: repoId,
        routePackagePath: branchOnlyPkgPath,
        dryRun: true,
      })
      expect(invalidRoute.ok).toBe(false)

      const mergedPkgPath = join(base, 'merged-route.json')
      await writeFile(
        mergedPkgPath,
        JSON.stringify(fixtureRoutePackage({ completionTarget: 'merged' })),
      )

      const logs: string[] = []
      const origLog = console.log
      console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '))
      try {
        await migrateRepoMain([remoteUrl, '--route-package', mergedPkgPath, '--dry-run', '--json'])
      } finally {
        console.log = origLog
      }
      expect(process.exitCode).toBeUndefined()
      const dryPayload = JSON.parse(logs.join('\n')) as {
        applied: boolean
        previousEngine: string
        targetEngine: string
        inFlightTasks: { id: string }[]
      }
      expect(dryPayload.applied).toBe(false)
      expect(dryPayload.previousEngine).toBe('legacy')
      expect(dryPayload.targetEngine).toBe('managed')
      expect(dryPayload.inFlightTasks.map((t) => t.id)).toEqual([legacyTaskId])

      // 未传 --dry-run 且未传 --confirm 必须失败，不能静默写库
      const origErr = console.error
      console.error = () => undefined
      try {
        await migrateRepoMain([repoId, '--route-package', mergedPkgPath])
      } finally {
        console.error = origErr
      }
      expect(process.exitCode).toBe(1)

      const stillLegacy = await asOwner((c) =>
        c.query<{ ingress_engine: string }>('SELECT ingress_engine FROM repo WHERE id = $1', [
          repoId,
        ]),
      )
      expect(stillLegacy.rows[0]?.ingress_engine).toBe('legacy')

      process.exitCode = undefined
      await registerRepoMain(['https://github.com/acme/no-local.git', '--ingress-engine', 'legacy'])
      const missingLocal = await migrateRepo({
        repo: 'https://github.com/acme/no-local.git',
        routePackagePath: mergedPkgPath,
        dryRun: true,
      })
      expect(missingLocal.ok).toBe(false)
      if (!missingLocal.ok) {
        expect(missingLocal.error.kind).toBe('WORKSPACE_ERROR')
      }
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  it('--in-flight drain 迁移后新 Issue 走 managed，旧在途任务保持原状等待收尾', async () => {
    const base = await mkdtemp(join(tmpdir(), 'keel-migrate-drain-'))
    try {
      const localRepo = join(base, 'app')
      const remoteUrl = 'https://github.com/acme/drain-app'
      await run('git', ['init', '-b', 'main', localRepo])
      await git(localRepo, 'config', 'user.name', 'Keel Test')
      await git(localRepo, 'config', 'user.email', 'keel@example.test')
      await writeFile(join(localRepo, 'README.md'), '# drain\n')
      await git(localRepo, 'add', '-A')
      await git(localRepo, 'commit', '-m', 'init')
      await git(localRepo, 'remote', 'add', 'origin', remoteUrl)

      await registerRepoMain([remoteUrl, '--local-path', localRepo, '--ingress-engine', 'legacy'])
      const repoId = (await asOwner((c) => c.query<{ id: string }>('SELECT id FROM repo LIMIT 1')))
        .rows[0]?.id as string

      const legacyTaskId = randomUUID()
      const fbId = randomUUID()
      await asOwner(async (c) => {
        await c.query(
          `INSERT INTO task(id, status, control_mode, title, repo_id, base_branch, work_branch)
           VALUES ($1, 'S-PR_OPEN', 'auto', 'old pr', $2, 'main', 'ai/old-pr')`,
          [legacyTaskId, repoId],
        )
        await c.query(
          `INSERT INTO feedback(id, source, external_ref, body) VALUES ($1, 'github', 'acme/drain-app#1', 'old issue')`,
          [fbId],
        )
        await c.query('INSERT INTO task_feedback(task_id, feedback_id) VALUES ($1, $2)', [
          legacyTaskId,
          fbId,
        ])
      })

      const routePkgPath = join(base, 'pr-ready.json')
      await writeFile(
        routePkgPath,
        JSON.stringify(fixtureRoutePackage({ completionTarget: 'pr_ready' })),
      )

      const res = await migrateRepo({
        repo: repoId,
        routePackagePath: routePkgPath,
        inFlight: 'drain',
        confirm: true,
        now: NOW,
      })
      expect(res.ok).toBe(true)
      if (!res.ok) return
      expect(res.value.applied).toBe(true)
      expect(res.value.drainedTaskIds).toEqual([legacyTaskId])
      expect(res.value.cancelledTaskIds).toEqual([])
      expect(res.value.routePackagePath).toBe(await realpath(routePkgPath))

      const repos = await loadGithubRepos()
      expect(repos[0]?.ingress_engine).toBe('managed')

      // poller 下一轮扫描新 Issue #2：走 managed 分派，而旧 legacy PR #1 继续留给 listPrOpenTasks drain
      const runtime = await buildPollerRuntime({
        ci: 'passed',
        harness: 'omp',
        log: () => undefined,
        deps: {
          listRepos: loadGithubRepos,
          listIssues: async (): Promise<Result<IssueList>> =>
            ok({
              issues: [
                {
                  number: 2,
                  title: '新需求走 managed',
                  state: 'open',
                  isPullRequest: false,
                  labels: ['keel'],
                },
              ],
              truncated: false,
            }),
        },
      })
      const scanned = await scanOnce(runtime.deps)
      expect(scanned.drives).toHaveLength(2)
      expect(scanned.drives.some((d) => d.input.managed?.issueNumber === 2)).toBe(true)
      expect(scanned.drives.some((d) => d.externalRef === 'acme/drain-app#1')).toBe(true)
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  it('--in-flight cancel 安全取消未绑 PR 的在途 legacy 任务，并保留已绑 PR 的任务', async () => {
    const base = await mkdtemp(join(tmpdir(), 'keel-migrate-cancel-'))
    try {
      const localRepo = join(base, 'app')
      const remoteUrl = 'https://github.com/acme/cancel-app'
      await run('git', ['init', '-b', 'main', localRepo])
      await git(localRepo, 'config', 'user.name', 'Keel Test')
      await git(localRepo, 'config', 'user.email', 'keel@example.test')
      await writeFile(join(localRepo, 'README.md'), '# cancel\n')
      await git(localRepo, 'add', '-A')
      await git(localRepo, 'commit', '-m', 'init')
      await git(localRepo, 'remote', 'add', 'origin', remoteUrl)

      await registerRepoMain([remoteUrl, '--ingress-engine', 'legacy'])
      const repoId = (await asOwner((c) => c.query<{ id: string }>('SELECT id FROM repo LIMIT 1')))
        .rows[0]?.id as string

      const nonPrTaskId = randomUUID()
      const prTaskId = randomUUID()
      await asOwner(async (c) => {
        await c.query(
          `INSERT INTO task(id, status, control_mode, title, repo_id, base_branch, work_branch)
           VALUES
             ($1, 'S-DEVELOPING', 'auto', 'no pr yet', $3, 'main', 'ai/no-pr'),
             ($2, 'S-PR_OPEN', 'auto', 'has open pr', $3, 'main', 'ai/has-pr')`,
          [nonPrTaskId, prTaskId, repoId],
        )
        await c.query(
          `INSERT INTO event(task_id, type, payload, occurred_at)
           VALUES ($1, 'SideEffectApplied', '{"kind":"CreatePullRequest","pr_number":9}'::jsonb, $2)`,
          [prTaskId, NOW],
        )
      })

      const routePkgPath = join(base, 'merged.json')
      await writeFile(
        routePkgPath,
        JSON.stringify(fixtureRoutePackage({ completionTarget: 'merged' })),
      )

      const migrated = await migrateRepo({
        repo: remoteUrl,
        routePackagePath: routePkgPath,
        localPath: localRepo,
        inFlight: 'cancel',
        confirm: true,
        now: NOW,
      })
      expect(migrated.ok).toBe(true)
      if (!migrated.ok) return
      expect(migrated.value.cancelledTaskIds).toEqual([nonPrTaskId])
      expect(migrated.value.preservedPrTaskIds).toEqual([prTaskId])

      const states = await asOwner((c) =>
        c.query<{ id: string; status: string }>('SELECT id, status FROM task ORDER BY id'),
      )
      const byId = new Map(states.rows.map((r) => [r.id, r.status]))
      expect(byId.get(nonPrTaskId)).toBe('S-ABANDONED')
      expect(byId.get(prTaskId)).toBe('S-PR_OPEN')
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })
})
