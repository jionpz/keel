import { expect, it, vi } from 'vitest'
import { err, makeError, ok, type Result } from '../contracts/errors.js'
import type { PullRequestInput } from '../contracts/git-provider.js'
import { GitHubProvider } from './github-provider.js'

const input = {
  repoId: 'repo',
  remoteUrl: 'https://github.com/example/fixture.git',
  baseBranch: 'main',
  headBranch: 'ai/fixture',
  expectedHeadSha: 'a'.repeat(40),
  title: 'fixture',
  body: 'fixture text',
} satisfies PullRequestInput

const target = {
  repoId: input.repoId,
  remoteUrl: input.remoteUrl,
  baseBranch: input.baseBranch,
  headBranch: input.headBranch,
  expectedHeadSha: input.expectedHeadSha,
}
const apiRoot = 'https://github-api.fixture.invalid'
const pullUrl = 'https://github.com/example/fixture/pull/5'
const readOrWrite = (init?: RequestInit) => init?.method ?? 'GET'

it('先查已有 PR、解析发送凭据，再核验实际创建动作；中途失权不发送 POST', async () => {
  const steps: string[] = []
  let tokenReads = 0
  let canSend = true
  const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
    steps.push(readOrWrite(init))
    if (readOrWrite(init) !== 'GET') throw new Error('不能发送创建请求')
    // 模拟后台刷新后本次写请求重新解析凭据；校验不能提前到该异步边界之前。
    await provider.refreshHostCredential('github.com', async () => undefined)
    return Response.json([])
  })
  const provider: GitHubProvider = new GitHubProvider({
    apiRoot,
    tokenResolver: async () => {
      steps.push('token')
      tokenReads++
      if (tokenReads === 2) canSend = false
      return 'fixture-token'
    },
    fetchFn,
  })
  const checkCurrentAuthority = vi.fn(async (): Promise<Result<void>> => {
    steps.push('current permit')
    return canSend ? ok(undefined) : err(makeError('CONFLICT', '合成许可已失效'))
  })
  const result = await provider.createPullRequest(input, { checkCurrentAuthority })
  expect(result).toMatchObject({
    ok: false,
    error: {
      kind: 'PR_DISPATCH_DENIED',
      retryable: false,
      cause: { kind: 'CONFLICT', detail: '合成许可已失效' },
    },
  })
  expect(checkCurrentAuthority).toHaveBeenCalledExactlyOnceWith(target)
  expect(fetchFn).toHaveBeenCalledOnce()
  expect(steps).toEqual(['token', 'GET', 'token', 'current permit'])
})

it('有准确的当前许可时只发送一次 PR 创建请求，不发送控制参数', async () => {
  const steps: string[] = []
  const fetchFn: typeof fetch = async (_url, init) => {
    steps.push(readOrWrite(init))
    if (readOrWrite(init) === 'GET') return Response.json([])
    expect(JSON.parse(String(init?.body))).toEqual({
      title: input.title,
      body: input.body,
      head: input.headBranch,
      base: input.baseBranch,
    })
    return Response.json({ number: 5, html_url: pullUrl }, { status: 201 })
  }
  const provider = new GitHubProvider({ apiRoot, token: 'fixture-token', fetchFn })
  const checkCurrentAuthority = vi.fn(async () => {
    steps.push('current permit')
    return ok(undefined)
  })
  expect(await provider.createPullRequest(input, { checkCurrentAuthority })).toEqual(
    ok({ number: 5, url: pullUrl, created: true }),
  )
  expect(checkCurrentAuthority).toHaveBeenCalledExactlyOnceWith(target)
  expect(steps).toEqual(['GET', 'current permit', 'POST'])
})

it('权限检查异常安全拒绝，不发送 POST 或传播异常详情', async () => {
  const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
    expect(readOrWrite(init)).toBe('GET')
    return Response.json([])
  })
  const provider = new GitHubProvider({ apiRoot, token: 'fixture-token', fetchFn })
  const result = await provider.createPullRequest(input, {
    async checkCurrentAuthority() {
      throw new Error('fixture private exception details')
    },
  })
  expect(result).toMatchObject({
    ok: false,
    error: { kind: 'PR_DISPATCH_DENIED', retryable: false },
  })
  expect(JSON.stringify(result)).not.toContain('fixture private exception')
  expect(fetchFn).toHaveBeenCalledOnce()
})

it('缺少进程内许可检查的写入口拒绝且不发请求', async () => {
  const fetchFn = vi.fn<typeof fetch>(async () => {
    throw new Error('缺少控制参数时不能发请求')
  })
  const provider = new GitHubProvider({ apiRoot, token: 'fixture-token', fetchFn })
  // 检查 JavaScript 无法用缺失的第二个参数绕过 fail-closed。
  expect(await Reflect.apply(provider.createPullRequest, provider, [input])).toMatchObject({
    ok: false,
    error: { kind: 'PR_DISPATCH_DENIED' },
  })
  expect(fetchFn).not.toHaveBeenCalled()
})

it('已有准确 PR 只复用远端事实，不请求新动作的许可或发 POST', async () => {
  const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
    expect(readOrWrite(init)).toBe('GET')
    return Response.json([
      {
        number: 5,
        state: 'open',
        html_url: pullUrl,
        head: {
          ref: input.headBranch,
          sha: input.expectedHeadSha,
          repo: { full_name: 'example/fixture' },
        },
        base: { ref: input.baseBranch },
      },
    ])
  })
  const provider = new GitHubProvider({ apiRoot, token: 'fixture-token', fetchFn })
  const checkCurrentAuthority = vi.fn(
    async (): Promise<Result<void>> => err(makeError('CONFLICT', '无新建授权')),
  )
  expect(await provider.createPullRequest(input, { checkCurrentAuthority })).toEqual(
    ok({ number: 5, url: pullUrl, created: false }),
  )
  expect(checkCurrentAuthority).not.toHaveBeenCalled()
  expect(fetchFn).toHaveBeenCalledOnce()
})
