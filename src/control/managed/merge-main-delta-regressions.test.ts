import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import type { ManagedTicketTask } from '../../contracts/managed.js'
import { computeEffectiveBranchDelta } from '../../fact/git-branch-delta.js'
import { detectTestWeakeningInDiff } from '../../shared/test-weakening.js'
import { evaluateTaskGovernanceForHead } from './merge-controller.js'
import { listCommitsWithProvenance } from './ticket-workspace.js'

const run = promisify(execFile)
const tempDirs: string[] = []

async function git(cwd: string, args: readonly string[], dateIso?: string): Promise<string> {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    GIT_AUTHOR_NAME: 'Test Author',
    GIT_AUTHOR_EMAIL: 'author@example.com',
    GIT_COMMITTER_NAME: 'Test Author',
    GIT_COMMITTER_EMAIL: 'author@example.com',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    ...(dateIso === undefined ? {} : { GIT_AUTHOR_DATE: dateIso, GIT_COMMITTER_DATE: dateIso }),
  }
  const { stdout } = await run('git', args, { cwd, env })
  return stdout.trim()
}

async function createMergeMainScenario(): Promise<{
  readonly dir: string
  readonly baseline: string
  readonly featureCommit: string
  readonly mergeHead: string
}> {
  const dir = await mkdtemp(join(tmpdir(), 'keel-merge-main-reg-'))
  tempDirs.push(dir)
  await git(dir, ['init', '-b', 'main'])
  await mkdir(join(dir, 'src'), { recursive: true })
  await writeFile(join(dir, 'src/base.ts'), 'export const base = 1\n')
  await git(dir, ['add', '.'])
  await git(dir, ['commit', '-m', 'chore: initial'], '2026-01-01T00:00:00Z')
  const baseline = await git(dir, ['rev-parse', 'HEAD'])

  // 分支改动 2 个业务文件
  await git(dir, ['checkout', '-b', 'ai/task-1'])
  await writeFile(join(dir, 'src/feat-a.ts'), 'export const a = 1\n')
  await writeFile(join(dir, 'src/feat-b.ts'), 'export const b = 2\n')
  await git(dir, ['add', 'src/feat-a.ts', 'src/feat-b.ts'])
  await git(dir, ['commit', '-m', 'feat: add a and b'], '2026-12-23T10:05:00Z')
  const featureCommit = await git(dir, ['rev-parse', 'HEAD'])

  // main 上合入早于任务创建时间的历史提交（含受保护路径、大量文件与既有 skipif）
  await git(dir, ['checkout', 'main'])
  await mkdir(join(dir, '.github/workflows'), { recursive: true })
  await mkdir(join(dir, 'migrations'), { recursive: true })
  await writeFile(join(dir, '.github/workflows/ci.yml'), 'name: CI\n')
  await writeFile(join(dir, 'migrations/0001_old.sql'), 'SELECT 1;\n')
  await writeFile(
    join(dir, 'test_legacy.py'),
    'import pytest\n@pytest.mark.skipif(True, reason="legacy")\ndef test_old(): pass\n',
  )
  for (let i = 0; i < 45; i += 1) {
    await writeFile(join(dir, `upstream-${i}.txt`), `u${i}\n`)
  }
  await git(dir, ['add', '.'])
  await git(dir, ['commit', '-m', 'chore: old main history'], '2026-06-01T00:00:00Z')

  // 任务分支在 rework 阶段合并 main（不写入 handoff.merge_sync）
  await git(dir, ['checkout', 'ai/task-1'])
  await git(dir, ['merge', '--no-edit', '--no-ff', 'main'], '2026-12-23T10:10:00Z')
  const mergeHead = await git(dir, ['rev-parse', 'HEAD'])

  return { dir, baseline, featureCommit, mergeHead }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

describe('merge main 净改动回归（#686-8 / #686-13 / #686-22 / #686-5）', () => {
  it('#686-8: 合并红线不将 merge main 的受保护路径和海量文件计入 PR 改动', async () => {
    const { dir, baseline, mergeHead } = await createMergeMainScenario()
    const task: Pick<ManagedTicketTask, 'worktree_path' | 'baseline_commit' | 'handoff'> = {
      worktree_path: dir,
      baseline_commit: baseline,
      handoff: {},
    }
    const governance = await evaluateTaskGovernanceForHead(
      task,
      {
        protected_paths: ['.github/workflows/**', 'migrations/**'],
        max_auto_merge_files: 10,
        elevated_review: 'off',
        elevated_paths: [],
        elevated_review_profile: null,
        elevated_review_passes: 1,
        autonomy_preset: 'conservative',
        default_branch: 'main',
      },
      mergeHead,
      [
        { filename: 'src/feat-a.ts', previousFilename: null },
        { filename: 'src/feat-b.ts', previousFilename: null },
      ],
    )
    expect(governance.ok).toBe(true)
    if (!governance.ok) return
    expect(governance.value.tier).toBe('normal')
    expect(governance.value.fileCount).toBe(2)
  })

  it('#686-13 & #686-22: 净改动仅含分支自有文件，测试弱化门禁不误报 main 的 skipif', async () => {
    const { dir, baseline, mergeHead } = await createMergeMainScenario()
    const delta = await computeEffectiveBranchDelta(dir, baseline, mergeHead, {
      includeUnifiedDiff: true,
    })
    expect(delta.ok).toBe(true)
    if (!delta.ok) return
    expect(delta.value.changedFiles).toEqual(['src/feat-a.ts', 'src/feat-b.ts'])
    expect(detectTestWeakeningInDiff(delta.value.unifiedDiffForTestGate).weakened).toBe(false)
  })

  it('#686-5: listCommitsWithProvenance 使用 --first-parent 不遍历早于任务时间的 main 历史提交', async () => {
    const { dir, baseline, featureCommit, mergeHead } = await createMergeMainScenario()
    const res = await listCommitsWithProvenance(dir, baseline, mergeHead)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.value.map((c) => c.sha)).toEqual([featureCommit, mergeHead])
    const taskCreatedMs = Date.parse('2026-12-23T10:00:00Z')
    for (const commit of res.value) {
      expect(Date.parse(commit.committedAt)).toBeGreaterThanOrEqual(taskCreatedMs)
    }
  })
})
