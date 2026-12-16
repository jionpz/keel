import { execFile } from 'node:child_process'
import type { PoolClient } from 'pg'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { inspectWork } from '../control/managed/inspect-work.js'
import { asRole } from '../fact/db.js'
import { inspectInput, workMain } from './work.js'

vi.mock('../fact/db.js', () => ({ asRole: vi.fn() }))
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: vi.fn(() => {
    throw new Error('合成只读视图禁止子进程')
  }),
}))

const head = 'a'.repeat(40)
const ref = 'https://github.com/acme/widget/pull/42'
const remote = 'https://github.com/acme/widget.git'
const registered = { id: 'registered', remote_url: remote }

function fakeRegistry(rows: readonly { id: string; remote_url: string }[], expectedHead?: string) {
  const query = vi.fn(async (sql: string) => {
    if (sql.startsWith('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')) return {}
    if (sql.startsWith('SELECT id, remote_url FROM repo')) return { rows }
    if (
      sql.includes('FROM managed_check_target') &&
      sql.includes('WHERE repo_id=$1 AND pr_number=$2')
    ) {
      return {
        rows:
          expectedHead === undefined
            ? []
            : [
                {
                  task_id: 'fixture',
                  remote_url: remote,
                  pr_url: ref,
                  pr_number: 42,
                  head_sha: expectedHead,
                  base_branch: 'main',
                  required_checks: [],
                },
              ],
      }
    }
    if (sql.includes('FROM managed_ticket_task')) return { rows: [] }
    throw new Error('意外数据库调用（测试不执行 SQL）')
  })
  vi.mocked(asRole).mockImplementation(async (role, run) => {
    expect(role).toBe('keel_control')
    return run({ query } as unknown as PoolClient)
  })
  return query
}

function fakeFetch() {
  vi.stubEnv('KEEL_GITHUB_API_ROOTS', '')
  vi.stubEnv('KEEL_GITHUB_API_ROOT', 'https://api.github.com')
  vi.stubEnv('KEEL_GITHUB_TOKENS', 'github.com=fixture-only')
  const fetchFn = vi.fn<typeof fetch>(async () =>
    Response.json({
      data: {
        repository: {
          nameWithOwner: 'acme/widget',
          pullRequest: {
            number: 42,
            state: 'OPEN',
            headRefOid: head,
            baseRefName: 'main',
            isMergeQueueEnabled: true,
            isInMergeQueue: true,
            mergeQueueEntry: { state: 'AWAITING_CHECKS' },
          },
        },
      },
    }),
  )
  vi.stubGlobal('fetch', fetchFn)
  return fetchFn
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.mocked(asRole).mockReset()
})

describe('显式 queue 视图复用 CLI/MCP 已注册仓库的只读入口', () => {
  it('CLI 输出可用于合规等待，不把 group 冒充为 PR 检查', async () => {
    const query = fakeRegistry([registered], head)
    const fetchFn = fakeFetch()
    expect(inspectInput.safeParse({ ref, view: 'queue' }).success).toBe(true)
    for (const extra of [{ query: 'query fixture' }, { remoteUrl: remote }, { token: 'fixture' }]) {
      expect(inspectInput.safeParse({ ref, view: 'queue', ...extra }).success).toBe(false)
    }
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    await workMain(['inspect', ref, '--view', 'queue', '--json'])
    const output = stdout.mock.calls[0]?.[0]
    stdout.mockRestore()
    expect(JSON.parse(String(output))).toMatchObject({
      version: 1,
      ok: true,
      value: {
        headSha: head,
        branchCapability: 'enabled',
        membership: { state: 'queued', entryState: 'AWAITING_CHECKS' },
        mergeGroup: { state: 'group_unknown' },
      },
    })
    expect(query).toHaveBeenCalledTimes(4)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(fetchFn.mock.calls[0]?.[0]).toBe('https://api.github.com/graphql')
  })

  it('CLI 只显示确认限流的可读时间，不安排重试，也不泄露响应正文或凭据', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-16T02:00:00Z'))
    const query = fakeRegistry([registered], head)
    const fetchFn = fakeFetch().mockImplementation(async () =>
      Response.json({ message: 'fixture-only' }, { status: 429, headers: { 'retry-after': '40' } }),
    )
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    await workMain(['inspect', ref, '--view', 'queue', '--json'])
    const output = String(stdout.mock.calls[0]?.[0])
    stdout.mockRestore()
    expect(JSON.parse(output)).toEqual({
      version: 1,
      ok: true,
      value: {
        repository: 'github.com/acme/widget',
        number: 42,
        state: 'unavailable',
        reason: 'rate_limited',
        retryNotBefore: '2026-12-16T02:00:40.000Z',
        branchCapability: 'unknown',
        membership: { state: 'unknown' },
        mergeGroup: { state: 'group_unknown', reason: 'no_exact_group_binding' },
      },
    })
    expect(output).not.toContain('fixture-only')
    expect(query).toHaveBeenCalledTimes(4)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(execFile).not.toHaveBeenCalled()
  })

  it('已有 state/checks 仍走原视图，不引入 GraphQL 探测', async () => {
    fakeRegistry([registered], head)
    fakeFetch().mockImplementation(async (url) => {
      expect(url).toBe('https://api.github.com/repos/acme/widget/pulls/42')
      return Response.json({ number: 42, state: 'open', merged: false, head: { sha: head } })
    })
    expect(await inspectWork(ref, 'state')).toEqual({
      version: 1,
      ok: true,
      value: { number: 42, disposition: 'OPEN' },
    })
    expect(await inspectWork(ref, 'checks')).toEqual({
      version: 1,
      ok: true,
      value: { number: 42, disposition: 'OPEN', headSha: head, checks: {} },
    })
  })

  it('视图没有已配置凭据时不访问网络、不尝试原生 CLI 凭据', async () => {
    fakeRegistry([registered])
    const fetchFn = fakeFetch()
    for (const key of [
      'KEEL_GITHUB_TOKENS',
      'KEEL_GITHUB_TOKEN_GITHUB_COM',
      'KEEL_GITHUB_TOKEN',
      'GITHUB_TOKEN',
    ]) {
      vi.stubEnv(key, undefined)
    }
    vi.stubEnv('GH_TOKEN', 'fixture-disallowed-native-cli-token')
    expect(await inspectWork(ref, 'queue')).toMatchObject({
      ok: true,
      value: {
        state: 'unavailable',
        reason: 'query_unavailable',
        membership: { state: 'unknown' },
      },
    })
    expect(fetchFn).not.toHaveBeenCalled()
    expect(execFile).not.toHaveBeenCalled()
  })

  it('跨仓、重复注册和无效引用不走远端；不同 head 不能当成旧目标的正在等待', async () => {
    const fetchFn = fakeFetch()
    fakeRegistry([registered])
    expect(await inspectWork('https://github.com/acme/other/pull/42', 'queue')).toMatchObject({
      ok: false,
      error: { reason: 'unregistered_repo' },
    })
    fakeRegistry([registered, { ...registered, id: 'duplicate' }])
    expect(await inspectWork(ref, 'queue')).toMatchObject({
      ok: false,
      error: { reason: 'ambiguous_repo' },
    })
    expect(await inspectWork('https://github.com/acme/widget/issues/42', 'queue')).toMatchObject({
      ok: false,
      error: { reason: 'invalid_ref' },
    })
    expect(fetchFn).not.toHaveBeenCalled()
    fakeRegistry([registered], 'b'.repeat(40))
    expect(await inspectWork(ref, 'queue')).toMatchObject({
      ok: false,
      error: { kind: 'CONFLICT', reason: 'pr_snapshot' },
    })
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it('精确绑定 mergeQueueEntry.headCommit 时透出 mergeGroup 与组检查摘要', async () => {
    const groupHead = 'c'.repeat(40)
    fakeRegistry([registered], head)
    fakeFetch().mockImplementation(async () =>
      Response.json({
        data: {
          repository: {
            nameWithOwner: 'acme/widget',
            pullRequest: {
              number: 42,
              state: 'OPEN',
              headRefOid: head,
              baseRefName: 'main',
              isMergeQueueEnabled: true,
              isInMergeQueue: true,
              mergeQueueEntry: {
                state: 'AWAITING_CHECKS',
                position: 2,
                headCommit: {
                  oid: groupHead,
                  statusCheckRollup: {
                    state: 'FAILURE',
                    contexts: {
                      pageInfo: { hasNextPage: false },
                      nodes: [
                        {
                          __typename: 'CheckRun',
                          name: 'ci/merge-group',
                          status: 'COMPLETED',
                          conclusion: 'FAILURE',
                        },
                      ],
                    },
                  },
                },
              },
            },
          },
        },
      }),
    )
    const inspected = await inspectWork(ref, 'queue')
    expect(inspected).toMatchObject({
      version: 1,
      ok: true,
      value: {
        headSha: head,
        branchCapability: 'enabled',
        membership: { state: 'queued', entryState: 'AWAITING_CHECKS' },
        mergeGroup: {
          state: 'observed',
          headCommitOid: groupHead,
          position: 2,
          rollupState: 'FAILURE',
          checks: [
            {
              kind: 'check_run',
              name: 'ci/merge-group',
              status: 'COMPLETED',
              conclusion: 'FAILURE',
            },
          ],
          checksTruncated: false,
        },
      },
    })
  })
})
