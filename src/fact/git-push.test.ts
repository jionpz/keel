import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyVerifiedHeadDriftToWorktree,
  GitCliPushGateway,
  inspectLocalBranchDrift,
  inspectRemoteBranchDrift,
  syncTicketBranchWithBase,
} from './git-push.js'

const run = promisify(execFile)
const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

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

async function fixture(): Promise<{
  root: string
  remote: string
  head: string
}> {
  const base = await mkdtemp(join(tmpdir(), 'keel-push-'))
  roots.push(base)
  const remote = join(base, 'remote.git')
  const root = join(base, 'work')
  // lockSyncBaseRef 依赖 files 格式；清掉 GIT_DEFAULT_REF_FORMAT（Git 2.34 不支持 --ref-format）
  const { GIT_DEFAULT_REF_FORMAT: _refFormat, ...initEnv } = process.env
  await run('git', ['init', '--bare', remote], { env: initEnv })
  await run('git', ['init', '-b', 'main', root], { env: initEnv })
  await git(root, 'config', 'user.name', 'Keel Test')
  await git(root, 'config', 'user.email', 'keel@example.test')
  await writeFile(join(root, 'README.md'), '# fixture\n')
  await git(root, 'add', '-A')
  await git(root, 'commit', '-m', 'initial')
  await git(root, 'checkout', '-b', 'ai/ticket-push')
  await writeFile(join(root, 'feature.txt'), 'feature\n')
  await git(root, 'add', '-A')
  await git(root, 'commit', '-m', 'feature')
  return { root, remote: `file://${remote}`, head: await git(root, 'rev-parse', 'HEAD') }
}

async function lockSyncBaseRef(root: string): Promise<void> {
  const dir = join(root, '.git', 'refs', 'keel')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'sync-base.lock'), '')
}

describe('本地分支合并较新的目标基线 (#439)', () => {
  it('排除已确认的上游历史，保留同一分支之后的独立更改', async () => {
    const { root, remote, head } = await fixture()
    await git(root, 'remote', 'add', 'origin', remote)
    await git(root, 'push', 'origin', 'main')
    const sync = await syncTicketBranchWithBase({
      worktreePath: root,
      remoteUrl: remote,
      headBranch: 'ai/ticket-push',
      baseBranch: 'main',
      token: null,
    })
    expect(sync.ok && sync.value.status).toBe('up_to_date')
    const priorBase = await git(root, 'rev-parse', 'refs/keel/sync-base')
    await git(root, 'checkout', 'main')
    await writeFile(join(root, 'upstream.txt'), 'first\n')
    await git(root, 'add', 'upstream.txt')
    await git(root, 'commit', '-m', 'upstream work')
    const upstream = await git(root, 'rev-parse', 'HEAD')
    await git(root, 'checkout', 'ai/ticket-push')
    await git(root, 'merge', '--no-ff', '--no-edit', 'main')
    const mergeHead = await git(root, 'rev-parse', 'HEAD')
    const inspect = (localHeadSha: string) =>
      inspectLocalBranchDrift({
        worktreePath: root,
        remoteUrl: remote,
        expectedInputSha: head,
        localHeadSha,
        baseBranch: 'main',
      })
    const unpublished = await inspect(mergeHead)
    expect(unpublished.ok && unpublished.value).toMatchObject({
      status: 'drifted',
      pureBaseOnly: false,
      commits: [
        { kind: 'external_code_change', sha: upstream, changedFiles: ['upstream.txt'] },
        { kind: 'external_code_change', sha: mergeHead },
      ],
    })
    await git(root, 'push', 'origin', 'main')
    const clean = await inspect(mergeHead)
    expect(clean.ok && clean.value).toMatchObject({
      status: 'drifted',
      pureBaseOnly: true,
      commits: [{ kind: 'pure_base_merge', sha: mergeHead }],
    })

    await writeFile(join(root, 'independent.txt'), 'local work\n')
    await git(root, 'add', 'independent.txt')
    await git(root, 'commit', '-m', 'independent ticket change')
    const tip = await git(root, 'rev-parse', 'HEAD')
    const mixed = await inspect(tip)
    expect(mixed.ok && mixed.value).toMatchObject({
      status: 'drifted',
      pureBaseOnly: false,
      commits: [
        { kind: 'pure_base_merge', sha: mergeHead },
        { kind: 'external_code_change', sha: tip, changedFiles: ['independent.txt'] },
      ],
    })
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(tip)
    expect(await git(root, 'rev-parse', 'refs/keel/sync-base')).toBe(priorBase)
    expect(await git(root, 'status', '--porcelain')).toBe('')
  })
})

describe('sync-base ref 写入失败不再被吞', () => {
  it('syncTicketBranchWithBase 在 update-ref 失败时返回错误', async () => {
    const { root, remote } = await fixture()
    await git(root, 'push', remote, 'main')
    await lockSyncBaseRef(root)
    const result = await syncTicketBranchWithBase({
      worktreePath: root,
      remoteUrl: remote,
      baseBranch: 'main',
      headBranch: 'ai/ticket-push',
      token: null,
    })
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('记录同步基线')
  })

  it('applyVerifiedHeadDriftToWorktree fast_forward 后 update-ref 失败时返回错误', async () => {
    const { root, remote, head } = await fixture()
    await git(root, 'push', remote, 'main')
    const baseSha = await git(root, 'rev-parse', 'main')
    await writeFile(join(root, 'feature.txt'), 'feature v2\n')
    await git(root, 'add', '-A')
    await git(root, 'commit', '-m', 'remote drift')
    const next = await git(root, 'rev-parse', 'HEAD')
    await git(root, 'reset', '--hard', head)
    await lockSyncBaseRef(root)
    const result = await applyVerifiedHeadDriftToWorktree({
      worktreePath: root,
      headBranch: 'ai/ticket-push',
      localHeadSha: head,
      remoteHeadSha: next,
      remoteBaseSha: baseSha,
      topology: 'fast_forward',
      latestSyncedBaseSha: baseSha,
    })
    // 先记录基线再推进 HEAD：基线 ref 写入失败必须上报，且 HEAD 不得前进，保证下一轮可安全重试
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('记录同步基线')
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(head)
    expect(await git(root, 'rev-parse', 'HEAD')).not.toBe(next)
  })

  it('applyVerifiedHeadDriftToWorktree fast_forward 合并失败时回滚 sync-base ref', async () => {
    const { root, remote, head } = await fixture()
    await git(root, 'push', remote, 'main')
    const baseSha = await git(root, 'rev-parse', 'main')
    await writeFile(join(root, 'feature.txt'), 'feature v3\n')
    await git(root, 'add', '-A')
    await git(root, 'commit', '-m', 'remote drift')
    const next = await git(root, 'rev-parse', 'HEAD')
    await git(root, 'reset', '--hard', head)
    // 预置一个与本次基线不同的旧 sync-base，用于验证回滚到原值
    await git(root, 'update-ref', 'refs/keel/sync-base', head)
    // 锁住 index：status 可正常读取，但 merge --ff-only 必然失败
    await writeFile(join(root, '.git', 'index.lock'), '')
    const result = await applyVerifiedHeadDriftToWorktree({
      worktreePath: root,
      headBranch: 'ai/ticket-push',
      localHeadSha: head,
      remoteHeadSha: next,
      remoteBaseSha: baseSha,
      topology: 'fast_forward',
      latestSyncedBaseSha: baseSha,
    })
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).toContain('merge --ff-only')
    expect(await git(root, 'rev-parse', 'refs/keel/sync-base')).toBe(head)
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(head)
  })
})

describe('git push gateway', () => {
  it('受控网关不采纳 workspace 的 URL 重写和传输命令', async () => {
    const { root, remote, head } = await fixture()
    const marker = join(root, '.git', 'transport-ran')
    const script = join(root, '.git', 'transport')
    await writeFile(script, `#!/bin/sh\nprintf escaped > '${marker}'\nexit 1\n`)
    await chmod(script, 0o700)
    await git(root, 'config', 'protocol.ext.allow', 'always')
    await git(root, 'config', `url.ext::${script}.insteadOf`, remote)
    const gateway = new GitCliPushGateway(null)
    expect(
      await gateway.inspect({
        worktreePath: root,
        remoteUrl: remote,
        headBranch: 'ai/ticket-push',
      }),
    ).toMatchObject({ ok: true, value: { state: 'absent' } })
    expect(
      await gateway.push({
        worktreePath: root,
        remoteUrl: remote,
        headBranch: 'ai/ticket-push',
        headSha: head,
      }),
    ).toMatchObject({ ok: true, value: { headSha: head } })
    expect(await readFile(marker, 'utf8').catch(() => 'ABSENT')).toBe('ABSENT')
  })
  it('受控推送不执行 workspace 中的 pre-push hook', async () => {
    const { root, remote, head } = await fixture()
    const marker = join(root, '.git', 'hook-ran')
    const hook = join(root, '.git', 'hooks', 'pre-push')
    await writeFile(hook, `#!/bin/sh\nprintf escaped > '${marker}'\nexit 1\n`)
    await chmod(hook, 0o700)
    const pushed = await new GitCliPushGateway(null).push({
      worktreePath: root,
      remoteUrl: remote,
      headBranch: 'ai/ticket-push',
      headSha: head,
    })
    expect(pushed).toMatchObject({ ok: true, value: { headSha: head } })
    expect(await readFile(marker, 'utf8').catch(() => 'ABSENT')).toBe('ABSENT')
  })
  it('推送准确 SHA，重复投递幂等，不覆盖已存在的不同 SHA', async () => {
    const { root, remote, head } = await fixture()
    const gateway = new GitCliPushGateway(null)
    const first = await gateway.push({
      worktreePath: root,
      remoteUrl: remote,
      headBranch: 'ai/ticket-push',
      headSha: head,
    })
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error(first.error.detail)
    expect(first.value).toMatchObject({ headSha: head, created: true })

    const again = await gateway.push({
      worktreePath: root,
      remoteUrl: remote,
      headBranch: 'ai/ticket-push',
      headSha: head,
    })
    expect(again.ok).toBe(true)
    if (again.ok) expect(again.value.created).toBe(false)

    await writeFile(join(root, 'second.txt'), 'second\n')
    await git(root, 'add', '-A')
    await git(root, 'commit', '-m', 'second')
    const next = await git(root, 'rev-parse', 'HEAD')
    const conflict = await gateway.push({
      worktreePath: root,
      remoteUrl: remote,
      headBranch: 'ai/ticket-push',
      headSha: next,
    })
    expect(conflict.ok).toBe(false)
    if (!conflict.ok) expect(conflict.error.kind).toBe('CONFLICT')
  })

  it('浅历史不能证明非祖先，不覆盖远端；补全历史后可快进', async () => {
    const { root, remote, head } = await fixture()
    const parent = await git(root, 'rev-parse', `${head}~1`)
    const branch = 'ai/ticket-push'
    await git(
      root,
      'push',
      remote,
      `${parent}:refs/heads/${branch}`,
      `${head}:refs/heads/candidate`,
    )
    const shallow = join(dirname(root), 'shallow')
    await git(
      root,
      'clone',
      '--depth=1',
      '--no-single-branch',
      '--branch',
      'candidate',
      remote,
      shallow,
    )
    const gateway = new GitCliPushGateway(null)
    const input = {
      worktreePath: shallow,
      remoteUrl: remote,
      headBranch: branch,
      headSha: head,
      expectedParentSha: parent,
    }

    expect(await git(shallow, 'rev-parse', '--is-shallow-repository')).toBe('true')
    await expect(git(shallow, 'merge-base', '--is-ancestor', parent, head)).rejects.toMatchObject({
      code: 1,
    })
    expect(await gateway.push(input)).toMatchObject({
      ok: false,
      error: { kind: 'HARNESS_UNAVAILABLE' },
    })
    expect(await gateway.inspect(input)).toMatchObject({ ok: true, value: { headSha: parent } })

    await git(shallow, 'fetch', '--unshallow', remote, 'candidate')
    expect(await gateway.push(input)).toMatchObject({ ok: true, value: { headSha: head } })
  })

  it('受控推送仍可读取 legacy linked worktree 的对象库', async () => {
    const { root, remote, head } = await fixture()
    const linked = join(root, '..', 'linked')
    await git(root, 'worktree', 'add', '-b', 'ai/legacy', linked, head)
    expect(
      await new GitCliPushGateway(null).push({
        worktreePath: linked,
        remoteUrl: remote,
        headBranch: 'ai/legacy',
        headSha: head,
      }),
    ).toMatchObject({ ok: true, value: { headSha: head, created: true } })
  })

  it('拒绝非 ai/* 分支与短 SHA', async () => {
    const { root, remote, head } = await fixture()
    const gateway = new GitCliPushGateway(null)
    const branch = await gateway.push({
      worktreePath: root,
      remoteUrl: remote,
      headBranch: 'main',
      headSha: head,
    })
    expect(branch.ok).toBe(false)
    const sha = await gateway.push({
      worktreePath: root,
      remoteUrl: remote,
      headBranch: 'ai/ticket-push',
      headSha: head.slice(0, 7),
    })
    expect(sha.ok).toBe(false)
  })

  it('允许从历史已知分支头集合单向快进，拒绝将远端回退至旧提交或覆盖外部提交 (#442)', async () => {
    const { root, remote, head: h1 } = await fixture()
    const gateway = new GitCliPushGateway(null)
    await git(root, 'push', remote, 'main')

    const r1 = await gateway.push({
      worktreePath: root,
      remoteUrl: remote,
      headBranch: 'ai/ticket-push',
      headSha: h1,
    })
    expect(r1.ok && r1.value).toMatchObject({ headSha: h1, created: true })

    await writeFile(join(root, 'feature.txt'), 'feature v2\n')
    await git(root, 'add', '-A')
    await git(root, 'commit', '-m', 'h2')
    const h2 = await git(root, 'rev-parse', 'HEAD')
    const r2 = await gateway.push({
      worktreePath: root,
      remoteUrl: remote,
      headBranch: 'ai/ticket-push',
      headSha: h2,
      expectedParentSha: h1,
    })
    expect(r2.ok && r2.value).toMatchObject({ headSha: h2, created: false })

    // 同一分支推进至 h3：仅凭 expectedParentSha=h1 会被拒绝，提供 expectedParentShas=[h1, h2] 可合法快进
    await writeFile(join(root, 'feature.txt'), 'feature v3\n')
    await git(root, 'add', '-A')
    await git(root, 'commit', '-m', 'h3')
    const h3 = await git(root, 'rev-parse', 'HEAD')

    const rewind = await gateway.push({
      worktreePath: root,
      remoteUrl: remote,
      headBranch: 'ai/ticket-push',
      headSha: h1,
      expectedParentShas: [h1, h2],
    })
    expect(rewind.ok).toBe(false)
    if (!rewind.ok) {
      expect(rewind.error.kind).toBe('CONFLICT')
      expect(rewind.error.detail).toContain('fast-forward 后代')
    }
    const afterRewind = await gateway.inspect({
      worktreePath: root,
      remoteUrl: remote,
      headBranch: 'ai/ticket-push',
    })
    expect(afterRewind.ok && afterRewind.value.headSha).toBe(h2)

    const forward = await gateway.push({
      worktreePath: root,
      remoteUrl: remote,
      headBranch: 'ai/ticket-push',
      headSha: h3,
      expectedParentSha: h1,
      expectedParentShas: [h2, h1],
    })
    expect(forward.ok && forward.value).toMatchObject({ headSha: h3, created: false })

    // 外部提交占据远端且不在 expectedParentShas 中：即使也是祖先也拒绝覆盖
    await writeFile(join(root, 'external.txt'), 'external\n')
    await git(root, 'add', '-A')
    await git(root, 'commit', '-m', 'external')
    const hExt = await git(root, 'rev-parse', 'HEAD')
    await git(root, 'push', remote, `${hExt}:refs/heads/ai/ticket-push`)

    await writeFile(join(root, 'feature.txt'), 'feature v4\n')
    await git(root, 'add', '-A')
    await git(root, 'commit', '-m', 'h4')
    const h4 = await git(root, 'rev-parse', 'HEAD')
    const blockedExternal = await gateway.push({
      worktreePath: root,
      remoteUrl: remote,
      headBranch: 'ai/ticket-push',
      headSha: h4,
      expectedParentShas: [h3, h2, h1],
    })
    expect(blockedExternal.ok).toBe(false)
    if (!blockedExternal.ok) {
      expect(blockedExternal.error.kind).toBe('CONFLICT')
      expect(blockedExternal.error.detail).toContain(hExt)
    }
  })

  it('inspectRemoteBranchDrift 当本地已超前包含远端祖先纯基线合并时返回 local_ahead', async () => {
    const { root, remote, head: h1 } = await fixture()
    await git(root, 'remote', 'add', 'origin', remote)
    await git(root, 'push', 'origin', 'main')
    await git(root, 'push', 'origin', `${h1}:refs/heads/ai/ticket-push`)

    // 模拟 base 更新并通过 merge-base 同步为 h2 推上远端，再在本地产生 h3
    await git(root, 'checkout', 'main')
    await writeFile(join(root, 'upstream.txt'), 'upstream\n')
    await git(root, 'add', 'upstream.txt')
    await git(root, 'commit', '-m', 'upstream')
    await git(root, 'push', 'origin', 'main')
    await git(root, 'checkout', 'ai/ticket-push')
    await git(root, 'merge', '--no-edit', '--no-ff', 'main')
    const h2 = await git(root, 'rev-parse', 'HEAD')
    await git(root, 'push', 'origin', `${h2}:refs/heads/ai/ticket-push`)

    await writeFile(join(root, 'feature.txt'), 'local ahead h3\n')
    await git(root, 'add', 'feature.txt')
    await git(root, 'commit', '-m', 'h3')
    const h3 = await git(root, 'rev-parse', 'HEAD')

    const drift = await inspectRemoteBranchDrift({
      worktreePath: root,
      remoteUrl: remote,
      baseBranch: 'main',
      headBranch: 'ai/ticket-push',
      localHeadSha: h3,
      previousPushedHeadSha: h1,
      token: null,
    })
    expect(drift.ok && drift.value).toMatchObject({
      status: 'local_ahead',
      remoteHeadSha: h2,
    })
  })
})
