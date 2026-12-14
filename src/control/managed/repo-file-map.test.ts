import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import { asOwner, closePool } from '../../fact/db.js'
import { sha256Text } from '../../shared/canonical-json.js'
import { fixtureRoutePackage, fixtureRoutePlan } from '../../test-support/route-test-utils.js'
import { buildScopedRepoFileMap } from './repo-file-map.js'
import { buildTicketPackageForNode } from './route-protocol.js'
import { buildTicketContext } from './ticket-context.js'

const exec = promisify(execFile)

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
  })
  return stdout.trim()
}

afterAll(closePool)

describe('#488 作用域文件地图与工具降级批量检索提示', () => {
  it('严格按 scope_paths 过滤、保留点号目录、突破 1000 文件限制并支持确定性截断', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-file-map-'))
    try {
      await exec('git', ['init', '-b', 'main', dir])
      await git(dir, 'config', 'user.name', 'Keel')
      await git(dir, 'config', 'user.email', 'keel@example.test')

      await mkdir(join(dir, 'src', 'a'), { recursive: true })
      await mkdir(join(dir, 'src', 'b'), { recursive: true })
      await mkdir(join(dir, '.github', 'workflows'), { recursive: true })
      await mkdir(join(dir, 'secret'), { recursive: true })
      await writeFile(join(dir, 'src', 'a', '000-one.ts'), 'export const a = 1\n')
      await writeFile(join(dir, 'src', 'b', 'two.ts'), 'export const b = 2\n')
      await writeFile(join(dir, '.github', 'workflows', 'ci.yml'), 'name: ci\n')
      await writeFile(join(dir, 'secret', 'hidden.ts'), 'export const hidden = true\n')

      // 写入 > 1050 个文件验证不因旧 indexCommittedFiles 1000 上限失败
      for (let batch = 0; batch < 11; batch++) {
        const sub = join(dir, 'src', 'a', `d${batch}`)
        await mkdir(sub, { recursive: true })
        await Promise.all(
          Array.from({ length: 100 }, (_, i) =>
            writeFile(join(sub, `f-${String(i).padStart(3, '0')}.ts`), `export const x = ${i}\n`),
          ),
        )
      }

      await git(dir, 'add', '-A')
      await git(dir, 'commit', '-m', 'init')
      const head = await git(dir, 'rev-parse', 'HEAD')

      const fullScoped = await buildScopedRepoFileMap({
        worktreePath: dir,
        commit: head,
        scopePaths: ['src/a', '.github'],
        maxChars: 60_000,
      })
      expect(fullScoped).not.toBeNull()
      expect(fullScoped).toContain('.github/workflows/ci.yml')
      expect(fullScoped).toContain('src/a/000-one.ts')
      expect(fullScoped).toContain('src/a/d10/f-099.ts')
      expect(fullScoped).not.toContain('src/b/two.ts')
      expect(fullScoped).not.toContain('secret/hidden.ts')

      const scoped = await buildScopedRepoFileMap({
        worktreePath: dir,
        commit: head,
        scopePaths: ['src/a', '.github'],
      })
      expect(scoped).not.toBeNull()
      expect(scoped).toContain('.github/workflows/ci.yml')
      expect(scoped).toContain('src/a/000-one.ts')
      expect(scoped).not.toContain('src/b/two.ts')
      expect(scoped).not.toContain('secret/hidden.ts')

      const capped = await buildScopedRepoFileMap({
        worktreePath: dir,
        commit: head,
        scopePaths: ['*'],
        maxChars: 1200,
      })
      expect(capped).not.toBeNull()
      expect((capped ?? '').length).toBeLessThanOrEqual(1200)
      expect(capped).toContain('...（已截断：展示')
    } finally {
      rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it('execute 阶段注入 repository_file_map，工具降级时注入 search_batch_hint', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-ctx-map-'))
    try {
      await exec('git', ['init', '-b', 'main', dir])
      await git(dir, 'config', 'user.name', 'Keel')
      await git(dir, 'config', 'user.email', 'keel@example.test')
      await mkdir(join(dir, 'src'), { recursive: true })
      await writeFile(join(dir, 'src', 'app.ts'), 'export const ok = true\n')
      await git(dir, 'add', '-A')
      await git(dir, 'commit', '-m', 'init')
      const head = await git(dir, 'rev-parse', 'HEAD')

      const fakeClient = {
        query: async () => ({ rows: [], rowCount: 0 }),
      } as unknown as Parameters<typeof buildTicketContext>[0]
      const routePkg = fixtureRoutePackage()
      const routePlan = fixtureRoutePlan('S', 1)
      const firstTicket = routePlan.tickets[0]
      if (firstTicket === undefined) throw new Error('expected ticket in fixtureRoutePlan')
      const pkgRes = buildTicketPackageForNode(routePkg, firstTicket)
      if (!pkgRes.ok) throw new Error(pkgRes.error.detail)
      const pkg = pkgRes.value
      const ctx = await buildTicketContext(
        fakeClient,
        {
          task: {
            id: '11111111-1111-4111-8111-111111111111',
            repo_id: '22222222-2222-4222-8222-222222222222',
            package_digest: sha256Text('pkg'),
            ticket_id: 'T-488',
            ticket_title: 'file map',
            baseline_commit: head,
            worktree_path: dir,
            current_stage: 'execute',
            status: 'RUNNING',
            completion_target: 'branch_ready',
            lease_token: '33333333-3333-4333-8333-333333333333',
            lease_until: new Date(Date.now() + 60_000).toISOString(),
            attempts: 1,
            max_attempts: 5,
            rework_count: 0,
            control_generation: 1,
            pending_decision_id: null,
            pending_decision_revision: null,
            handoff: {},
            last_error: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
          token: '33333333-3333-4333-8333-333333333333',
          attempt: 1,
        },
        pkg,
        'execute',
        head,
        {
          harness: 'claude-code',
          stage: 'execute',
          profile: 'exec',
          role: 'execute',
          native_tools: ['Read', 'Edit', 'Write', 'Bash'],
          degradations: [
            {
              capability: 'grep',
              expected_native: ['Grep'],
              fallback_native: 'Bash',
              reason: 'test',
            },
          ],
          missing_optional: [],
        },
        null,
        null,
        null,
        [],
        undefined,
        undefined,
        null,
        { branch: 'ai/t-488', head, clean: true },
      )
      const mapSec = ctx.sections.find((s) => s.id === 'repository_file_map')
      expect(mapSec?.content).toContain('src/app.ts')
      const batchHint = ctx.sections.find((s) => s.id === 'search_batch_hint')
      expect(batchHint?.content).toContain('rg')
      const orientation = ctx.sections.find((s) => s.id === 'workspace_orientation')
      expect(orientation?.content).toContain('ai/t-488')
      expect(orientation?.content).toContain('无需再跑 pwd / git rev-parse / git branch')
      const factsSec = ctx.sections.find((s) => s.id === 'facts')
      expect(factsSec?.content).toContain('"worktree_branch":"ai/t-488"')
      expect(factsSec?.content).toContain('"worktree_clean":true')
      expect(Object.keys(JSON.parse(factsSec?.content ?? '{}'))).not.toContain('0')
    } finally {
      await asOwner(() => Promise.resolve()).catch(() => undefined)
      rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  })
})
