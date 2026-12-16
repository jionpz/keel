import { afterEach, describe, expect, it, vi } from 'vitest'
import { GitHubProvider } from './github-provider.js'

const head = 'a'.repeat(40)
const base = 'release/1.x'
const input = {
  repoId: 'registered',
  remoteUrl: 'https://github.com/acme/widget.git',
  number: 42,
  expected: { headSha: head, baseBranch: base },
}
const fixtureToken = 'fixture-queue-read-only'
const groupUnknown = { state: 'group_unknown', reason: 'no_exact_group_binding' }
const unknown = {
  state: 'unavailable',
  branchCapability: 'unknown',
  membership: { state: 'unknown' },
  mergeGroup: groupUnknown,
}

function body(pr: Record<string, unknown> = {}, slug = 'ACME/Widget') {
  return {
    data: {
      repository: {
        nameWithOwner: slug,
        pullRequest: {
          number: 42,
          state: 'OPEN',
          headRefOid: head,
          baseRefName: base,
          isMergeQueueEnabled: true,
          isInMergeQueue: true,
          mergeQueueEntry: { state: 'AWAITING_CHECKS' },
          ...pr,
        },
      },
    },
  }
}

function fixture(response: Response | Error, apiRoot = 'https://api.github.com') {
  const fetchFn = vi.fn<typeof fetch>(async (_url, _init) => {
    if (response instanceof Error) throw response
    return response
  })
  return { github: new GitHubProvider({ token: fixtureToken, apiRoot, fetchFn }), fetchFn }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('已注册的精确 PR 只读队列快照', () => {
  it('用固定 query 区分能力、成员、精确 mergeGroup 检查和未知分组，不回传响应文本', async () => {
    const groupHead = 'c'.repeat(40)
    const groupBase = 'd'.repeat(40)
    const { github, fetchFn } = fixture(
      Response.json(
        body({
          body: fixtureToken,
          mergeGroup: { headSha: head, status: 'success' },
          mergeQueueEntry: {
            state: 'AWAITING_CHECKS',
            position: 1,
            baseCommit: { oid: groupBase },
            headCommit: {
              oid: groupHead,
              statusCheckRollup: {
                state: 'PENDING',
                contexts: {
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    {
                      __typename: 'CheckRun',
                      name: 'ci/test',
                      status: 'COMPLETED',
                      conclusion: 'FAILURE',
                    },
                    { __typename: 'StatusContext', context: 'lint', state: 'PENDING' },
                  ],
                },
              },
            },
          },
        }),
      ),
    )
    const observed = await github.readPullRequestMergeQueue(input)
    expect(observed).toEqual({
      ok: true,
      value: {
        repository: 'github.com/acme/widget',
        number: 42,
        state: 'observed',
        headSha: head,
        baseBranch: base,
        branchCapability: 'enabled',
        membership: { state: 'queued', entryState: 'AWAITING_CHECKS' },
        mergeGroup: {
          state: 'observed',
          headCommitOid: groupHead,
          baseCommitOid: groupBase,
          position: 1,
          rollupState: 'PENDING',
          checks: [
            { kind: 'check_run', name: 'ci/test', status: 'COMPLETED', conclusion: 'FAILURE' },
            { kind: 'status_context', name: 'lint', status: 'PENDING', conclusion: null },
          ],
          checksTruncated: false,
        },
      },
    })
    expect(JSON.stringify(observed)).not.toContain(fixtureToken)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    const [url, init] = fetchFn.mock.calls[0] ?? []
    expect(url).toBe('https://api.github.com/graphql')
    expect(init?.method).toBe('POST')
    expect(init?.redirect).toBe('manual')
    const request = JSON.parse(String(init?.body))
    expect(request.variables).toEqual({ owner: 'acme', repo: 'widget', number: 42 })
    expect(request.query.trim()).toMatch(/^query KeelPullRequestMergeQueueExtended\(/)
    expect(request.query).not.toMatch(/\b(mutation|node|body|comments|mergeGroup)\b/)
    expect(Object.keys(request).sort()).toEqual(['query', 'variables'])
  })

  it('扩展字段在旧版 schema 不可用时安全回退基础 query，保持 group_unknown', async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          errors: [
            {
              message: "Field 'headCommit' doesn't exist on type 'MergeQueueEntry'",
              extensions: { code: 'undefinedField' },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(Response.json(body()))
    const github = new GitHubProvider({
      token: fixtureToken,
      apiRoot: 'https://api.github.com',
      fetchFn,
    })
    const observed = await github.readPullRequestMergeQueue(input)
    expect(observed).toEqual({
      ok: true,
      value: {
        repository: 'github.com/acme/widget',
        number: 42,
        state: 'observed',
        headSha: head,
        baseBranch: base,
        branchCapability: 'enabled',
        membership: { state: 'queued', entryState: 'AWAITING_CHECKS' },
        mergeGroup: { state: 'group_unknown', reason: 'query_field_unavailable' },
      },
    })
    expect(fetchFn).toHaveBeenCalledTimes(2)
    const fallbackReq = JSON.parse(String(fetchFn.mock.calls[1]?.[1]?.body))
    expect(fallbackReq.query.trim()).toMatch(/^query KeelPullRequestMergeQueue\(/)
    expect(fallbackReq.query).not.toMatch(/\b(headCommit|baseCommit|statusCheckRollup)\b/)
  })

  it('mergeGroup 检查名称包含配置凭据时脱敏拦截', async () => {
    const { github } = fixture(
      Response.json(
        body({
          mergeQueueEntry: {
            state: 'AWAITING_CHECKS',
            headCommit: {
              oid: 'c'.repeat(40),
              statusCheckRollup: {
                state: 'FAILURE',
                contexts: {
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    {
                      __typename: 'CheckRun',
                      name: `secret-${fixtureToken}`,
                      status: 'COMPLETED',
                      conclusion: 'FAILURE',
                    },
                  ],
                },
              },
            },
          },
        }),
      ),
    )
    const result = await github.readPullRequestMergeQueue(input)
    expect(result).toMatchObject({ ok: true, value: { ...unknown, reason: 'incomplete_response' } })
    expect(JSON.stringify(result)).not.toContain(fixtureToken)
  })

  it.each([
    [true, false, null, 'enabled', { state: 'not_queued' }],
    [false, false, null, 'disabled', { state: 'not_queued' }],
    [true, null, null, 'enabled', { state: 'unknown' }],
    [null, true, { state: 'QUEUED' }, 'unknown', { state: 'queued', entryState: 'QUEUED' }],
    [true, true, null, 'enabled', { state: 'queued', entryState: 'unknown' }],
    [true, true, { state: 'FUTURE' }, 'enabled', { state: 'queued', entryState: 'unknown' }],
    [true, false, { state: 'QUEUED' }, 'enabled', { state: 'unknown' }],
  ])(
    '分支=%s、入队=%s、条目=%j 分别建模，不补全未知的能力或入队',
    async (enabled, queued, entry, branchCapability, membership) => {
      const { github } = fixture(
        Response.json(
          body({
            isMergeQueueEnabled: enabled,
            isInMergeQueue: queued,
            mergeQueueEntry: entry,
          }),
        ),
      )
      expect(await github.readPullRequestMergeQueue(input)).toMatchObject({
        ok: true,
        value: { state: 'observed', branchCapability, membership, mergeGroup: groupUnknown },
      })
    },
  )

  it.each([
    ['另一个仓库', body({}, 'acme/other'), 'PROTOCOL_ERROR'],
    ['不同编号', body({ number: 43 }), 'PROTOCOL_ERROR'],
    ['关闭', body({ state: 'CLOSED' }), 'CONFLICT'],
    ['已合并', body({ state: 'MERGED' }), 'CONFLICT'],
    ['head 变化', body({ headRefOid: 'b'.repeat(40) }), 'CONFLICT'],
    ['目标分支变化', body({ baseRefName: 'main' }), 'CONFLICT'],
  ])('不采纳%s返回的入队信息', async (_case, response, kind) => {
    const { github, fetchFn } = fixture(Response.json(response))
    expect(await github.readPullRequestMergeQueue(input)).toMatchObject({
      ok: false,
      error: { kind },
    })
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['GraphQL 部分错误', () => Response.json({ ...body(), errors: [{ message: fixtureToken }] })],
    ['GraphQL 缺少 PR', () => Response.json({ data: { repository: null } })],
    ['缺少准确 SHA', () => Response.json(body({ headRefOid: null }))],
    ['互相矛盾的能力', () => Response.json(body({ isMergeQueueEnabled: false }))],
    ['403', () => Response.json({ message: fixtureToken }, { status: 403 })],
    ['404', () => Response.json({}, { status: 404 })],
    ['429', () => Response.json({}, { status: 429 })],
    ['不可解析响应', () => new Response('not-json')],
    ['请求异常', () => new Error(fixtureToken)],
    ['只读 POST 被重定向', () => Response.redirect('https://api.github.com/something-else')],
  ])('在%s时没有虚假否定或通过，也无额外请求', async (_case, response) => {
    const { github, fetchFn } = fixture(response())
    const result = await github.readPullRequestMergeQueue(input)
    expect(result).toMatchObject({ ok: true, value: unknown })
    expect(JSON.stringify(result)).not.toContain(fixtureToken)
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it.each([
    { status: 429, headers: { 'retry-after': '12' }, reason: 'rate_limited', seconds: 12 },
    {
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1797382819' },
      reason: 'rate_limited',
      seconds: 19,
    },
    {
      status: 403,
      headers: { 'retry-after': new Date(1_797_382_825_000).toUTCString() },
      reason: 'rate_limited',
      seconds: 25,
    },
    { status: 429, headers: {}, reason: 'rate_limited' },
    { status: 429, headers: { 'retry-after': '2027-01-01 GMT' }, reason: 'rate_limited' },
    { status: 403, headers: {}, reason: 'query_unavailable' },
    { status: 403, headers: { 'retry-after': 'invalid' }, reason: 'query_unavailable' },
    { status: 403, headers: { 'retry-after': '2027-01-01 GMT' }, reason: 'query_unavailable' },
    {
      status: 403,
      headers: { 'retry-after': new Date(Date.UTC(10000, 0, 1)).toUTCString() },
      reason: 'query_unavailable',
    },
  ])(
    'HTTP $status 的可证实限流时间不会成为队列状态或调度',
    async ({ status, headers, reason, seconds }) => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const requestedAt = new Date(1_797_382_800_000)
      vi.setSystemTime(requestedAt)
      const { github, fetchFn } = fixture(
        Response.json(
          { message: fixtureToken },
          {
            status,
            headers: Object.fromEntries(
              Object.entries(headers).filter(([, value]) => value !== undefined),
            ),
          },
        ),
      )
      const output = await github.readPullRequestMergeQueue(input)
      expect(output).toEqual({
        ok: true,
        value: {
          repository: 'github.com/acme/widget',
          number: 42,
          ...unknown,
          reason,
          ...(seconds === undefined
            ? {}
            : { retryNotBefore: new Date(requestedAt.getTime() + seconds * 1000).toISOString() }),
        },
      })
      expect(JSON.stringify(output)).not.toContain(fixtureToken)
      expect(fetchFn).toHaveBeenCalledTimes(1)
    },
  )

  it('缺少凭据时不发请求，拒绝不准确的输入，不回退代理或 GHES', async () => {
    const fetchFn = vi.fn<typeof fetch>()
    const provider = new GitHubProvider({ token: null, apiRoot: 'https://api.github.com', fetchFn })
    expect(await provider.readPullRequestMergeQueue(input)).toMatchObject({
      ok: true,
      value: unknown,
    })
    for (const number of [0, -1, 2_147_483_648]) {
      expect(await provider.readPullRequestMergeQueue({ ...input, number })).toMatchObject({
        ok: false,
        error: { kind: 'SCHEMA_VIOLATION' },
      })
    }
    const proxy = new GitHubProvider({
      token: fixtureToken,
      apiRoot: 'https://github.example.com/api',
      fetchFn,
    })
    for (const remoteUrl of [input.remoteUrl, 'https://github.example.com/acme/widget.git']) {
      expect(await proxy.readPullRequestMergeQueue({ ...input, remoteUrl })).toMatchObject({
        ok: true,
        value: { ...unknown, reason: 'unsupported_endpoint' },
      })
    }
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('响应中的 ref 字段也不能回传已配置的凭据', async () => {
    const { github } = fixture(Response.json(body({ baseRefName: fixtureToken })))
    const result = await github.readPullRequestMergeQueue({
      repoId: input.repoId,
      remoteUrl: input.remoteUrl,
      number: input.number,
    })
    expect(result).toMatchObject({ ok: true, value: unknown })
    expect(JSON.stringify(result)).not.toContain(fixtureToken)
  })

  it('标准 HTTPS GHE Cloud 使用本仓库的同源 API，其他 host 映射不可代用', async () => {
    const { github, fetchFn } = fixture(Response.json(body()), 'https://api.tenant.ghe.com')
    expect(
      await github.readPullRequestMergeQueue({
        ...input,
        remoteUrl: 'https://tenant.ghe.com/acme/widget.git',
      }),
    ).toMatchObject({
      ok: true,
      value: { repository: 'tenant.ghe.com/acme/widget', state: 'observed' },
    })
    expect(fetchFn).toHaveBeenCalledWith('https://api.tenant.ghe.com/graphql', expect.anything())
  })
})
