import { expect, it, vi } from 'vitest'
import { err, makeError, ok } from '../../contracts/errors.js'
import { GitHubProvider } from '../../fact/github-provider.js'
import { createStopToken, type PollerDeps } from '../../ingress/poller.js'
import { createGitHubReadComponents, type GitHubReadOptions } from './github-read.js'
import type { ServiceHealthRecord } from './health.js'
import { runService } from './runtime.js'

it('延迟的旧心跳不吞同时间戳的 401+503，真实恢复扫描才清除错误列表', async () => {
  const now = () => '2026-12-18T22:00:00.000Z'
  const enterprise = 'github.example.test:8443'
  const repos = ['github.com', enterprise].map((host, i) => ({
    id: `repo-${i}`,
    remote_url: `https://${host}/acme/widget.git`,
    default_branch: 'main',
    issue_label: 'keel',
  }))
  let publicCode = 200
  let enterpriseCode = 401
  let allowDelayed!: () => void
  const delayed = new Promise<void>((resolve) => {
    allowDelayed = resolve
  })
  let delayedHeartbeat = false
  let priorFailures = 0
  let mixedRequested = false
  let healthyScan = false
  let otherRoleProgress = 0
  const ingressWrites: ServiceHealthRecord[] = []
  const stop = createStopToken()
  const provider = new GitHubProvider({
    tokenResolver: async () => 'test-token',
    fetchFn: async (url) => {
      const code = new URL(String(url)).host === enterprise ? enterpriseCode : publicCode
      return code === 200 ? Response.json([]) : new Response(null, { status: code })
    },
  })
  const deps: PollerDeps = {
    listRepos: async () => repos,
    listIssues: (repo) => provider.listOpenIssues(repo.remote_url, repo.issue_label),
    runIssue: async () => err(makeError('CONFLICT', 'test does not run issues')),
    managed: {
      preflight: async () => ok({ routePackagePath: 'test-route', scopePaths: ['*'] }),
      workflowStatus: async () => undefined,
    },
    reconcile: {
      listIngestedTasks: async () => [],
      issueState: async () => ok({ state: 'open', closedAt: null }),
      cancelTask: async () => err(makeError('CONFLICT', 'test does not cancel tasks')),
      redactDetail: (detail) => detail,
      now,
      log: () => undefined,
    },
    now,
    log: () => undefined,
  }
  const ingress = createGitHubReadComponents({
    checks: {} as GitHubReadOptions['checks'],
    issues: provider,
    pullRequestStates: provider,
    checkIntervalMs: 100,
    issueScanIntervalMs: 100,
    intake: { deps, intervalMs: 20, concurrency: 1, refreshCredential: async () => true },
  }).find((entry) => entry.name === 'ingress')
  if (ingress?.run === undefined) throw new Error('missing production ingress component')
  const runIngress = ingress.run
  const serving = runService({
    components: [
      {
        ...ingress,
        run: (ctx) =>
          runIngress({
            ...ctx,
            reportHealth(update) {
              const pending = ctx.reportHealth?.(update)
              if (
                (update.checkpoint?.unavailable_repo_ids as string[] | undefined)?.includes(
                  'repo-0',
                )
              )
                mixedRequested = true
              return pending ?? Promise.resolve()
            },
          }),
      },
      { name: 'outbox', intervalMs: 20, tick: async () => ({ worked: false }) },
    ],
    signals: { on: () => undefined, off: () => undefined },
    externalStop: stop,
    now,
    heartbeatMs: 5,
    onLog: () => undefined,
    async recordHealth(record) {
      if (record.component === 'outbox' && mixedRequested && record.status === 'RUNNING') {
        otherRoleProgress++
        return
      }
      if (record.component !== 'ingress') return
      // 第一次是 HTTP 401 的扫描结果；延迟紧接其后的周期心跳。
      if (record.reasonCode === 'AUTH_FAILED' && ++priorFailures === 2) {
        delayedHeartbeat = true
        publicCode = 503
        await delayed
      }
      ingressWrites.push(record)
    },
    async recordObservation(sample) {
      if (sample.role === 'ingress' && sample.status === 'RUNNING' && sample.scanCompleted)
        healthyScan = true
    },
  })
  const mixed = expect.objectContaining({
    status: 'DEGRADED',
    reasonCode: 'AUTH_FAILED',
    checkpoint: {
      missing_hosts: [],
      denied_repo_ids: ['repo-1'],
      unavailable_repo_ids: ['repo-0'],
    },
  })
  try {
    await vi.waitFor(() =>
      expect(delayedHeartbeat && mixedRequested && otherRoleProgress > 0).toBe(true),
    )
    // 新扫描已经产生结果，仍等同角色旧写；别的角色已经正常写入。
    expect(ingressWrites).not.toContainEqual(mixed)
    allowDelayed()
    await vi.waitFor(() => expect(ingressWrites.at(-1)).toEqual(mixed))
    expect(healthyScan).toBe(false)
    const firstMixed = ingressWrites.findIndex((r) =>
      (r.checkpoint?.unavailable_repo_ids as string[] | undefined)?.includes('repo-0'),
    )
    await vi.waitFor(() => expect(ingressWrites.length).toBeGreaterThan(firstMixed + 2))
    for (const record of ingressWrites.slice(firstMixed)) expect(record).toEqual(mixed)
    expect(healthyScan).toBe(false)
    publicCode = 200
    enterpriseCode = 200
    await vi.waitFor(() => {
      expect(healthyScan).toBe(true)
      expect(ingressWrites.at(-1)).toMatchObject({
        status: 'RUNNING',
        checkpoint: { denied_repo_ids: [], unavailable_repo_ids: [] },
      })
    })
  } finally {
    allowDelayed()
    stop.request()
    await serving
  }
})
