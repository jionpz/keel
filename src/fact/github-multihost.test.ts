import { afterEach, describe, expect, it, vi } from 'vitest'
import { collectDoctorReport } from '../cli/doctor.js'
import { resolveIssueRedriveTarget } from '../cli/managed.js'
import { ok } from '../contracts/errors.js'
import { type PollerDeps, pollOnce } from '../ingress/poller.js'
import type { IssueState } from '../ingress/reconcile.js'
import {
  collectConfiguredGitHubSecrets,
  hostTokenEnvKey,
  parseHostTokenMap,
  resolveGitHubToken,
} from './github-auth.js'
import {
  apiRootForHost,
  apiRootForRemote,
  GitHubProvider,
  parseIssueUrl,
} from './github-provider.js'
import { isGheCloudHost, isGitHubHost, parseRemoteUrl } from './github-remote.js'

function mockResponse(
  status: number,
  body: unknown = {},
  headers: Record<string, string> = {},
): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    url: '',
    headers: new Headers(headers),
    text: async () => (body === null ? '' : JSON.stringify(body)),
  } as unknown as Response
}

describe('GitHub Enterprise 多主机路由与凭据隔离（#395）', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('支持 *.ghe.com 云数据驻留域名并推导出 api.<host>', () => {
    expect(isGheCloudHost('octocorp.ghe.com')).toBe(true)
    expect(isGheCloudHost('ghe.com')).toBe(false)
    expect(isGheCloudHost('octocorp.ghe.com.evil.com')).toBe(false)

    expect(isGitHubHost('octocorp.ghe.com')).toBe(true)
    expect(apiRootForHost('octocorp.ghe.com')).toBe('https://api.octocorp.ghe.com')

    const parsed = parseRemoteUrl('https://octocorp.ghe.com/acme/platform.git')
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(apiRootForRemote(parsed.value)).toBe('https://api.octocorp.ghe.com')
  })

  it('自定义 GHES 域名必须显式通过 KEEL_GITHUB_ENTERPRISE_HOSTS 启用', () => {
    vi.stubEnv('KEEL_GITHUB_ENTERPRISE_HOSTS', '')
    expect(isGitHubHost('git.corp.example')).toBe(false)
    expect(parseRemoteUrl('https://git.corp.example/acme/app.git').ok).toBe(false)

    vi.stubEnv('KEEL_GITHUB_ENTERPRISE_HOSTS', 'git.corp.example, ghe.internal:8443')
    expect(isGitHubHost('git.corp.example')).toBe(true)
    expect(isGitHubHost('ghe.internal:8443')).toBe(true)
    expect(isGitHubHost('gitlab.corp.example')).toBe(false)

    const portParsed = parseRemoteUrl('https://ghe.internal:8443/acme/app.git')
    expect(portParsed.ok).toBe(true)
    if (!portParsed.ok) return
    expect(portParsed.value.host).toBe('ghe.internal')
    expect(portParsed.value.authority).toBe('ghe.internal:8443')
    expect(portParsed.value.remoteUrl).toBe('https://ghe.internal:8443/acme/app.git')
    expect(apiRootForRemote(portParsed.value)).toBe('https://ghe.internal:8443/api/v3')

    const issueParsed = parseIssueUrl('https://ghe.internal:8443/acme/app/issues/42')
    expect(issueParsed.ok).toBe(true)
    if (!issueParsed.ok) return
    expect(issueParsed.value.remoteUrl).toBe('https://ghe.internal:8443/acme/app.git')
    expect(issueParsed.value.number).toBe(42)
  })

  it('严格凭据隔离：企业仓只有 GITHUB_TOKEN 时 fail-closed，多主机绝不交叉发送 token', async () => {
    const requestedUrls: { url: string; auth: string | null }[] = []
    const fetchFn: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers)
      requestedUrls.push({
        url: String(input),
        auth: headers.get('authorization'),
      })
      return mockResponse(200, {
        number: 1,
        title: 'ok',
        body: 'hi',
        labels: [],
        state: 'open',
        closed_at: null,
      })
    }

    // 仅设置公网 GITHUB_TOKEN 时，请求 octocorp.ghe.com 必须拒绝而非外泄公网 token
    vi.stubEnv('GITHUB_TOKEN', 'ghp_public_only_token')
    vi.stubEnv('KEEL_GITHUB_TOKEN', '')
    const isolatedProvider = new GitHubProvider({
      fetchFn,
      tokenResolver: (host) =>
        resolveGitHubToken(host, {
          env: { GITHUB_TOKEN: 'ghp_public_only_token' },
          runGh: async () => undefined,
        }),
    })
    const denied = await isolatedProvider.getIssue('https://octocorp.ghe.com/acme/repo.git', 1)
    expect(denied.ok).toBe(false)
    if (!denied.ok) expect(denied.error.kind).toBe('AUTH_FAILED')
    expect(requestedUrls).toEqual([])

    // 两个隔离 host + 各自的绑定 token，验证精确路由与 Authorization 隔离
    vi.stubEnv('KEEL_GITHUB_ENTERPRISE_HOSTS', 'git.corp.example')
    const multiEnv: NodeJS.ProcessEnv = {
      GITHUB_TOKEN: 'ghp_public_token_aaa',
      KEEL_GITHUB_TOKENS: JSON.stringify({
        'octocorp.ghe.com': 'ghp_ghe_cloud_token_bbb',
      }),
      KEEL_GITHUB_TOKEN_GIT_CORP_EXAMPLE: 'ghp_corp_ghes_token_ccc',
    }
    expect(hostTokenEnvKey('git.corp.example')).toBe('KEEL_GITHUB_TOKEN_GIT_CORP_EXAMPLE')
    expect(parseHostTokenMap(multiEnv.KEEL_GITHUB_TOKENS).get('octocorp.ghe.com')).toBe(
      'ghp_ghe_cloud_token_bbb',
    )
    expect(collectConfiguredGitHubSecrets(multiEnv)).toContain('ghp_ghe_cloud_token_bbb')
    expect(collectConfiguredGitHubSecrets(multiEnv)).toContain('ghp_corp_ghes_token_ccc')

    const multiProvider = new GitHubProvider({
      fetchFn,
      tokenResolver: (host) =>
        resolveGitHubToken(host, {
          env: multiEnv,
          runGh: async () => undefined,
        }),
    })
    const pub = await multiProvider.getIssue('https://github.com/acme/widget.git', 1)
    const cloud = await multiProvider.getIssue('https://octocorp.ghe.com/acme/widget.git', 1)
    const corp = await multiProvider.getIssue('https://git.corp.example/acme/widget.git', 1)
    expect(pub.ok).toBe(true)
    expect(cloud.ok).toBe(true)
    expect(corp.ok).toBe(true)
    expect(requestedUrls).toEqual([
      {
        url: 'https://api.github.com/repos/acme/widget/issues/1',
        auth: 'Bearer ghp_public_token_aaa',
      },
      {
        url: 'https://api.octocorp.ghe.com/repos/acme/widget/issues/1',
        auth: 'Bearer ghp_ghe_cloud_token_bbb',
      },
      {
        url: 'https://git.corp.example/api/v3/repos/acme/widget/issues/1',
        auth: 'Bearer ghp_corp_ghes_token_ccc',
      },
    ])
  })

  it('KEEL_GITHUB_API_ROOT 禁止同一 Provider 跨主机复用，KEEL_GITHUB_API_ROOTS 支持多主机独立映射', async () => {
    const requested: string[] = []
    const fetchFn: typeof fetch = async (input) => {
      requested.push(String(input))
      return mockResponse(200, {
        number: 1,
        title: 'ok',
        body: 'hi',
        labels: [],
        state: 'open',
        closed_at: null,
      })
    }

    vi.stubEnv('KEEL_GITHUB_API_ROOT', 'https://proxy.single.example/api/v3')
    const singleOverrideProvider = new GitHubProvider({ token: 'tok', fetchFn })
    expect((await singleOverrideProvider.getIssue('https://github.com/acme/w.git', 1)).ok).toBe(
      true,
    )
    const secondHost = await singleOverrideProvider.getIssue(
      'https://octocorp.ghe.com/acme/w.git',
      1,
    )
    expect(secondHost.ok).toBe(false)
    if (!secondHost.ok) expect(secondHost.error.kind).toBe('WORKSPACE_ERROR')

    vi.stubEnv('KEEL_GITHUB_API_ROOT', '')
    delete process.env.KEEL_GITHUB_API_ROOT
    vi.stubEnv(
      'KEEL_GITHUB_API_ROOTS',
      JSON.stringify({
        'github.com': 'https://stub-public.local',
        'octocorp.ghe.com': 'https://stub-ghe.local/api/v3',
      }),
    )
    const mappedProvider = new GitHubProvider({ token: 'tok', fetchFn })
    expect((await mappedProvider.getIssue('https://github.com/acme/w.git', 1)).ok).toBe(true)
    expect((await mappedProvider.getIssue('https://octocorp.ghe.com/acme/w.git', 1)).ok).toBe(true)
    expect(requested.slice(-2)).toEqual([
      'https://stub-public.local/repos/acme/w/issues/1',
      'https://stub-ghe.local/api/v3/repos/acme/w/issues/1',
    ])
  })

  it('跨源重定向立即拒绝，不向外部域名发送 Authorization', async () => {
    const calls: string[] = []
    const fetchFn: typeof fetch = async (input, init) => {
      calls.push(`${String(input)}|redirect=${init?.redirect ?? 'default'}`)
      return mockResponse(302, null, {
        location: 'https://evil.attacker.example/steal',
      })
    }
    const provider = new GitHubProvider({ token: 'ghp_sensitive_12345', fetchFn })
    const res = await provider.getIssue('https://octocorp.ghe.com/acme/widget.git', 7)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error.kind).toBe('AUTH_FAILED')
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('redirect=manual')
  })

  it('#589 隔离传输只跟随同源读取，不跟随写入或接受异源响应', async () => {
    const apiRoot = 'https://provider-fixture.invalid'
    const remoteUrl = 'https://github.com/acme/widget.git'
    const issuePath = '/repos/acme/widget/issues/7'
    const sameOrigin = `${apiRoot}${issuePath}?moved=1`
    const redirect = () => mockResponse(307, null, { location: sameOrigin })
    const issue = () => mockResponse(200, { number: 7, title: '合成问题' })
    const transport = (responses: readonly Response[]) => {
      const calls: { url: string; method: string | undefined; redirect: string | undefined }[] = []
      const provider = new GitHubProvider({
        apiRoot,
        token: 'synthetic-fixture-token',
        fetchFn: async (input, init) => {
          const response = responses[calls.length]
          calls.push({ url: String(input), method: init?.method, redirect: init?.redirect })
          if (response === undefined) throw new Error('隔离夹具收到计划外请求')
          return response
        },
      })
      return { provider, calls }
    }

    const allowedRead = transport([redirect(), issue()])
    expect(await allowedRead.provider.getIssue(remoteUrl, 7)).toMatchObject({ ok: true })
    expect(allowedRead.calls).toEqual([
      { url: `${apiRoot}${issuePath}`, method: 'GET', redirect: 'manual' },
      { url: sameOrigin, method: 'GET', redirect: 'manual' },
    ])

    const refusedWrite = transport([redirect()])
    expect(
      await refusedWrite.provider.mergePullRequest({
        repoId: 'synthetic-project',
        remoteUrl,
        prNumber: 7,
        mergeMethod: 'squash',
        expectedHeadSha: 'a'.repeat(40),
      }),
    ).toMatchObject({ ok: false, error: { kind: 'AUTH_FAILED' } })
    expect(refusedWrite.calls).toEqual([
      { url: `${apiRoot}/repos/acme/widget/pulls/7/merge`, method: 'PUT', redirect: 'manual' },
    ])

    const refusedChain = transport([redirect(), redirect()])
    expect(await refusedChain.provider.getIssue(remoteUrl, 7)).toMatchObject({
      ok: false,
      error: { kind: 'AUTH_FAILED' },
    })
    expect(refusedChain.calls).toHaveLength(2)

    const refusedOrigin = transport([{ ...issue(), url: 'https://other-fixture.invalid/response' }])
    expect(await refusedOrigin.provider.getIssue(remoteUrl, 7)).toMatchObject({
      ok: false,
      error: { kind: 'AUTH_FAILED' },
    })
    expect(refusedOrigin.calls).toHaveLength(1)
  })

  it('GHES 缺少 timeline 或 dependencies/blocked_by 返回 404/501 时优雅退回空列表，但必需检查不放行', async () => {
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input)
      if (url.includes('/timeline')) return mockResponse(404, { message: 'Not Found' })
      if (url.includes('/dependencies/blocked_by'))
        return mockResponse(501, { message: 'Not Implemented' })
      if (url.includes('/pulls/7')) {
        return mockResponse(200, {
          number: 7,
          state: 'open',
          merged: false,
          head: { ref: 'ai/fix-1', sha: 'a'.repeat(40) },
          base: { ref: 'main' },
        })
      }
      if (url.includes('/check-runs')) return mockResponse(501, { message: 'Not Implemented' })
      if (url.includes('/status'))
        return mockResponse(200, { sha: 'a'.repeat(40), statuses: [], total_count: 0 })
      return mockResponse(200, [])
    }

    const provider = new GitHubProvider({ token: 'ghp_ghes_token', fetchFn })
    const linked = await provider.listLinkedPullRequests(
      'https://github.corp.example/acme/widget.git',
      10,
    )
    expect(linked).toEqual({ ok: true, value: [] })

    const blocked = await provider.listOpenBlockingIssueNumbers(
      'https://github.corp.example/acme/widget.git',
      10,
    )
    expect(blocked).toEqual({ ok: true, value: [] })

    const checks = await provider.observeRequiredChecks({
      repoId: '11111111-1111-4111-8111-111111111111',
      remoteUrl: 'https://github.corp.example/acme/widget.git',
      prNumber: 7,
      requiredChecks: ['ci/test'],
      expectedHeadSha: 'a'.repeat(40),
      observedAt: '2026-12-08T00:00:00.000Z',
    })
    expect(checks.ok).toBe(false)
    if (!checks.ok) expect(checks.error.kind).toBe('HARNESS_UNAVAILABLE')
  })

  it('poller 扫描公网与企业同名 acme/widget#1 时不会在 claimed 去重集合互相覆盖', async () => {
    const driven: { repoId: string; issueUrl: string }[] = []
    const deps: PollerDeps = {
      listRepos: async () => [
        {
          id: 'repo-public',
          remote_url: 'https://github.com/acme/widget.git',
          default_branch: 'main',
          issue_label: 'keel',
          ingress_engine: 'managed',
          jstack_route_package_path: '/tmp/route.json',
          scope_paths: ['src/**'],
        },
        {
          id: 'repo-ghe',
          remote_url: 'https://octocorp.ghe.com/acme/widget.git',
          default_branch: 'main',
          issue_label: 'keel',
          ingress_engine: 'managed',
          jstack_route_package_path: '/tmp/route.json',
          scope_paths: ['src/**'],
        },
      ],
      listIssues: async () =>
        ok({
          issues: [
            { number: 1, title: 'same num', state: 'open', isPullRequest: false, labels: ['keel'] },
          ],
          truncated: false,
        }),
      managed: {
        preflight: async () => ok({ routePackagePath: '/tmp/route.json', scopePaths: ['src/**'] }),
        workflowStatus: async () => undefined,
      },
      runIssue: async (input) => {
        driven.push({ repoId: input.repoId, issueUrl: input.issueUrl })
        return ok({ created: true, workflowId: `wf-${input.repoId}` })
      },
      reconcile: {
        listIngestedTasks: async () => [],
        issueState: async () => ok<IssueState>({ state: 'open', closedAt: null }),
        cancelTask: async () =>
          ok({ advanced: true, transitionId: 'ManagedWorkflowCancelled', reason: null }),
        redactDetail: (detail) => detail,
        now: () => '2026-12-08T00:00:00.000Z',
        log: () => undefined,
      },
      now: () => '2026-12-08T00:00:00.000Z',
      log: () => undefined,
    }
    const round = await pollOnce(deps)
    expect(round.stats.scanned).toBe(2)
    expect(round.stats.driven).toBe(2)
    expect(driven).toEqual([
      { repoId: 'repo-public', issueUrl: 'https://github.com/acme/widget/issues/1' },
      { repoId: 'repo-ghe', issueUrl: 'https://octocorp.ghe.com/acme/widget/issues/1' },
    ])
  })

  it('resolveIssueRedriveTarget 拒绝同名仓库歧义，支持完整企业 URL / --host / --repo-id', () => {
    const repos = [
      {
        id: '11111111-1111-4111-8111-111111111111',
        remote_url: 'https://github.com/acme/widget.git',
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        remote_url: 'https://octocorp.ghe.com/acme/widget.git',
      },
    ]
    expect(() => resolveIssueRedriveTarget('acme/widget#5', repos)).toThrow(/歧义拒绝/)

    const byUrl = resolveIssueRedriveTarget('https://octocorp.ghe.com/acme/widget/issues/5', repos)
    expect(byUrl.repo.id).toBe('22222222-2222-4222-8222-222222222222')
    expect(byUrl.issueUrl).toBe('https://octocorp.ghe.com/acme/widget/issues/5')

    const byHost = resolveIssueRedriveTarget('acme/widget#5', repos, {
      host: 'octocorp.ghe.com',
    })
    expect(byHost.repo.id).toBe('22222222-2222-4222-8222-222222222222')

    const byId = resolveIssueRedriveTarget('acme/widget#5', repos, {
      repoId: '11111111-1111-4111-8111-111111111111',
    })
    expect(byId.issueUrl).toBe('https://github.com/acme/widget/issues/5')
  })

  it('doctor 在仅有企业仓的环境探测企业 host，不要求拥有 github.com 凭据', async () => {
    const probedHosts: string[] = []
    const report = await collectDoctorReport('omp', {
      env: { KEEL_MODEL: 'm/1' },
      platform: 'linux',
      database: async () => ({ status: 'ready', worker_health_ready: true, detail: null }),
      elevatedReviewRepos: async () => [],
      githubRepos: async () => [{ remote_url: 'https://octocorp.ghe.com/acme/widget.git' }],
      githubToken: async (host) => {
        probedHosts.push(host)
        return host === 'octocorp.ghe.com' ? 'ghe-token-only' : undefined
      },
      run: (bin, args) => {
        if (bin === 'omp' && args[0] === 'models') {
          return { ok: true, output: JSON.stringify({ models: [{ selector: 'm/1' }] }) }
        }
        return { ok: true, output: `${bin} 2.34.1` }
      },
    })
    expect(probedHosts).toEqual(['octocorp.ghe.com'])
    expect(report.ok).toBe(true)
    expect(report.github).toEqual({
      host: 'octocorp.ghe.com',
      credential: 'available',
      hosts: [{ host: 'octocorp.ghe.com', credential: 'available' }],
    })
  })
})
