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
import { authorizeAction } from './action-authorization.js'
import { buildHighAutonomyDelegationPolicy } from './autonomy-policy.js'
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
    default_branch: 'main',
    remote_url: 'https://github.com/acme/app.git',
    local_path: '/workspace/app',
    route_package_path: VALID_ROUTE_FILE,
    autonomy_preset: 'high_autonomy',
    elevated_review: 'on',
    elevated_review_profile: 'prod',
    ...over,
  }
}

function preset(repo: ReadinessRepoRow = baseRepo()): DelegationPolicyVersion {
  return buildHighAutonomyDelegationPolicy({
    projectId: repo.id,
    remoteUrl: repo.remote_url,
    defaultBranch: repo.default_branch ?? 'main',
    owner: 'owner-a',
    now: NOW,
  })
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
    })
    expect(legacy.status).toBe('degraded')
    const consFinding = legacy.findings.find((f) => f.code === 'autonomy_conservative_mode')
    expect(consFinding?.severity).toBe('degraded')
    expect(consFinding?.requires_owner_confirmation).toBe(true)
    expect(consFinding?.remediation).toContain('keel managed policy-list --project')
    expect(consFinding?.remediation).not.toContain('--autonomy-owner')

    // 2. high_autonomy 无有效 policy
    const noPolicy = evaluateRepoReadiness({
      repo: baseRepo({ elevated_review: 'off' }),
      policies: [],
      routing,
      env: validEnv,
      now: NOW,
      hostTokenAvailable: true,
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
    })
    expect(backupMissing.status).toBe('degraded')
    expect(backupMissing.findings.some((f) => f.code === 'backup_model_unavailable')).toBe(true)
  })

  it('缺少可选配置不影响基础交付就绪，路线包缺失或版本不匹配分别报 blocker / degraded', () => {
    // 缺少可选验证契约但基础仓完全就绪 → status === 'ready'
    const deliveryPreset = preset()
    const onlyOptionalMissing = evaluateRepoReadiness({
      repo: baseRepo({ verification_contract: null }),
      policies: [
        {
          ...deliveryPreset,
          rules: deliveryPreset.rules.filter((rule) => !rule.actions.includes('*')),
        },
      ],
      routing,
      env: validEnv,
      now: NOW,
      hostTokenAvailable: true,
      availableBackupModels: new Set(['primary/model-1', 'backup/model-2']),
    })
    expect(onlyOptionalMissing.status).toBe('ready')
    expect(
      onlyOptionalMissing.findings
        .filter((f) => f.severity === 'optional_unavailable')
        .map((f) => f.code),
    ).toEqual(expect.arrayContaining(['verification_contract_unconfigured']))

    // 缺外部路线包 → 自动回退内置默认包（不阻塞、不降级 ready）
    const noRoute = evaluateRepoReadiness({
      repo: baseRepo({ route_package_path: null }),
      policies: [
        {
          ...deliveryPreset,
          rules: deliveryPreset.rules.filter((rule) => !rule.actions.includes('*')),
        },
      ],
      routing,
      env: validEnv,
      now: NOW,
      hostTokenAvailable: true,
      availableBackupModels: new Set(['primary/model-1', 'backup/model-2']),
    })
    expect(noRoute.status).toBe('ready')
    expect(noRoute.findings.some((f) => f.code === 'route_package_using_builtin_default')).toBe(
      true,
    )

    // 显式外部路线包损坏 → fail-closed 报 blocker（不回退内置默认包）
    const brokenRoute = evaluateRepoReadiness({
      repo: baseRepo({ route_package_path: join(TEMP_DIR, 'nonexistent-route.json') }),
      policies: [makePolicy()],
      routing,
      env: validEnv,
      now: NOW,
      hostTokenAvailable: true,
    })
    expect(brokenRoute.status).toBe('blocker')
    expect(brokenRoute.findings.some((f) => f.code === 'route_package_unreadable')).toBe(true)

    // 外部包来源与环境 jstack 版本不同 → optional_unavailable 提示（不降级 ready）
    const mismatch = evaluateRepoReadiness({
      repo: baseRepo(),
      policies: [makePolicy()],
      routing,
      env: validEnv,
      now: NOW,
      hostTokenAvailable: true,
      jstackVersion: '2.0.0',
    })
    expect(mismatch.findings.find((f) => f.code === 'jstack_version_mismatch')?.severity).toBe(
      'optional_unavailable',
    )
  })

  it('Git 2.34.1 在不具备 merge-tree --write-tree 时判定就绪且不诱导升级 OS', async () => {
    const query: QueryFn = async (sql) => {
      if (sql.includes('FROM repo')) return [baseRepo() as unknown as Row]
      if (sql.includes('FROM managed_delegation_policy')) return [{ body: preset() }]
      return []
    }
    const report = await collectAutonomyReadinessWithQuery(query, {
      env: validEnv,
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

  it('策略有效不等于当前仓库动作可用；仅本地交付不由远程范围降级', () => {
    const configured = baseRepo()
    const assess = (
      policies: readonly DelegationPolicyVersion[],
      target: 'branch_ready' | 'pr_ready' | 'merged' = 'merged',
    ) =>
      evaluateRepoReadiness({
        repo: configured,
        policies,
        routing,
        env: validEnv,
        now: NOW,
        hostTokenAvailable: true,
        readFileFn: () => JSON.stringify(fixtureRoutePackage({ completionTarget: target })),
      })
    const activeUnrelated = assess([makePolicy()])
    expect(activeUnrelated.status).toBe('degraded')
    expect(activeUnrelated.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'delegation_scope_push_and_pr', severity: 'degraded' }),
        expect.objectContaining({ code: 'delegation_scope_merge_pr', severity: 'degraded' }),
        expect.objectContaining({
          code: 'delegation_scope_supervisor_recovery',
          severity: 'optional_unavailable',
        }),
      ]),
    )
    const oldBase = preset({ ...configured, default_branch: 'legacy' })
    expect(
      assess([oldBase]).findings.find((f) => f.code === 'delegation_scope_merge_pr'),
    ).toMatchObject({ severity: 'degraded' })
    expect(
      assess([preset({ ...configured, id: 'different-project' })]).findings.map((f) => f.code),
    ).toContain('delegation_policy_missing')
    expect(
      assess([preset()], 'pr_ready').findings.some((f) => f.code === 'delegation_scope_merge_pr'),
    ).toBe(false)
    for (const code of ['delegation_scope_push_and_pr', 'delegation_scope_merge_pr']) {
      const branch = assess([makePolicy()], 'branch_ready')
      expect(branch.findings.some((f) => f.code === code)).toBe(false)
      expect(branch.status).toBe('ready')
    }
  })

  it('策略范围覆盖不伪造放行；按实报限制和当前有效版本', () => {
    const policy = preset()
    const verify = (policies: readonly DelegationPolicyVersion[]) =>
      evaluateRepoReadiness({
        repo: baseRepo(),
        policies,
        routing,
        env: validEnv,
        now: NOW,
        hostTokenAvailable: true,
      })
    const reports = verify([policy]).findings
    expect(reports.find((f) => f.code === 'delegation_scope_push_and_pr')?.fact).toContain(
      '实际工作分支和更严规则尚需匹配',
    )
    expect(reports.find((f) => f.code === 'delegation_scope_supervisor_recovery')?.fact).toContain(
      '具体故障与任务未验证',
    )
    expect(reports.find((f) => f.code === 'delegation_scope_merge_pr')).toMatchObject({
      fact: expect.stringContaining('不是执行许可'),
      remediation: expect.stringContaining('GitHub 权限、分支保护与检查结果未验证'),
    })
    const merge = policy.rules.find((r) => r.actions.includes('merge_pr'))
    if (!merge) throw new Error('缺 fixture merge')
    const request = {
      project_id: policy.project_id,
      action: 'merge_pr',
      environment: 'production',
      reversibility: 'partially_reversible',
      affected_resources: [baseRepo().remote_url, 'base:main'],
      now: NOW,
    } as const
    expect(authorizeAction(request, [policy])).toMatchObject({
      ok: false,
      reason: expect.stringContaining('缺少'),
    })
    const denied = makePolicy({
      policy_id: 'narrow-deny',
      rules: [{ ...merge, id: 'deny-exact', mode: 'deny' }],
    })
    expect(
      verify([policy, denied]).findings.find((f) => f.code === 'delegation_scope_merge_pr'),
    ).toMatchObject({ severity: 'degraded', fact: expect.stringContaining('明确拒绝') })
    expect(
      verify([policy, { ...denied, superseded_by: policy.id }]).findings.find(
        (f) => f.code === 'delegation_scope_merge_pr',
      ),
    ).toMatchObject({ fact: expect.stringContaining('不是执行许可') })
    expect(verify([{ ...policy, approved_by_owner: ' ' }]).findings.map((f) => f.code)).toContain(
      'delegation_policy_expired',
    )
    const wildcard = makePolicy({
      rules: [{ ...merge, id: 'wildcard', resource_selectors: ['*'] }],
    })
    expect(
      verify([wildcard]).findings.find((f) => f.code === 'delegation_scope_merge_pr'),
    ).toMatchObject({ severity: 'degraded', fact: expect.stringContaining('含通配符') })
    const tooFew = {
      ...policy,
      rules: policy.rules.map((r) =>
        r.actions.includes('push_and_pr')
          ? { ...r, impact_limits: { ...r.impact_limits, max_affected_resources: 2 } }
          : r,
      ),
    }
    expect(
      verify([tooFew]).findings.find((f) => f.code === 'delegation_scope_push_and_pr'),
    ).toMatchObject({ severity: 'degraded' })
  })

  it('实际工作分支有更严规则时，仓级候选只标未核验，不声明获准', () => {
    const policy = preset()
    const repo = baseRepo()
    const push = policy.rules.find((r) => r.actions.includes('push_and_pr'))
    if (!push) throw new Error('缺 fixture push')
    const restricted = {
      ...policy,
      id: '44444444-4444-4444-8444-444444444444',
      policy_id: 'restricted-topic',
      rules: [
        {
          ...push,
          id: 'owner-only-topic',
          mode: 'deny' as const,
          resource_selectors: [repo.remote_url, 'base:main', 'branch:restricted'],
        },
      ],
    }
    const policies = [policy, restricted]
    const diagnosis = evaluateRepoReadiness({
      repo,
      policies,
      routing,
      env: validEnv,
      now: NOW,
      hostTokenAvailable: true,
    })
    expect(diagnosis.status).toBe('ready') // 仅配置健康，不是某分支已授权。
    expect(diagnosis.findings).toContainEqual(
      expect.objectContaining({
        code: 'delegation_scope_push_and_pr',
        severity: 'unverified',
        fact: expect.stringContaining('更严规则尚需匹配'),
      }),
    )
    expect(
      authorizeAction(
        {
          project_id: repo.id,
          action: 'push_and_pr',
          environment: 'production',
          reversibility: 'reversible',
          affected_resources: [repo.remote_url, 'base:main', 'branch:restricted'],
          available_evidence: ['diff', 'verify', 'review'],
          now: NOW,
        },
        policies,
      ),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('deny') })
    const unknown = evaluateRepoReadiness({
      repo: { ...repo, default_branch: null },
      policies,
      routing,
      env: validEnv,
      now: NOW,
    })
    expect(unknown.findings).toContainEqual(
      expect.objectContaining({
        code: 'delegation_scope_push_and_pr',
        severity: 'unverified',
        fact: expect.stringContaining('默认分支未知'),
      }),
    )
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
      if (sql.includes('FROM managed_delegation_policy')) return [{ body: policyRow }]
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
      expect(apiReadiness.repos[0]?.findings).toContainEqual(
        expect.objectContaining({
          code: 'delegation_scope_merge_pr',
          severity: 'degraded',
        }),
      )
    } finally {
      await close()
    }
  })
})
