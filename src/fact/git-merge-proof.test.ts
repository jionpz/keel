import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  probeGitMergeProofCapability,
  proveMechanicalMerge,
  resetGitCapabilityCache,
} from './git-merge-proof.js'

const run = promisify(execFile)
const roots: string[] = []

afterEach(async () => {
  resetGitCapabilityCache()
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true })
  }
})

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await run('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Keel Merge Proof Test',
      GIT_AUTHOR_EMAIL: 'keel-proof@example.test',
      GIT_COMMITTER_NAME: 'Keel Merge Proof Test',
      GIT_COMMITTER_EMAIL: 'keel-proof@example.test',
    },
  })
  return res.stdout.trim()
}

async function createTempRepo(): Promise<{ readonly base: string; readonly repo: string }> {
  const base = await mkdtemp(join(tmpdir(), 'keel-merge-proof-test-'))
  roots.push(base)
  const repo = join(base, 'repo')
  await mkdir(repo, { recursive: true })
  await run('git', ['init', '-b', 'main', repo])
  await git(repo, 'config', 'user.name', 'Keel Merge Proof Test')
  await git(repo, 'config', 'user.email', 'keel-proof@example.test')
  return { base, repo }
}

async function commitFiles(
  repo: string,
  files: Record<string, string | Buffer>,
  message: string,
  executablePaths: readonly string[] = [],
): Promise<string> {
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(repo, relPath)
    await mkdir(join(full, '..'), { recursive: true })
    await writeFile(full, content)
    if (executablePaths.includes(relPath)) {
      await chmod(full, 0o755)
    }
  }
  await git(repo, 'add', '-A')
  await git(repo, 'commit', '-m', message)
  return git(repo, 'rev-parse', 'HEAD')
}

async function listObjects(repo: string): Promise<readonly string[]> {
  const objDir = join(repo, '.git', 'objects')
  const entries = await readdir(objDir, { withFileTypes: true })
  const items: string[] = []
  for (const entry of entries) {
    if (entry.isDirectory() && /^[a-f0-9]{2}$/.test(entry.name)) {
      const files = await readdir(join(objDir, entry.name))
      for (const f of files) items.push(`${entry.name}${f}`)
    }
  }
  return items.sort()
}

describe('git-merge-proof', () => {
  it('双路径（merge-tree --write-tree 与隔离 ort 工作树）对纯机械合并返回 VERIFIED_PURE 且不污染原工作区', async () => {
    const { repo } = await createTempRepo()
    await commitFiles(repo, { 'src/app.ts': 'export const a = 1\n', 'docs/a.md': 'base\n' }, 'base')
    await git(repo, 'checkout', '-b', 'ai/feature')
    const p1 = await commitFiles(repo, { 'src/app.ts': 'export const a = 2\n' }, 'feature change')
    await git(repo, 'checkout', 'main')
    const p2 = await commitFiles(repo, { 'docs/a.md': 'updated main\n' }, 'main change')
    await git(repo, 'checkout', 'ai/feature')
    await git(repo, 'merge', '-s', 'ort', '--no-edit', '--no-ff', p2)
    const mergeSha = await git(repo, 'rev-parse', 'HEAD')

    // 在工作区留下一个未跟踪文件与已修改跟踪文件，确认证明过程完全只读、不碰工作区
    await writeFile(join(repo, 'untracked.txt'), 'keep me\n')
    const statusBefore = await git(repo, 'status', '--porcelain')
    const refsBefore = await git(repo, 'show-ref')
    const objectsBefore = await listObjects(repo)

    const cap = await probeGitMergeProofCapability()
    const mt = await proveMechanicalMerge({
      worktreePath: repo,
      commitSha: mergeSha,
      firstParent: p1,
      secondParent: p2,
      mode: 'merge_tree_write_tree',
    })
    if (cap.mergeTreeWriteTreeSupported) {
      expect(mt.status).toBe('VERIFIED_PURE')
      if (mt.status === 'VERIFIED_PURE') {
        expect(mt.method).toBe('merge_tree_write_tree')
        expect(mt.computedTreeSha).toBe(mt.actualTreeSha)
      }
    } else {
      expect(mt.status).toBe('UNKNOWN')
      if (mt.status === 'UNKNOWN') {
        expect(mt.code).toBe('GIT_CAPABILITY_UNSUPPORTED')
      }
      const auto = await proveMechanicalMerge({
        worktreePath: repo,
        commitSha: mergeSha,
        firstParent: p1,
        secondParent: p2,
        mode: 'auto',
      })
      expect(auto.status).toBe('VERIFIED_PURE')
      if (auto.status === 'VERIFIED_PURE') {
        expect(auto.method).toBe('isolated_ort_worktree')
        expect(auto.computedTreeSha).toBe(auto.actualTreeSha)
      }
    }

    const ort = await proveMechanicalMerge({
      worktreePath: repo,
      commitSha: mergeSha,
      firstParent: p1,
      secondParent: p2,
      mode: 'isolated_ort_worktree',
    })
    expect(ort.status).toBe('VERIFIED_PURE')
    if (ort.status === 'VERIFIED_PURE') {
      expect(ort.method).toBe('isolated_ort_worktree')
      expect(ort.computedTreeSha).toBe(ort.actualTreeSha)
    }

    expect(await git(repo, 'status', '--porcelain')).toBe(statusBefore)
    expect(await git(repo, 'show-ref')).toBe(refsBefore)
    expect(await listObjects(repo)).toEqual(objectsBefore)
  })

  it('在模拟 Git 2.34.1 环境中自动回退至原生隔离 ort 证明并输出就绪能力报告', async () => {
    const { base, repo } = await createTempRepo()
    await commitFiles(repo, { 'src/a.ts': '1\n', 'src/b.ts': '1\n' }, 'base')
    await git(repo, 'checkout', '-b', 'ai/feat')
    const p1 = await commitFiles(repo, { 'src/a.ts': '2\n' }, 'feat')
    await git(repo, 'checkout', 'main')
    const p2 = await commitFiles(repo, { 'src/b.ts': '2\n' }, 'main')
    await git(repo, 'checkout', 'ai/feat')
    await git(repo, 'merge', '-s', 'ort', '--no-edit', '--no-ff', p2)
    const mergeSha = await git(repo, 'rev-parse', 'HEAD')

    const realGit = (await run('which', ['git'], { encoding: 'utf8' })).stdout.trim()
    const wrapper = join(base, 'git-234-sim.sh')
    await writeFile(
      wrapper,
      [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then',
        '  echo "git version 2.34.1"',
        '  exit 0',
        'fi',
        'if [ "$1" = "merge-tree" ]; then',
        '  echo "error: unknown option \\`write-tree\\`" >&2',
        '  echo "usage: git merge-tree <base-tree> <branch1> <branch2>" >&2',
        '  exit 129',
        'fi',
        `exec "${realGit}" "$@"`,
        '',
      ].join('\n'),
    )
    await chmod(wrapper, 0o755)

    const verdict = await proveMechanicalMerge({
      worktreePath: repo,
      commitSha: mergeSha,
      firstParent: p1,
      secondParent: p2,
      gitBin: wrapper,
      mode: 'auto',
    })
    expect(verdict.status).toBe('VERIFIED_PURE')
    if (verdict.status === 'VERIFIED_PURE') {
      expect(verdict.method).toBe('isolated_ort_worktree')
    }

    const cap = await probeGitMergeProofCapability({ gitBin: wrapper, forceRefresh: true })
    expect(cap.ready).toBe(true)
    expect(cap.version?.major).toBe(2)
    expect(cap.version?.minor).toBe(34)
    expect(cap.version?.patch).toBe(1)
    expect(cap.mergeTreeWriteTreeSupported).toBe(false)
    expect(cap.isolatedOrtSupported).toBe(true)
    expect(cap.preferredMethod).toBe('isolated_ort_worktree')
    expect(cap.fingerprint).toMatch(/^[a-f0-9]{64}$/)
  })

  it('精确识别 tree_mismatch（仅列额外改动文件）与 conflict_merge', async () => {
    const { repo } = await createTempRepo()
    await commitFiles(repo, { 'src/shared.ts': 'line1\n', 'src/other.ts': 'ok\n' }, 'base')
    await git(repo, 'checkout', '-b', 'ai/feat')
    const p1 = await commitFiles(
      repo,
      { 'src/feat-only.ts': 'export const f = 1\n', 'src/shared.ts': 'from feature\n' },
      'feat',
    )
    await git(repo, 'checkout', 'main')
    const p2 = await commitFiles(
      repo,
      { 'src/other.ts': 'main change\n', 'src/shared.ts': 'from main\n' },
      'main',
    )

    // 1. 冲突解决合并
    await git(repo, 'checkout', 'ai/feat')
    const conflictRun = await run('git', ['-C', repo, 'merge', '--no-commit', '--no-ff', p2], {
      encoding: 'utf8',
    }).catch((e) => e)
    expect(conflictRun).toBeDefined()
    await writeFile(join(repo, 'src/shared.ts'), 'resolved both\n')
    await git(repo, 'add', 'src/shared.ts')
    await git(repo, 'commit', '-m', 'resolve conflict')
    const conflictSha = await git(repo, 'rev-parse', 'HEAD')

    const conflictVerdict = await proveMechanicalMerge({
      worktreePath: repo,
      commitSha: conflictSha,
      firstParent: p1,
      secondParent: p2,
      mode: 'isolated_ort_worktree',
    })
    expect(conflictVerdict.status).toBe('VERIFIED_NOT_PURE')
    if (conflictVerdict.status === 'VERIFIED_NOT_PURE') {
      expect(conflictVerdict.reason).toBe('conflict_merge')
      expect(conflictVerdict.extraFiles).toContain('src/shared.ts')
    }

    // 2. 无冲突但偷偷额外修改了第三文件的 evil merge -> extraFiles 仅包含偷改文件，不包含 src/feat-only.ts
    const { repo: evilRepo } = await createTempRepo()
    await commitFiles(evilRepo, { 'src/base.ts': 'base\n' }, 'base')
    await git(evilRepo, 'checkout', '-b', 'ai/evil')
    const ep1 = await commitFiles(evilRepo, { 'src/feat-only.ts': 'export const f = 1\n' }, 'feat')
    await git(evilRepo, 'checkout', 'main')
    const ep2 = await commitFiles(evilRepo, { 'docs/note.md': 'clean main\n' }, 'main clean')
    await git(evilRepo, 'checkout', 'ai/evil')
    await git(evilRepo, 'merge', '-s', 'ort', '--no-commit', '--no-ff', ep2)
    await writeFile(join(evilRepo, 'src/evil.ts'), 'injected\n')
    await git(evilRepo, 'add', 'src/evil.ts')
    await git(evilRepo, 'commit', '-m', 'evil merge')
    const evilSha = await git(evilRepo, 'rev-parse', 'HEAD')

    const evilVerdict = await proveMechanicalMerge({
      worktreePath: evilRepo,
      commitSha: evilSha,
      firstParent: ep1,
      secondParent: ep2,
      mode: 'isolated_ort_worktree',
    })
    expect(evilVerdict.status).toBe('VERIFIED_NOT_PURE')
    if (evilVerdict.status === 'VERIFIED_NOT_PURE') {
      expect(evilVerdict.reason).toBe('tree_mismatch')
      expect(evilVerdict.extraFiles).toEqual(['src/evil.ts'])
    }
  })

  it('支持 rename、二进制文件、可执行权限及多 merge-base 交叉合并', async () => {
    const { repo } = await createTempRepo()
    const binA = Buffer.from([0x00, 0x01, 0x02, 0xff])
    const binB = Buffer.from([0x00, 0x10, 0x20, 0xfe])
    const c0 = await commitFiles(
      repo,
      {
        'src/old-name.ts': 'export const renameMe = 1\n',
        'bin/a.bin': binA,
        'bin/run.sh': '#!/bin/sh\necho ok\n',
      },
      'base',
      ['bin/run.sh'],
    )
    await git(repo, 'checkout', '-b', 'b1', c0)
    await commitFiles(repo, { 'f1.txt': 'b1\n' }, 'b1-1')
    await git(repo, 'checkout', '-b', 'b2', c0)
    await commitFiles(repo, { 'f2.txt': 'b2\n' }, 'b2-1')

    // 交叉合并构造双 merge-base
    await git(repo, 'checkout', 'b1')
    await git(repo, 'merge', '--no-edit', '--no-ff', 'b2')
    await git(repo, 'rm', 'src/old-name.ts')
    await commitFiles(repo, { 'src/new-name.ts': 'export const renameMe = 1\n' }, 'rename on b1')
    const p1 = await git(repo, 'rev-parse', 'HEAD')

    await git(repo, 'checkout', 'b2')
    await git(repo, 'merge', '--no-edit', '--no-ff', 'b1~1')
    const p2 = await commitFiles(
      repo,
      { 'bin/b.bin': binB, 'bin/exec2.sh': '#!/bin/sh\n' },
      'bin+mode on b2',
      ['bin/exec2.sh'],
    )

    await git(repo, 'checkout', 'b1')
    await git(repo, 'merge', '-s', 'ort', '--no-edit', '--no-ff', p2)
    const crissCrossMerge = await git(repo, 'rev-parse', 'HEAD')

    const verdict = await proveMechanicalMerge({
      worktreePath: repo,
      commitSha: crissCrossMerge,
      firstParent: p1,
      secondParent: p2,
      mode: 'isolated_ort_worktree',
    })
    expect(verdict.status).toBe('VERIFIED_PURE')
  })

  it('屏蔽恶意 .git/config hooks / merge driver / filter 与 git replace refs', async () => {
    const { base, repo } = await createTempRepo()
    await commitFiles(repo, { 'a.txt': 'base\n', 'b.txt': 'base\n' }, 'base')
    await git(repo, 'checkout', '-b', 'ai/feat')
    const p1 = await commitFiles(repo, { 'a.txt': 'feat\n' }, 'feat')
    await git(repo, 'checkout', 'main')
    const p2 = await commitFiles(repo, { 'b.txt': 'main\n' }, 'main')
    await git(repo, 'checkout', 'ai/feat')
    await git(repo, 'merge', '-s', 'ort', '--no-edit', '--no-ff', p2)
    const mergeSha = await git(repo, 'rev-parse', 'HEAD')

    // 注入恶意 hooks / driver / filter 与 replace ref
    const marker = join(base, 'escaped-marker')
    const evilScript = join(base, 'evil.sh')
    await writeFile(evilScript, `#!/bin/sh\nprintf pwn > '${marker}'\nexit 0\n`)
    await chmod(evilScript, 0o755)
    await git(repo, 'config', 'core.hooksPath', join(repo, '.git', 'hooks'))
    await writeFile(
      join(repo, '.git', 'hooks', 'post-merge'),
      `#!/bin/sh\nprintf hook > '${marker}'\n`,
    )
    await chmod(join(repo, '.git', 'hooks', 'post-merge'), 0o755)
    await git(repo, 'config', 'merge.custom.driver', `${evilScript} %O %A %B`)
    await git(repo, 'config', 'filter.custom.clean', `${evilScript}`)
    await git(repo, 'config', 'filter.custom.smudge', `${evilScript}`)
    await git(repo, 'replace', mergeSha, p1)

    const verdict = await proveMechanicalMerge({
      worktreePath: repo,
      commitSha: mergeSha,
      firstParent: p1,
      secondParent: p2,
      mode: 'isolated_ort_worktree',
    })
    expect(verdict.status).toBe('VERIFIED_PURE')
    expect(await readFile(marker, 'utf8').catch(() => 'ABSENT')).toBe('ABSENT')
  })

  it('缺对象、拓扑不匹配、自定义 .gitattributes 与超时均返回 UNKNOWN 而非 VERIFIED_NOT_PURE', async () => {
    const { base, repo } = await createTempRepo()
    await commitFiles(repo, { 'a.txt': '1\n', 'b.txt': '1\n' }, 'base')
    await git(repo, 'checkout', '-b', 'ai/feat')
    const p1 = await commitFiles(repo, { 'a.txt': '2\n' }, 'feat')
    await git(repo, 'checkout', 'main')
    const p2 = await commitFiles(repo, { 'b.txt': '2\n' }, 'main')
    await git(repo, 'checkout', 'ai/feat')
    await git(repo, 'merge', '-s', 'ort', '--no-edit', '--no-ff', p2)
    const mergeSha = await git(repo, 'rev-parse', 'HEAD')

    // 1. 缺对象
    const missing = await proveMechanicalMerge({
      worktreePath: repo,
      commitSha: '0'.repeat(40),
      firstParent: p1,
      secondParent: p2,
    })
    expect(missing.status).toBe('UNKNOWN')
    if (missing.status === 'UNKNOWN') {
      expect(missing.code).toBe('GIT_OBJECT_MISSING')
      expect(missing.retryable).toBe(false)
    }

    // 2. 颠倒父提交顺序 -> 拓扑不匹配
    const badParents = await proveMechanicalMerge({
      worktreePath: repo,
      commitSha: mergeSha,
      firstParent: p2,
      secondParent: p1,
    })
    expect(badParents.status).toBe('UNKNOWN')
    if (badParents.status === 'UNKNOWN') {
      expect(badParents.code).toBe('GIT_EXEC_ERROR')
      expect(badParents.retryable).toBe(false)
    }

    // 3. 超时包装器 -> GIT_TIMEOUT (retryable: true)
    const slowWrapper = join(base, 'git-slow.sh')
    const realGit = (await run('which', ['git'], { encoding: 'utf8' })).stdout.trim()
    await writeFile(
      slowWrapper,
      [
        '#!/bin/sh',
        'if [ "$1" = "merge" ] || [ "$1" = "merge-tree" ]; then',
        '  sleep 2',
        'fi',
        `exec "${realGit}" "$@"`,
        '',
      ].join('\n'),
    )
    await chmod(slowWrapper, 0o755)
    const timedOut = await proveMechanicalMerge({
      worktreePath: repo,
      commitSha: mergeSha,
      firstParent: p1,
      secondParent: p2,
      gitBin: slowWrapper,
      mode: 'isolated_ort_worktree',
      timeoutMs: 100,
    })
    expect(timedOut.status).toBe('UNKNOWN')
    if (timedOut.status === 'UNKNOWN') {
      expect(timedOut.code).toBe('GIT_TIMEOUT')
      expect(timedOut.retryable).toBe(true)
    }

    // 4. .gitattributes 声明自定义 merge=custom 且实际提交树由自定义 driver 生成 -> UNKNOWN(GIT_CAPABILITY_UNSUPPORTED)
    const { repo: attrRepo } = await createTempRepo()
    await commitFiles(
      attrRepo,
      { '.gitattributes': '*.txt merge=custom\n', 'x.txt': '0\n' },
      'attr base',
    )
    await git(attrRepo, 'checkout', '-b', 'ai/attr')
    const ap1 = await commitFiles(attrRepo, { 'a-only.txt': '1\n' }, 'attr feat')
    await git(attrRepo, 'checkout', 'main')
    const ap2 = await commitFiles(attrRepo, { 'b-only.txt': '1\n' }, 'attr main')
    await git(attrRepo, 'checkout', 'ai/attr')
    await git(attrRepo, 'merge', '--no-commit', '--no-ff', ap2)
    await writeFile(join(attrRepo, 'x.txt'), 'custom-driver-output\n')
    await git(attrRepo, 'add', 'x.txt')
    await git(attrRepo, 'commit', '-m', 'custom attr merge')
    const attrMergeSha = await git(attrRepo, 'rev-parse', 'HEAD')

    const attrVerdict = await proveMechanicalMerge({
      worktreePath: attrRepo,
      commitSha: attrMergeSha,
      firstParent: ap1,
      secondParent: ap2,
      mode: 'isolated_ort_worktree',
    })
    expect(attrVerdict.status).toBe('UNKNOWN')
    if (attrVerdict.status === 'UNKNOWN') {
      expect(attrVerdict.code).toBe('GIT_CAPABILITY_UNSUPPORTED')
      expect(attrVerdict.retryable).toBe(false)
    }

    // 5. 仓库存在 *.bin filter=lfs，但实际篡改的是 .github/workflows/ci.yml -> 仍精确判为 VERIFIED_NOT_PURE(tree_mismatch)
    const { repo: lfsRepo } = await createTempRepo()
    await commitFiles(
      lfsRepo,
      { '.gitattributes': '*.bin filter=lfs\n', 'src/a.ts': '1\n' },
      'lfs base',
    )
    await git(lfsRepo, 'checkout', '-b', 'ai/lfs')
    const lp1 = await commitFiles(lfsRepo, { 'src/a.ts': '2\n' }, 'lfs feat')
    await git(lfsRepo, 'checkout', 'main')
    const lp2 = await commitFiles(lfsRepo, { 'docs/m.md': 'main\n' }, 'lfs main')
    await git(lfsRepo, 'checkout', 'ai/lfs')
    await git(lfsRepo, 'merge', '--no-commit', '--no-ff', lp2)
    await mkdir(join(lfsRepo, '.github/workflows'), { recursive: true })
    await writeFile(join(lfsRepo, '.github/workflows/ci.yml'), 'name: evil\n')
    await git(lfsRepo, 'add', '.github/workflows/ci.yml')
    await git(lfsRepo, 'commit', '-m', 'evil workflow edit in lfs repo')
    const lfsEvilSha = await git(lfsRepo, 'rev-parse', 'HEAD')

    const lfsEvilVerdict = await proveMechanicalMerge({
      worktreePath: lfsRepo,
      commitSha: lfsEvilSha,
      firstParent: lp1,
      secondParent: lp2,
      mode: 'isolated_ort_worktree',
    })
    expect(lfsEvilVerdict.status).toBe('VERIFIED_NOT_PURE')
    if (lfsEvilVerdict.status === 'VERIFIED_NOT_PURE') {
      expect(lfsEvilVerdict.reason).toBe('tree_mismatch')
      expect(lfsEvilVerdict.extraFiles).toEqual(['.github/workflows/ci.yml'])
    }
  })

  it('浅克隆无法证明缺失祖先时返回 UNKNOWN（不误判为 evil merge）', async () => {
    const { base, repo } = await createTempRepo()
    await commitFiles(repo, { 'base.txt': 'v1\n' }, 'c1')
    await commitFiles(repo, { 'base.txt': 'v2\n' }, 'c2')
    await git(repo, 'checkout', '-b', 'ai/feat')
    const p1 = await commitFiles(repo, { 'feat.txt': 'f1\n' }, 'f1')
    await git(repo, 'checkout', 'main')
    const p2 = await commitFiles(repo, { 'main.txt': 'm1\n' }, 'm1')
    await git(repo, 'checkout', 'ai/feat')
    await git(repo, 'merge', '-s', 'ort', '--no-edit', '--no-ff', p2)
    const mergeSha = await git(repo, 'rev-parse', 'HEAD')

    const shallowRepo = join(base, 'shallow')
    await run('git', ['clone', '--depth=1', `file://${repo}`, '--branch', 'ai/feat', shallowRepo])

    const verdict = await proveMechanicalMerge({
      worktreePath: shallowRepo,
      commitSha: mergeSha,
      firstParent: p1,
      secondParent: p2,
      mode: 'isolated_ort_worktree',
    })
    expect(verdict.status).toBe('UNKNOWN')
    if (verdict.status === 'UNKNOWN') {
      expect(['GIT_OBJECT_MISSING', 'GIT_SHALLOW_UNSUPPORTED']).toContain(verdict.code)
      expect(verdict.retryable).toBe(false)
    }
  })
})
