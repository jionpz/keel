import { beforeEach, describe, expect, it, vi } from 'vitest'
import { makeError } from '../../contracts/errors.js'
import { asRole } from '../../fact/db.js'
import { inspectPullRequest } from '../../fact/inspect-pull-request.js'
import { inspectWork } from './inspect-work.js'

vi.mock('../../fact/db.js', () => ({ asRole: vi.fn() }))
vi.mock('../../fact/inspect-pull-request.js', () => ({ inspectPullRequest: vi.fn() }))

const REPO_ID = '10000000-0000-0000-0000-000000000001'
const HEAD = 'a'.repeat(40)

beforeEach(() => vi.resetAllMocks())

function useRegistry(
  remoteUrls: readonly string[],
  readRows: (text: string) => readonly object[] = () => [],
) {
  const query = vi.fn().mockImplementation((text: string) => {
    if (text.includes("FROM repo WHERE provider='github'")) {
      return {
        rows: remoteUrls.map((remote_url, index) => ({
          id: index === 0 ? REPO_ID : `repo-${index}`,
          remote_url,
        })),
      }
    }
    return { rows: readRows(text) }
  })
  vi.mocked(asRole).mockImplementation(async (_role, fn) => fn({ query } as never))
  return query
}

describe('inspectWork 引用边界', () => {
  it.each([
    '1234',
    'ticket:not-a-uuid',
    `node:${REPO_ID}`,
    'https://github.com/Acme/Widget/pull/0',
    'https://github.com/Acme/Widget/pull/9007199254740993',
    'https://untrusted.example/Acme/Widget/pull/42',
    'https://github.com:8443/Acme/Widget/pull/42',
    'http://github.com/Acme/Widget/pull/42',
    'https://sample-user@github.com/Acme/Widget/pull/42',
    'https://github.com/Acme/../Acme/Widget/pull/42',
    'https://github.com/Acme/Widget/pull/42?secret=sample-value',
    'https://github.com/Acme/%57idget/pull/42',
    'https://github.com\\@github.example/Acme/Widget/pull/42',
  ])('非法引用不访问数据库或 GitHub（%s）', async (ref) => {
    const result = await inspectWork(ref)
    expect(result).toMatchObject({
      version: 1,
      ok: false,
      error: { reason: 'invalid_ref', kind: 'CONFIG_INVALID', retryable: false },
    })
    expect(JSON.stringify(result)).not.toContain(ref)
    expect(asRole).not.toHaveBeenCalled()
    expect(inspectPullRequest).not.toHaveBeenCalled()
  })

  it.each(['https://github.example:8444', 'http://github.example:8443', 'https://github.example'])(
    '其他端口或 scheme 不匹配同一仓库（%s）',
    async (origin) => {
      useRegistry(['https://github.example:8443/Acme/Widget.git'])
      expect(await inspectWork(`${origin}/Acme/Widget/pull/42`)).toMatchObject({
        ok: false,
        error: { reason: 'unregistered_repo' },
      })
      expect(inspectPullRequest).not.toHaveBeenCalled()
    },
  )

  it('用登记的 origin、端口和仓库大小写读取 PR', async () => {
    useRegistry(['https://github.example:8443/Acme/Widget.git'])
    const url = 'https://github.example:8443/Acme/Widget/pull/42'
    vi.mocked(inspectPullRequest).mockResolvedValue({
      ok: true,
      value: { number: 42, disposition: 'MERGED', headSha: HEAD, checks: {} },
    })
    expect(await inspectWork('https://GitHub.Example:8443/acme/widget/pull/42/')).toEqual({
      version: 1,
      ok: true,
      value: {
        kind: 'pr',
        ref: url,
        managed: null,
        pr: { number: 42, disposition: 'MERGED', headSha: HEAD, checks: {} },
        required_checks_source: 'none',
        binding: 'unmanaged',
      },
    })
    expect(inspectPullRequest).toHaveBeenCalledExactlyOnceWith({
      repoId: REPO_ID,
      remoteUrl: 'https://github.example:8443/Acme/Widget.git',
      number: 42,
      requiredChecks: [],
    })
  })

  it('仓库注册歧义时不查本地工作项，也不披露候选 ID', async () => {
    useRegistry(['git@github.com:Acme/Widget.git', 'https://github.com/acme/widget'])
    const result = await inspectWork('https://github.com/ACME/widget/pull/42')
    expect(result).toMatchObject({
      ok: false,
      error: { reason: 'ambiguous_repo', retryable: false },
    })
    expect(JSON.stringify(result)).not.toContain(REPO_ID)
    expect(inspectPullRequest).not.toHaveBeenCalled()
  })

  it('保留远端错误类别和可重试性，丢弃 provider detail 与 cause', async () => {
    useRegistry(['https://github.com/acme/widget.git'])
    vi.mocked(inspectPullRequest).mockResolvedValue({
      ok: false,
      error: makeError(
        'AUTH_FAILED',
        'private-provider-detail',
        makeError('NOT_FOUND', 'private-cause'),
      ),
    })
    const result = await inspectWork('https://github.com/acme/widget/pull/42')
    expect(result).toMatchObject({
      ok: false,
      error: { reason: 'pr_snapshot', kind: 'AUTH_FAILED', retryable: false },
    })
    expect(JSON.stringify(result)).not.toContain('private-')
  })

  it('保留 PR_READY 原始状态，远端缺失必需检查时等待对账', async () => {
    const repoUrl = 'https://github.com/acme/widget.git'
    const prUrl = 'https://github.com/acme/widget/pull/42'
    const taskId = '20000000-0000-0000-0000-000000000001'
    const targetId = '30000000-0000-0000-0000-000000000001'
    useRegistry([repoUrl], (text) => {
      if (text.includes('FROM managed_check_target')) {
        return [
          {
            id: targetId,
            task_id: taskId,
            remote_url: repoUrl,
            pr_url: prUrl,
            pr_number: 42,
            head_sha: HEAD,
            status: 'READY',
            last_observed_at: null,
            evidence_digest: null,
            required_checks: ['test'],
          },
        ]
      }
      if (text.includes('SELECT t.completion_target')) {
        return [
          {
            completion_target: 'pr_ready',
            status: 'PR_READY',
            last_error: null,
            current_stage: 'land',
            updated_at: new Date('2026-10-01T12:00:00.000Z'),
            retry_after: null,
            stage_attempt: null,
            stage_status: null,
            output_commit: null,
            evidence_digest: null,
            workflow_id: null,
          },
        ]
      }
      return []
    })
    vi.mocked(inspectPullRequest).mockResolvedValue({
      ok: true,
      value: {
        number: 42,
        disposition: 'OPEN',
        headSha: HEAD,
        checks: { test: { status: 'missing' } },
      },
    })
    expect(await inspectWork(prUrl)).toMatchObject({
      version: 1,
      ok: true,
      value: {
        binding: 'same_head',
        managed: {
          raw_status: 'PR_READY',
          lifecycle: 'WAITING',
          responsibility: 'delivery_gateway',
          evidence: { check_target: { id: targetId, head_sha: HEAD, status: 'READY' } },
        },
        pr: { checks: { test: { status: 'missing' } } },
      },
    })
  })
})
