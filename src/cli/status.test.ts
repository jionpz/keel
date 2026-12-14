import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { asOwner, closePool } from '../fact/db.js'
import { statusMain } from './status.js'

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

describe('keel status --repo（只读队列与接入可见性）', () => {
  it('按 repo UUID 输出 managed 队列与排队/阻塞/过滤明细（文本与 JSON）', async () => {
    const repoId = randomUUID()
    const wfId = randomUUID()
    const pkgDigest = 'a'.repeat(64)
    const now = '2026-12-04T00:00:00Z'

    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo (id, provider, remote_url, default_branch, ingress_engine, issue_label)
         VALUES ($1, 'github', 'https://github.com/acme/status-demo.git', 'main', 'managed', 'keel')`,
        [repoId],
      )
      await c.query(
        `INSERT INTO managed_package (digest, body)
         VALUES ($1, '{}'::jsonb)`,
        [pkgDigest],
      )
      await c.query(
        `INSERT INTO managed_workflow
           (id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
            request, scope_paths, external_issue, completion_target, status, current_graph_version,
            created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, '/tmp/wf', 'status demo', '["*"]'::jsonb, 'acme/status-demo#10',
                 'pr_ready', 'READY', 0, $6, $6)`,
        [wfId, repoId, pkgDigest, 'b'.repeat(64), 'c'.repeat(40), now],
      )
      await c.query(
        `INSERT INTO repo_issue_intake_status
           (repo_id, issue_number, issue_title, status, reason, blocker_numbers, first_seen_at, updated_at)
         VALUES ($1, 11, 'blocked issue', 'blocked_dependency', '等待前置关闭', '[9]'::jsonb, $2, $2)`,
        [repoId, now],
      )
    })

    const lines: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '))
    })
    try {
      await statusMain(['--repo', repoId])
      expect(lines.join('\n')).toContain(
        'counts: running=0 ready=1 paused=0 waiting_external=0 waiting_human=0 queued_capacity=0 blocked_dependency=1',
      )
      expect(lines.join('\n')).toContain(
        'governance_samples: completed_workflows=0 delegated=0 human_confirmed=0 uncertain_or_failed=0',
      )
      expect(lines.join('\n')).toContain('ready:')
      expect(lines.join('\n')).toContain('production_issue_merges: on_time_unattended=')
      expect(lines.join('\n')).toContain('original_issues: all_due=')
      expect(lines.join('\n')).toContain('scope=per_completion_target')
      expect(lines.join('\n')).toContain('#11 blocked issue [等待前置关闭 blockers=#9]')

      lines.length = 0
      await statusMain(['--repo', 'https://github.com/acme/status-demo.git', '--json'])
      const parsed = JSON.parse(lines.join('\n')) as {
        repo: { id: string; ingress_engine: string }
        counts: {
          running: number
          ready: number
          paused: number
          waiting_external: number
          blocked_dependency: number
        }
        governance_samples: {
          completed_workflows: number
          delegated_decisions: number
          human_confirmed_decisions: number
          uncertain_or_failed_actions: number
        }
        autonomy?: {
          original_issue_delivery?: {
            intake_reconciliation: { blocked_dependency_observed: number }
            all_original_issues: { due_issues: number }
          }
        }
      }
      expect(parsed.repo.id).toBe(repoId)
      expect(parsed.repo.ingress_engine).toBe('managed')
      expect(parsed.counts).toMatchObject({
        running: 0,
        ready: 1,
        paused: 0,
        waiting_external: 0,
        blocked_dependency: 1,
      })
      expect(parsed.governance_samples).toEqual({
        completed_workflows: 0,
        delegated_decisions: 0,
        human_confirmed_decisions: 0,
        uncertain_or_failed_actions: 0,
      })
      expect(parsed.autonomy?.original_issue_delivery?.all_original_issues.due_issues).toBe(1)
      expect(
        parsed.autonomy?.original_issue_delivery?.intake_reconciliation.blocked_dependency_observed,
      ).toBe(1)
    } finally {
      spy.mockRestore()
    }
  })

  it('拒绝位置参数并提示单项查询命令', async () => {
    const errors: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '))
    })
    const prev = process.exitCode
    try {
      await statusMain([randomUUID()])
      expect(process.exitCode).toBe(1)
      expect(errors.join('\n')).toContain('keel work inspect')
    } finally {
      process.exitCode = prev
      spy.mockRestore()
    }
  })

  it('省略 --repo 时优先匹配 cwd Git origin，未命中时自动汇总所有已注册仓库', async () => {
    const repoId = randomUUID()
    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo (id, provider, remote_url, default_branch, ingress_engine, issue_label)
         VALUES ($1, 'github', 'https://github.com/acme/cwd-detected.git', 'main', 'managed', 'keel')`,
        [repoId],
      )
    })

    const lines: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '))
    })
    try {
      await statusMain([], {
        detectOriginUrl: () => 'https://github.com/acme/cwd-detected.git',
      })
      expect(lines.join('\n')).toContain('https://github.com/acme/cwd-detected.git')

      lines.length = 0
      await statusMain(['--json'], {
        detectOriginUrl: () => null,
      })
      const allSingle = JSON.parse(lines.join('\n')) as {
        repos: { repo: { id: string; remote_url: string } }[]
      }
      expect(allSingle.repos).toHaveLength(1)
      expect(allSingle.repos[0]?.repo.id).toBe(repoId)

      lines.length = 0
      await statusMain(['--json'], {
        detectOriginUrl: () => 'https://github.com/acme/cwd-detected.git',
      })
      const cwdMatched = JSON.parse(lines.join('\n')) as {
        repos: { repo: { id: string; remote_url: string } }[]
      }
      expect(cwdMatched.repos).toHaveLength(1)
      expect(cwdMatched.repos[0]?.repo.id).toBe(repoId)

      // 注册第二个仓库 + 验证 --json 无 --repo 始终统一返回 { repos: [...] } 形态
      const repoId2 = randomUUID()
      await asOwner(async (c) => {
        await c.query(
          `INSERT INTO repo (id, provider, remote_url, default_branch, ingress_engine, issue_label)
           VALUES ($1, 'github', 'https://github.com/acme/second-repo.git', 'main', 'managed', 'keel')`,
          [repoId2],
        )
      })
      lines.length = 0
      await statusMain(['--json'], {
        detectOriginUrl: () => null,
      })
      const multi = JSON.parse(lines.join('\n')) as {
        repos: { repo: { id: string } }[]
      }
      expect(multi.repos.map((entry) => entry.repo.id).sort()).toEqual([repoId, repoId2].sort())
    } finally {
      spy.mockRestore()
    }
  })

  it('0 仓库时省略 --repo --json 也返回空 { repos: [] }', async () => {
    const lines: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '))
    })
    try {
      await statusMain(['--json'], { detectOriginUrl: () => null })
      const empty = JSON.parse(lines.join('\n')) as { repos: unknown[] }
      expect(empty).toEqual({ repos: [] })
    } finally {
      spy.mockRestore()
    }
  })

  it('区分 PAUSED、READY、WAITING_GATEWAY、RUNNING 与 WAITING_HUMAN，不重复计入 running', async () => {
    const repoId = randomUUID()
    const pkgDigest = 'd'.repeat(64)
    const now = '2026-12-04T00:00:00Z'

    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo (id, provider, remote_url, default_branch, ingress_engine, issue_label)
         VALUES ($1, 'github', 'https://github.com/acme/status-mix.git', 'main', 'managed', 'keel')`,
        [repoId],
      )
      await c.query(
        `INSERT INTO managed_package (digest, body)
         VALUES ($1, '{}'::jsonb)`,
        [pkgDigest],
      )
      const insertWf = (status: string, issueNum: number) =>
        c.query(
          `INSERT INTO managed_workflow
             (id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
              request, scope_paths, external_issue, completion_target, status, current_graph_version,
              created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, '/tmp/wf', $6, '["*"]'::jsonb, $7,
                   'pr_ready', $8, 0, $9, $9)`,
          [
            randomUUID(),
            repoId,
            pkgDigest,
            'e'.repeat(64),
            'f'.repeat(40),
            `wf ${status}`,
            `acme/status-mix#${issueNum}`,
            status,
            now,
          ],
        )
      await insertWf('PAUSED', 1)
    })

    const lines: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '))
    })
    try {
      await statusMain(['--repo', repoId])
      expect(lines.join('\n')).toContain(
        'counts: running=0 ready=0 paused=1 waiting_external=0 waiting_human=0',
      )
      expect(lines.join('\n')).toContain('paused:')

      await asOwner(async (c) => {
        const insertWf = (status: string, issueNum: number) =>
          c.query(
            `INSERT INTO managed_workflow
               (id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
                request, scope_paths, external_issue, completion_target, status, current_graph_version,
                created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, '/tmp/wf', $6, '["*"]'::jsonb, $7,
                     'pr_ready', $8, 0, $9, $9)`,
            [
              randomUUID(),
              repoId,
              pkgDigest,
              'e'.repeat(64),
              'f'.repeat(40),
              `wf ${status}`,
              `acme/status-mix#${issueNum}`,
              status,
              now,
            ],
          )
        await insertWf('WAITING_GATEWAY', 2)
        await insertWf('READY', 3)
        await insertWf('RUNNING', 4)
        await insertWf('WAITING_HUMAN', 5)
      })

      lines.length = 0
      await statusMain(['--repo', repoId, '--json'])
      const parsed = JSON.parse(lines.join('\n')) as {
        counts: Record<string, number>
      }
      expect(parsed.counts).toMatchObject({
        running: 1,
        ready: 1,
        paused: 1,
        waiting_external: 1,
        waiting_human: 1,
        active_workflows: 5,
      })
    } finally {
      spy.mockRestore()
    }
  })
})
