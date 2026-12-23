import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { detectTestWeakeningInDiff } from '../shared/test-weakening.js'
import { computeEffectiveBranchDelta, resolveEffectiveBaseSha } from './git-branch-delta.js'

const run = promisify(execFile)
const tempDirs: string[] = []

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await run('git', args, {
    cwd,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'author@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'author@example.com',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  })
  return stdout.trim()
}

async function initRepo(): Promise<{ readonly dir: string; readonly baseline: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'keel-branch-delta-'))
  tempDirs.push(dir)
  await git(dir, ['init', '-b', 'main'])
  await writeFile(join(dir, 'app.ts'), 'export const app = 1\n')
  await writeFile(join(dir, 'shared.test.ts'), 'expect(1).toBe(1)\n')
  await git(dir, ['add', '.'])
  await git(dir, ['commit', '-m', 'chore: initial baseline'])
  const baseline = await git(dir, ['rev-parse', 'HEAD'])
  return { dir, baseline }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

describe('EffectiveBranchDelta', () => {
  it('纯机械合并 main（含大量文件与既有 skipif）时净改动仅含分支自有文件', async () => {
    const { dir, baseline } = await initRepo()

    // 创建任务分支并改动 2 个自有文件
    await git(dir, ['checkout', '-b', 'ai/feature-1'])
    await writeFile(join(dir, 'feature-a.ts'), 'export const a = 1\n')
    await writeFile(join(dir, 'feature-b.ts'), 'export const b = 2\n')
    await git(dir, ['add', 'feature-a.ts', 'feature-b.ts'])
    await git(dir, ['commit', '-m', 'feat: add feature a and b'])

    // main 上新增受保护路径、大量无关文件与带 skipif 的测试
    await git(dir, ['checkout', 'main'])
    const { mkdir } = await import('node:fs/promises')
    await mkdir(join(dir, '.github/workflows'), { recursive: true })
    await writeFile(join(dir, '.github/workflows/ci.yml'), 'name: CI\n')
    await writeFile(
      join(dir, 'main-extra.py'),
      'import pytest\n@pytest.mark.skipif(True, reason="legacy")\ndef test_x(): pass\n',
    )
    await writeFile(
      join(dir, 'test_main_legacy.py'),
      'import pytest\n@pytest.mark.skipif(True, reason="legacy")\ndef test_old(): pass\n',
    )
    for (let i = 0; i < 40; i += 1) {
      await writeFile(join(dir, `main-bulk-${i}.txt`), `bulk ${i}\n`)
    }
    await git(dir, ['add', '.'])
    await git(dir, ['commit', '-m', 'chore: upstream main updates'])
    const mainTip = await git(dir, ['rev-parse', 'HEAD'])

    // 任务分支在 rework 中合入 main（即使未写 handoff.merge_sync）
    await git(dir, ['checkout', 'ai/feature-1'])
    await git(dir, ['merge', '--no-edit', '--no-ff', 'main'])
    const headSha = await git(dir, ['rev-parse', 'HEAD'])

    // 即使只给 refs/heads/main 或 candidateBaseShas，也能精准识别 merge-base=mainTip
    const effectiveBase = await resolveEffectiveBaseSha({
      worktreePath: dir,
      baselineCommit: baseline,
      headSha,
      targetBranchRefs: ['refs/heads/main'],
    })
    expect(effectiveBase).toBe(mainTip)

    // 更关键：即使刻意只传冻结 baselineCommit（没有任何 merge_sync/ref 提示），
    // computeEffectiveBranchDelta 仍能通过 --first-parent + proveMechanicalMerge 剔除 main 污染
    const delta = await computeEffectiveBranchDelta(dir, baseline, headSha, {
      includeUnifiedDiff: true,
    })
    expect(delta.ok).toBe(true)
    if (!delta.ok) return
    expect(delta.value.hasMergeCommits).toBe(true)
    expect(delta.value.changedFiles).toEqual(['feature-a.ts', 'feature-b.ts'])
    expect(delta.value.changedFiles).not.toContain('.github/workflows/ci.yml')
    expect(detectTestWeakeningInDiff(delta.value.unifiedDiffForTestGate).weakened).toBe(false)
  })

  it('冲突合并 main 时不误报 main 的 skipif，但拦截分支自身新增的 skipif', async () => {
    const { dir, baseline } = await initRepo()

    await git(dir, ['checkout', '-b', 'ai/conflict-1'])
    await writeFile(join(dir, 'app.ts'), 'export const app = 2 // feature\n')
    await writeFile(
      join(dir, 'test_feature.py'),
      'import pytest\n@pytest.mark.skipif(True, reason="skip mine")\ndef test_mine(): pass\n',
    )
    await git(dir, ['add', '.'])
    await git(dir, ['commit', '-m', 'feat: feature edit'])

    await git(dir, ['checkout', 'main'])
    await writeFile(join(dir, 'app.ts'), 'export const app = 3 // main\n')
    await writeFile(
      join(dir, 'test_upstream.py'),
      'import pytest\n@pytest.mark.skipif(True, reason="upstream")\ndef test_up(): pass\n',
    )
    await git(dir, ['add', '.'])
    await git(dir, ['commit', '-m', 'chore: upstream conflict and skipif'])

    await git(dir, ['checkout', 'ai/conflict-1'])
    try {
      await git(dir, ['merge', '--no-edit', 'main'])
    } catch {
      // 预期发生冲突，手动解决 app.ts
    }
    await writeFile(join(dir, 'app.ts'), 'export const app = 4 // resolved\n')
    await git(dir, ['add', 'app.ts'])
    await git(dir, ['commit', '--no-edit'])
    const headSha = await git(dir, ['rev-parse', 'HEAD'])

    const delta = await computeEffectiveBranchDelta(dir, baseline, headSha, {
      includeUnifiedDiff: true,
    })
    if (!delta.ok) throw new Error(delta.error.detail)
    expect(delta.value.changedFiles).toContain('app.ts')
    expect(delta.value.changedFiles).toContain('test_feature.py')
    expect(delta.value.changedFiles).not.toContain('test_upstream.py')
    const weakening = detectTestWeakeningInDiff(delta.value.unifiedDiffForTestGate)
    expect(weakening.weakened).toBe(true)
    expect(weakening.findings.map((f) => f.file)).toContain('test_feature.py')
  })

  it('无冲突合并后仅含 main 侧 skipif（分支自身未弱化）时放行测试弱化检查', async () => {
    const { dir, baseline } = await initRepo()

    await git(dir, ['checkout', '-b', 'ai/conflict-clean-test'])
    await writeFile(join(dir, 'app.ts'), 'export const app = 2 // feature\n')
    await git(dir, ['add', 'app.ts'])
    await git(dir, ['commit', '-m', 'feat: update app'])

    await git(dir, ['checkout', 'main'])
    await writeFile(join(dir, 'app.ts'), 'export const app = 3 // main\n')
    await writeFile(
      join(dir, 'test_upstream.py'),
      'import pytest\n@pytest.mark.skipif(True, reason="upstream")\ndef test_up(): pass\n',
    )
    await git(dir, ['add', '.'])
    await git(dir, ['commit', '-m', 'chore: upstream skipif'])

    await git(dir, ['checkout', 'ai/conflict-clean-test'])
    try {
      await git(dir, ['merge', '--no-edit', 'main'])
    } catch {
      // 解决冲突
    }
    await writeFile(join(dir, 'app.ts'), 'export const app = 5 // resolved\n')
    await git(dir, ['add', 'app.ts'])
    await git(dir, ['commit', '--no-edit'])
    const headSha = await git(dir, ['rev-parse', 'HEAD'])

    const delta = await computeEffectiveBranchDelta(dir, baseline, headSha, {
      includeUnifiedDiff: true,
    })
    expect(delta.ok).toBe(true)
    if (!delta.ok) return
    expect(delta.value.changedFiles).toEqual(['app.ts'])
    expect(detectTestWeakeningInDiff(delta.value.unifiedDiffForTestGate).weakened).toBe(false)
  })
})
