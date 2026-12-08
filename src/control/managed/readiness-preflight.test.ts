import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createConsoleHandler, type QueryFn, type Row } from '../../cli/console.js'
import { collectDoctorReport } from '../../cli/doctor.js'
import { loadModelRoutingSettings } from '../../execution/model-routing.js'
import type { GitMergeProofCapability } from '../../fact/git-merge-proof.js'
import type { DelegationPolicyVersion } from '../../generated/managed.js'
import { listenTestServer } from '../../test-support/http-server.js'
import { fixtureRoutePackage } from '../../test-support/route-test-utils.js'
import {
  type AutonomyReadinessReport,
  ConfigFaultTracker,
  collectAutonomyReadinessWithQuery,
  evaluateRepoReadiness,
  type ReadinessDecisionRow,
  type ReadinessRepoRow,
  summarizeRepeatedInterruptions,
} from './readiness-preflight.js'

const NOW = '2026-12-08T12:00:00.000Z'
const TEMP_DIR = mkdtempSync(join(tmpdir(), 'keel-readiness-test-'))
const VALID_ROUTE_FILE = join(TEMP_DIR, 'route-package.json')
const VALID_PROFILES_FILE = join(TEMP_DIR, 'model-profiles.json')

const routePkg = fixtureRoutePackage({ completionTarget: 'merged' })
writeFileSync(VALID_ROUTE_FILE, JSON.stringify(routePkg), 'utf8')

writeFileSync(
  VALID_PROFILES_FILE,
  JSON.stringify({
    profiles: {
      prod: {
        omp: {
          stages: {
            execute: {
              model: 'primary/model-1',
              fallback_models: ['backup/model-2'],
            },
          },
          roles: {
            Reviewer: { model: 'primary/model-1' },
          },
        },
      },
      reviewer_only: {
        omp: {
          roles: {
            Reviewer: { model: 'primary/model-1' },
          },
        },
      },
    },
  }),
  'utf8',
)

afterAll(() => {
  rmSync(TEMP_DIR, { recursive: true, force: true })
})

function git234Cap(): GitMergeProofCapability {
  return {
    ready: true,
    gitBin: 'git',
    resolvedPath: '/usr/bin/git',
    versionText: 'git version 2.34.1',
    version: { raw: '2.34.1', major: 2, minor: 34, patch: 1 },
    mergeTreeWriteTreeSupported: false,
    isolatedOrtSupported: true,
    preferredMethod: 'isolated_ort_worktree',
    minimumRequiredVersion: '2.34.1',
    fingerprint: 'fp-2.34.1',
    probedAt: NOW,
    detail: 'Git 机械合并证明就绪（method=isolated_ort_worktree）',
  }
}

function makePolicy(over: Partial<DelegationPolicyVersion> = {}): DelegationPolicyVersion {
  return {
    schema_version: '1.0',
    id: '33333333-3333-4333-8333-333333333333',
    policy_id: 'high-autonomy-default',
    version: 1,
    project_id: '11111111-1111-4111-8111-111111111111',
    approved_by_owner: 'owner-a',
    approved_at: '2026-12-01T00:00:00.000Z',
    valid_from: '2026-12-01T00:00:00.000Z',
    rules: [
      {
        id: 'allow-merge',
        decision_kinds: ['approval'],
        actions: ['repo_pr_merge'],
        resource_selectors: ['*'],
        environments: ['production'],
        reversibility: 'reversible',
        impact_limits: {
          environments: ['production'],
          reversibilities: ['reversible'],
          max_affected_resources: 10,
        },
        budget_limits: {},
        required_evidence: [],
        required_checks: [],
        mode: 'delegated',
      },
    ],
    created_at: '2026-12-01T00:00:00.000Z',
    ...over,
  }
}

function baseRepo(over: Partial<ReadinessRepoRow> = {}): ReadinessRepoRow {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    provider: 'github',
    remote_url: 'https://github.com/acme/app.git',
    ingress_engine: 'managed',
    local_path: '/workspace/app',
    route_package_path: VALID_ROUTE_FILE,
    autonomy_preset: 'high_autonomy',
    elevated_review: 'on',
    elevated_review_profile: 'prod',
    ...over,
  }
}

describe('readiness-preflight · 自治配置就绪预检（#392）', () => {
  const validEnv = {
    KEEL_MODEL_PROFILES_FILE: VALID_PROFILES_FILE,
    KEEL_MODEL_PROFILE: 'prod',
    KEEL_MODEL_ALLOWLIST: 'primary/model-1,backup/model-2',
  }
  const routing = loadModelRoutingSettings(validEnv)

  it('覆盖旧仓 conservative、缺 policy、撤销、过期、缺加审与备用模型退化的分级诊断', () => {
    // 1. 旧仓升级仍为 conservative → degraded + requires_owner_confirmation
    const legacy = evaluateRepoReadiness({
      repo: baseRepo({ autonomy_preset: 'conservative', elevated_review: 'off' }),
      policies: [],
      routing,
      env: validEnv,
      now: NOW,
      hostTokenAvailable: true,
      systemicHealingConfigured: true,
    })
    expect(legacy.status).toBe('degraded')
    const consFinding = legacy.findings.find((f) => f.code === 'autonomy_conservative_mode')
    expect(consFinding?.severity).toBe('degraded')
    expect(consFinding?.requires_owner_confirmation).toBe(true)

    // 2. high_autonomy 无有效 policy
    const noPolicy = evaluateRepoReadiness({
      repo: baseRepo({ elevated_review: 'off' }),
      policies: [],
      routing,
      env: validEnv,
      now: NOW,
      hostTokenAvailable: true,
      systemicHealingConfigured: true,
    })
    expect(noPolicy.status).toBe('degraded')
    expect(noPolicy.findings.some((f) => f.code === 'delegation_policy_missing')).toBe(true)

    // 3. 授权被撤销
    const revoked = evaluateRepoReadiness({
      repo: baseRepo({ elevated_review: 'off' }),
      policies: [makePolicy({ revoked_at: '2026-12-02T00:00:00.000Z' })],
      routing,
      env: validEnv,
      now: NOW,
      hostTokenAvailable: true,
      systemicHealingConfigured: true,
    })
    expect(revoked.status).toBe('degraded')
    expect(revoked.findings.some((f) => f.code === 'delegation_policy_revoked')).toBe(true)

    // 4. 授权过期
    const expired = evaluateRepoReadiness({
      repo: baseRepo({ elevated_review: 'off' }),
      policies: [makePolicy({ valid_until: '2026-12-03T00:00:00.000Z' })],
      routing,
      env: validEnv,
      now: NOW,
      hostTokenAvailable: true,
      systemicHealingConfigured: true,
    })
    expect(expired.status).toBe('degraded')
    expect(expired.findings.some((f) => f.code === 'delegation_policy_expired')).toBe(true)

    // 5. 开启 elevated_review 但加审 profile 不可用 → blocker
    const badReview = evaluateRepoReadiness({
      repo: baseRepo({ elevated_review: 'on', elevated_review_profile: 'missing-prof' }),
      policies: [makePolicy()],
      routing,
      env: validEnv,
      now: NOW,
      hostTokenAvailable: true,
      systemicHealingConfigured: true,
    })
    expect(badReview.status).toBe('blocker')
    expect(badReview.findings.some((f) => f.code === 'elevated_review_profile_unavailable')).toBe(
      true,
    )

    // 6. 备用模型不可用而主模型正常 → degraded（非 blocker）
    const backupMissing = evaluateRepoReadiness({
      repo: baseRepo({ elevated_review: 'on' }),
      policies: [makePolicy()],
      routing,
      env: validEnv,
      now: NOW,
      hostTokenAvailable: true,
      availableBackupModels: new Set(['primary/model-1']),
      systemicHealingConfigured: true,
    })
    expect(backupMissing.status).toBe('degraded')
    expect(backupMissing.findings.some((f) => f.code === 'backup_model_unavailable')).toBe(true)
  })

  it('缺少可选跨仓路由/升级授权不影响基础交付就绪，路线包缺失或版本不匹配分别报 blocker / degraded', () => {
    // 缺可选系统自愈与升级授权，但基础仓完全就绪 → status === 'ready'
    const onlyOptionalMissing = evaluateRepoReadiness({
      repo: baseRepo(),
      policies: [
        makePolicy({
          rules: [
            {
              id: 'allow-pr',
              decision_kinds: ['approval'],
              actions: ['repo_pr_merge'],
              resource_selectors: ['src/*'],
              environments: ['production'],
              reversibility: 'reversible',
              impact_limits: {
                environments: ['production'],
                reversibilities: ['reversible'],
                max_affected_resources: 10,
              },
              budget_limits: {},
              required_evidence: [],
              required_checks: [],
              mode: 'delegated',
            },
          ],
        }),
      ],
      routing,
      env: validEnv,
      now: NOW,
      hostTokenAvailable: true,
      availableBackupModels: new Set(['primary/model-1', 'backup/model-2']),
      systemicHealingConfigured: false,
    })
    expect(onlyOptionalMissing.status).toBe('ready')
    expect(onlyOptionalMissing.findings.every((f) => f.severity === 'optional_unavailable')).toBe(
      true,
    )

    // 缺路线包 → blocker
    const noRoute = evaluateRepoReadiness({
      repo: baseRepo({ route_package_path: null }),
      policies: [makePolicy()],
      routing,
      env: validEnv,
      now: NOW,
      hostTokenAvailable: true,
    })
    expect(noRoute.status).toBe('blocker')
    expect(noRoute.findings.some((f) => f.code === 'route_package_missing')).toBe(true)

    // jstack 版本不匹配 → degraded
    const mismatch = evaluateRepoReadiness({
      repo: baseRepo(),
      policies: [makePolicy()],
      routing,
      env: validEnv,
      now: NOW,
      hostTokenAvailable: true,
      jstackVersion: '2.0.0',
      systemicHealingConfigured: true,
    })
    expect(mismatch.status).toBe('degraded')
    expect(mismatch.findings.some((f) => f.code === 'jstack_version_mismatch')).toBe(true)
  })

  it('Git 2.34.1 在不具备 merge-tree --write-tree 时判定就绪且不诱导升级 OS', async () => {
    const query: QueryFn = async (sql) => {
      if (sql.includes('FROM repo')) return [baseRepo() as unknown as Row]
      if (sql.includes('FROM managed_delegation_policy')) return [makePolicy() as unknown as Row]
      return []
    }
    const report = await collectAutonomyReadinessWithQuery(query, {
      env: { ...validEnv, KEEL_SYSTEMIC_TARGET_REPOS_JSON: '{"keel":"repo-2"}' },
      now: () => NOW,
      gitCapability: git234Cap(),
      resolveToken: async () => 'ghp_ok',
      availableBackupModels: new Set(['primary/model-1', 'backup/model-2']),
    })
    expect(report.git_capability.ready).toBe(true)
    expect(report.git_capability.preferredMethod).toBe('isolated_ort_worktree')
    expect(report.overall_status).toBe('ready')
    expect(report.repos[0]?.status).toBe('ready')
  })

  it('ConfigFaultTracker 对重复故障退避消抖，配置/Git 指纹变更后立即恢复重检', () => {
    const tracker = new ConfigFaultTracker({ minBackoffMs: 1000, maxBackoffMs: 8000 })
    const r1 = tracker.evaluate('repo-1', ['github_credential_missing'], 'fp-1', 10_000)
    expect(r1.emitCodes).toEqual(['github_credential_missing'])
    expect(r1.suppressedCodes).toEqual([])

    const r2 = tracker.evaluate('repo-1', ['github_credential_missing'], 'fp-1', 10_500)
    expect(r2.emitCodes).toEqual([])
    expect(r2.suppressedCodes).toEqual(['github_credential_missing'])

    const r3 = tracker.evaluate('repo-1', ['github_credential_missing'], 'fp-2', 10_600)
    expect(r3.emitCodes).toEqual(['github_credential_missing'])

    const r4 = tracker.evaluate('repo-1', [], 'fp-3', 11_000)
    expect(r4.recoveredCodes).toEqual(['github_credential_missing'])
  })

  it('summarizeRepeatedInterruptions 严格区分人工实际处置时间与等待时间', () => {
    const rows: ReadinessDecisionRow[] = [
      {
        request_id: 'req-1',
        decision_key: 'merge_gate',
        action_category: 'merge_gate',
        status: 'RESOLVED',
        created_at: '2026-12-08T10:00:00.000Z',
        updated_at: '2026-12-08T10:05:00.000Z',
        resolved_at: '2026-12-08T10:05:30.000Z',
      },
      {
        request_id: 'req-2',
        decision_key: 'merge_gate',
        action_category: 'merge_gate',
        status: 'PENDING',
        created_at: '2026-12-08T11:00:00.000Z',
      },
    ]
    const summary = summarizeRepeatedInterruptions(rows, '2026-12-08T12:00:00.000Z')
    expect(summary.human_attention.total_decisions).toBe(2)
    expect(summary.human_attention.total_human_action_ms).toBe(30_000)
    expect(summary.human_attention.total_human_wait_ms).toBe(5 * 60_000 + 60 * 60_000)
    expect(summary.repeated_interruptions[0]).toMatchObject({
      reason_code: 'merge_gate',
      count: 2,
      human_action_ms: 30_000,
      human_wait_ms: 65 * 60_000,
    })
  })

  it('CLI doctor 与 Console /api/readiness 对同一仓库返回一致的就绪投影', async () => {
    const repoRow = baseRepo({ remote_url: 'https://octocorp.ghe.com/acme/app.git' })
    const policyRow = makePolicy()
    const query: QueryFn = async (sql) => {
      if (sql.includes('FROM repo')) return [repoRow as unknown as Row]
      if (sql.includes('FROM managed_delegation_policy')) return [policyRow as unknown as Row]
      if (sql.includes('FROM managed_decision_request')) return []
      return []
    }
    const readinessOpts = {
      env: validEnv,
      now: () => NOW,
      gitCapability: git234Cap(),
      resolveToken: async () => 'ghe-tok',
      availableBackupModels: new Set(['primary/model-1', 'backup/model-2']),
      systemicHealingConfigured: true,
    }
    const readiness = await collectAutonomyReadinessWithQuery(query, readinessOpts)

    const cliReport = await collectDoctorReport('omp', {
      env: { ...validEnv, KEEL_MODEL: 'primary/model-1' },
      platform: 'linux',
      database: async () => ({ status: 'ready', worker_health_ready: true, detail: null }),
      githubRepos: async () => [{ remote_url: repoRow.remote_url }],
      githubToken: async () => 'ghe-tok',
      elevatedReviewRepos: async () => [],
      gitCapability: async () => git234Cap(),
      readinessReport: async () => readiness,
      run: (bin, args) =>
        bin === 'omp' && args[0] === 'models'
          ? { ok: true, output: JSON.stringify({ models: [{ selector: 'primary/model-1' }] }) }
          : { ok: true, output: `${bin} 2.34.1` },
    })

    const consoleToken = 'tok-readiness-test'
    const handler = createConsoleHandler({
      query,
      token: consoleToken,
      auth: { password: 'secret' },
      doctor: async () => cliReport,
      readinessOptions: readinessOpts,
    })
    const server = createServer((req, res) => {
      handler(req, res).catch(() => res.end())
    })
    const { baseUrl, fetch: serverFetch, close } = await listenTestServer(server)
    try {
      const loginRes = await serverFetch(`${baseUrl}/api/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-keel-console': consoleToken },
        body: JSON.stringify({ password: 'secret' }),
      })
      const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? ''
      const [apiReadinessRes, apiDoctorRes] = await Promise.all([
        serverFetch(`${baseUrl}/api/readiness`, { headers: { cookie } }),
        serverFetch(`${baseUrl}/api/doctor`, { headers: { cookie } }),
      ])
      expect(apiReadinessRes.status).toBe(200)
      expect(apiDoctorRes.status).toBe(200)
      const apiReadiness = (await apiReadinessRes.json()) as AutonomyReadinessReport
      const apiDoctor = (await apiDoctorRes.json()) as {
        autonomy_readiness?: AutonomyReadinessReport
      }
      expect(apiReadiness.repos.map((r) => ({ id: r.repo_id, status: r.status }))).toEqual(
        cliReport.autonomy_readiness?.repos.map((r) => ({ id: r.repo_id, status: r.status })),
      )
      expect(apiDoctor.autonomy_readiness?.repos).toEqual(cliReport.autonomy_readiness?.repos)
    } finally {
      await close()
    }
  })
})
