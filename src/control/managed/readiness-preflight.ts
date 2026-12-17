import { JSTACK_SOURCE } from '../../generated/managed.js'
/**
 * 自治配置就绪预检、Git 能力探测缓存、故障去重退避与人工注意力统计（#392）。
 *
 * 设计约束：
 *   - 唯一只读真相源：CLI `doctor`、`serve`、`register-repo` 与 Console `/api/doctor`、`/api/readiness`
 *     共用本模块，不新增独立配置事实表，不修改真实业务仓库。
 *   - 分级明确：区分 `blocker`（必需阻断）、`degraded`（可降级）、`optional_unavailable`
 *     （仅影响可选能力，绝不误报基础交付不可用）与 `ready`。
 *   - Git 2.34.1 兼容：当 `probeGitMergeProofCapability` 返回 `ready: true`（`isolated_ort_worktree`
 *     可用而 `merge-tree --write-tree` 不可用）时判定为 `ready`，绝不降级或诱导升级操作系统。
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { HARNESS_GATE_SUPPORT_MATRIX } from '../../execution/adapters/tier.js'
import {
  checkElevatedReviewProfiles,
  loadModelRoutingSettings,
  type ModelHarness,
  type ModelRoutingSettings,
} from '../../execution/model-routing.js'
import { asRole } from '../../fact/db.js'
import {
  type GitMergeProofCapability,
  probeGitMergeProofCapability,
} from '../../fact/git-merge-proof.js'
import { resolveGitHubToken } from '../../fact/github-auth.js'
import { parseRemoteUrl } from '../../fact/github-remote.js'
import type { DelegationPolicyVersion, JstackRoutePackage } from '../../generated/managed.js'
import { redactSecretsInText } from '../../shared/redact.js'
import { type RuntimeManifestStatus, readRuntimeIdentity } from '../../shared/runtime-version.js'
import { inspectActionPolicyScope } from './action-authorization.js'
import type { QueryRunner } from './autonomy-evaluation.js'
import { hasSupervisorRecoveryPolicyCandidate } from './decision-acceptor.js'
import { isDelegationPolicyActiveAt } from './decision-applicability.js'
import { DELEGATION_POLICY_SELECT } from './policy-store.js'
import { validateRoutePackage } from './route-protocol.js'
import { parseSystemicTargetReposJson } from './systemic-healing-policy.js'

export type ReadinessSeverity = 'blocker' | 'degraded' | 'optional_unavailable' | 'ready'

export interface ReadinessFinding {
  readonly repo_id: string | null
  readonly remote_url: string | null
  readonly host: string | null
  readonly code: string
  readonly severity: ReadinessSeverity
  readonly fact: string
  readonly impact: string
  readonly remediation: string
  readonly requires_owner_confirmation?: boolean
  readonly probed_at: string
}

export interface RepoReadinessProjection {
  readonly repo_id: string
  readonly remote_url: string
  readonly host: string | null
  readonly enabled: boolean
  readonly ingress_engine: string
  readonly autonomy_preset: string
  readonly status: 'ready' | 'degraded' | 'blocker'
  readonly config_fingerprint: string
  readonly findings: readonly ReadinessFinding[]
  readonly probed_at: string
}

export interface RepeatedInterruptionSummary {
  readonly reason_code: string
  readonly category: string
  readonly count: number
  readonly human_action_ms: number
  readonly human_wait_ms: number
  readonly latest_at: string
}

export interface HumanAttentionSummary {
  readonly total_decisions: number
  readonly total_human_action_ms: number
  readonly total_human_wait_ms: number
}

export interface AutonomyReadinessReport {
  readonly format: 'keel-readiness/v1'
  readonly probed_at: string
  readonly runtime_version: string
  readonly runtime_digest?: string | null
  readonly source_commit?: string | null
  readonly manifest_status?: RuntimeManifestStatus
  readonly git_capability: GitMergeProofCapability
  readonly overall_status: 'ready' | 'degraded' | 'blocker'
  readonly repos: readonly RepoReadinessProjection[]
  readonly repeated_interruptions: readonly RepeatedInterruptionSummary[]
  readonly human_attention: HumanAttentionSummary
}

export interface ReadinessRepoRow {
  readonly id: string
  readonly provider: string
  readonly remote_url: string
  readonly default_branch?: string | null
  readonly enabled?: boolean
  readonly ingress_engine?: string | null
  readonly local_path?: string | null
  readonly route_package_path?: string | null
  readonly autonomy_preset?: string | null
  readonly max_auto_merge_files?: number | null
  readonly verification_contract?: unknown
  readonly elevated_review?: string | null
  readonly elevated_review_profile?: string | null
  readonly protected_paths?: readonly string[] | null
}

export interface ReadinessDecisionRow {
  readonly request_id: string
  readonly decision_key: string
  readonly action_category: string
  readonly status: string
  readonly created_at: string
  readonly updated_at?: string | null
  readonly resolved_at?: string | null
  readonly explicit_action_ms?: number | null
}

export interface ProbeGitCapabilityOptions {
  readonly gitBin?: string
  readonly env?: NodeJS.ProcessEnv
  readonly forceRefresh?: boolean
  readonly timeoutMs?: number
}

/** 复用 Fact Plane 隔离夹具探测宿主 Git 能力（按二进制路径/版本/PATH 指纹缓存）。 */
export async function probeHostGitCapability(
  opts?: ProbeGitCapabilityOptions,
): Promise<GitMergeProofCapability> {
  return probeGitMergeProofCapability(opts)
}

export interface EvaluateRepoReadinessInput {
  readonly repo: ReadinessRepoRow
  readonly policies?: readonly DelegationPolicyVersion[]
  readonly routing: ReturnType<typeof loadModelRoutingSettings>
  readonly selectedHarness?: ModelHarness
  readonly reviewHarness?: ModelHarness
  readonly env?: NodeJS.ProcessEnv
  readonly now?: string
  readonly hostTokenAvailable?: boolean
  readonly availableBackupModels?: ReadonlySet<string>
  readonly systemicHealingConfigured?: boolean
  readonly jstackVersion?: string | null
  readonly readFileFn?: (path: string) => string
}

function inactivePolicyReason(policies: readonly DelegationPolicyVersion[]): {
  readonly code:
    | 'delegation_policy_missing'
    | 'delegation_policy_revoked'
    | 'delegation_policy_expired'
  readonly fact: string
} {
  if (policies.length === 0) return { code: 'delegation_policy_missing', fact: '未发布委托策略' }
  if (policies.some((p) => p.superseded_by === undefined && p.revoked_at !== undefined))
    return { code: 'delegation_policy_revoked', fact: '现有委托策略已撤销或无可用版本' }
  return {
    code: 'delegation_policy_expired',
    fact: '委托策略未生效、已过期或没有所有者批准的当前版本',
  }
}

function hasSystemicRoutingConfigured(env: NodeJS.ProcessEnv): {
  readonly configured: boolean
  readonly invalidReason?: string
} {
  const filePath = env.KEEL_SYSTEMIC_TARGET_REPOS_FILE?.trim()
  const rawJson = env.KEEL_SYSTEMIC_TARGET_REPOS_JSON?.trim()
  let raw: string | undefined
  if (filePath !== undefined && filePath !== '') {
    try {
      raw = readFileSync(filePath, 'utf8')
    } catch (error) {
      return {
        configured: false,
        invalidReason: `系统修复路由文件读取失败（${filePath}）：${redactSecretsInText(
          error instanceof Error ? error.message : String(error),
        )}`,
      }
    }
  } else if (rawJson !== undefined && rawJson !== '') {
    raw = rawJson
  }
  if (raw === undefined) return { configured: false }
  const parsed = parseSystemicTargetReposJson(raw)
  if (!parsed.ok) return { configured: false, invalidReason: parsed.error.detail }
  return { configured: Object.keys(parsed.value).length > 0 }
}

function checkBackupFallbackModels(
  routing: ModelRoutingSettings,
  selectedHarness: ModelHarness,
  availableBackupModels?: ReadonlySet<string>,
): readonly { readonly profile: string; readonly model: string; readonly reason: string }[] {
  const issues: { profile: string; model: string; reason: string }[] = []
  const profiles = routing.profiles?.profiles
  if (!profiles) return issues
  const activeProfileName = routing.profile ?? 'default'
  const profile = profiles[activeProfileName]
  if (!profile) return issues
  const harnessCfg = profile[selectedHarness]
  if (!harnessCfg) return issues

  const checkFallbackList = (
    scopeLabel: string,
    fallbacks: readonly (string | { readonly model: string })[] | undefined,
  ) => {
    if (!fallbacks) return
    for (const item of fallbacks) {
      const modelId = typeof item === 'string' ? item.trim() : item.model.trim()
      if (modelId === '') continue
      if (routing.allowlist !== undefined && !routing.allowlist.includes(modelId)) {
        issues.push({
          profile: `${activeProfileName}:${scopeLabel}`,
          model: modelId,
          reason: `备用模型 ${modelId} 未列入 KEEL_MODEL_ALLOWLIST`,
        })
      } else if (availableBackupModels !== undefined && !availableBackupModels.has(modelId)) {
        issues.push({
          profile: `${activeProfileName}:${scopeLabel}`,
          model: modelId,
          reason: `备用模型 ${modelId} 在当前探测中不可用`,
        })
      }
    }
  }

  for (const [stage, cfg] of Object.entries(harnessCfg.stages ?? {})) {
    checkFallbackList(`stage.${stage}`, cfg?.fallback_models)
  }
  for (const [role, cfg] of Object.entries(harnessCfg.roles ?? {})) {
    checkFallbackList(`role.${role}`, cfg?.fallback_models)
  }
  return issues
}

function highestRepoStatus(
  findings: readonly ReadinessFinding[],
): 'ready' | 'degraded' | 'blocker' {
  if (findings.some((f) => f.severity === 'blocker')) return 'blocker'
  if (findings.some((f) => f.severity === 'degraded')) return 'degraded'
  return 'ready'
}

/** 评估单个仓库的只读就绪状态（区分必需阻断 / 可降级 / 可选能力缺失 / 正常就绪）。 */
export function evaluateRepoReadiness(input: EvaluateRepoReadinessInput): RepoReadinessProjection {
  const env = input.env ?? process.env
  const now = input.now ?? new Date().toISOString()
  const repo = input.repo
  const findings: ReadinessFinding[] = []
  const ingressEngine = (repo.ingress_engine ?? 'managed').trim() || 'managed'
  const autonomyPreset = (repo.autonomy_preset ?? 'conservative').trim() || 'conservative'
  const enterpriseHosts = env.KEEL_GITHUB_ENTERPRISE_HOSTS
  const parsedRemote =
    repo.provider === 'github'
      ? parseRemoteUrl(repo.remote_url, enterpriseHosts === undefined ? {} : { enterpriseHosts })
      : null
  const host =
    parsedRemote?.ok === true
      ? parsedRemote.value.port !== undefined && parsedRemote.value.authority !== undefined
        ? parsedRemote.value.authority
        : parsedRemote.value.host
      : null

  const pushFinding = (
    item: Omit<ReadinessFinding, 'repo_id' | 'remote_url' | 'host' | 'probed_at'>,
  ) => {
    findings.push({
      repo_id: repo.id,
      remote_url: repo.remote_url,
      host,
      probed_at: now,
      ...item,
    })
  }

  // 1. GitHub host 与凭据
  if (repo.provider === 'github') {
    if (parsedRemote !== null && !parsedRemote.ok) {
      pushFinding({
        code: 'github_host_unrecognized',
        severity: 'blocker',
        fact: `仓库地址 ${repo.remote_url} 未能识别为可信 GitHub / GHES host`,
        impact: '无法执行接单、Git 传输与 PR 状态回读',
        remediation:
          '若为自定义企业域名，请设置 KEEL_GITHUB_ENTERPRISE_HOSTS=<domain>；或修正仓库 remote_url',
      })
    } else if (input.hostTokenAvailable === false && host !== null) {
      pushFinding({
        code: 'github_credential_missing',
        severity: 'blocker',
        fact: `缺少目标 host（${host}）的 GitHub 访问凭据`,
        impact: '接单、PR 创建与 CI/required checks 网关均会阻断',
        remediation:
          host === 'github.com'
            ? '设置 KEEL_GITHUB_TOKEN / GITHUB_TOKEN 或执行 `gh auth login --hostname github.com`'
            : `设置 KEEL_GITHUB_TOKENS、HOST 绑定 token（如 GH_ENTERPRISE_TOKEN）或执行 \`gh auth login --hostname ${parsedRemote?.ok ? parsedRemote.value.host : host}\``,
      })
    }
  }

  // 2. managed 接单引擎与本地绑定目录
  if (ingressEngine !== 'managed') {
    pushFinding({
      code: 'legacy_ingress_unsupported',
      severity: 'blocker',
      fact: `仓库 ingress_engine=${ingressEngine}，legacy-v01 引擎已下线`,
      impact: '该仓库在 poller 中会被跳过且无法创建任务',
      remediation: `执行 \`keel register-repo ${repo.remote_url} --ingress-engine managed --local-path <dir>\``,
    })
  }
  const localPath = repo.local_path?.trim() ?? ''
  if (localPath === '') {
    pushFinding({
      code: 'repo_local_path_missing',
      severity: 'blocker',
      fact: '仓库未绑定本地工作目录（local_path 为空）',
      impact: 'managed 执行阶段无法检出与隔离工作树',
      remediation: `执行 \`keel register-repo ${repo.remote_url} --local-path <本地克隆目录>\``,
    })
  }

  // 3. jstack route package 与版本检验
  let completionTarget: JstackRoutePackage['completion_target'] | undefined
  const routePath =
    (repo.route_package_path?.trim() || '') !== ''
      ? (repo.route_package_path?.trim() ?? '')
      : (env.KEEL_JSTACK_ROUTE_PACKAGE?.trim() ?? '')
  if (routePath === '') {
    pushFinding({
      code: 'route_package_missing',
      severity: 'blocker',
      fact: '仓库与环境变量均未配置 route_package_path（jstack 路线包）',
      impact: '新 Issue 接单预检失败，无法构建 managed 工作流',
      remediation: `通过 \`keel register-repo ${repo.remote_url} --route-package <route-package.json>\` 绑定有效路线包`,
    })
  } else {
    const absPath = resolve(routePath)
    const reader = input.readFileFn ?? ((p: string) => readFileSync(p, 'utf8'))
    let parsedPkg: ReturnType<typeof validateRoutePackage> | undefined
    try {
      parsedPkg = validateRoutePackage(JSON.parse(reader(absPath)))
    } catch (error) {
      pushFinding({
        code: 'route_package_unreadable',
        severity: 'blocker',
        fact: `无法读取或解析路线包（${routePath}）：${redactSecretsInText(
          error instanceof Error ? error.message : String(error),
        )}`,
        impact: '无法接单或校验阶段规则',
        remediation: '确认路线包路径存在且为合法 JSON，然后重新绑定',
      })
    }
    if (parsedPkg?.ok) completionTarget = parsedPkg.value.package.completion_target
    if (parsedPkg !== undefined && !parsedPkg.ok) {
      pushFinding({
        code: 'route_package_invalid',
        severity: 'blocker',
        fact: `路线包校验失败：${parsedPkg.error.detail}`,
        impact: 'managed 接单预检会拒绝为该仓库建单',
        remediation:
          '使用锁定版本运行 ./jstack managed-export --route --protocol-version 2.0，保留原 completion-target 与规划设置，校验新文件后重新绑定',
      })
    } else if (
      input.jstackVersion &&
      input.jstackVersion.trim() !== '' &&
      ![JSTACK_SOURCE.commit, JSTACK_SOURCE.version].some(
        (version) => input.jstackVersion?.trim() === version,
      )
    ) {
      pushFinding({
        code: 'jstack_version_mismatch',
        severity: 'degraded',
        fact: `路线包版本标识为 ${JSTACK_SOURCE.version}，与当前环境 jstack ${input.jstackVersion} 不一致`,
        impact: '可能出现新增阶段/字段行为差异，建议尽快重生成路线包',
        remediation: `使用锁定版本 JStack ${JSTACK_SOURCE.version} 导出 managed 2.0 包并执行 \`keel register-repo ${repo.remote_url} --route-package <file>\``,
      })
    }
  }

  // 4. 存在有效策略不等于覆盖当前交付动作。仓库预检不会申请许可或推断某个任务已获授权。
  const policies = (input.policies ?? []).filter((p) => p.project_id === repo.id)
  const activePolicies = policies.filter((p) =>
    isDelegationPolicyActiveAt(p, repo.id, Date.parse(now)),
  )
  const inspectPolicy = `只读查看：\`keel managed policy-list --project ${repo.id}\`；仅当确需无人值守时，请所有者核对所需动作与范围，不要扩大其他权限`
  if (autonomyPreset === 'conservative') {
    pushFinding({
      code: 'autonomy_conservative_mode',
      severity: 'degraded',
      fact: '仓库使用 conservative 预设；此预设本身不会增加自动交付和故障恢复授权',
      impact: '本地分支交付不需要远程委托，远程动作与监督恢复依实际策略判定',
      remediation: inspectPolicy,
      requires_owner_confirmation: true,
    })
  } else if (activePolicies.length === 0) {
    const inactive = inactivePolicyReason(policies)
    pushFinding({
      code: inactive.code,
      severity: 'degraded',
      fact: `仓库设为 high_autonomy，但${inactive.fact}`,
      impact: '没有可用的项目委托；不会凭预设自动放行',
      remediation: inspectPolicy,
      requires_owner_confirmation: true,
    })
  }

  // branch_ready 并不经过远程交付；pr_ready 不需要自动合并。这里只说明当前路线包目标，不判断已绑定旧包的工单。
  if (
    repo.provider === 'github' &&
    completionTarget !== undefined &&
    completionTarget !== 'branch_ready'
  ) {
    const branch = repo.default_branch
    for (const action of completionTarget === 'merged'
      ? (['push_and_pr', 'merge_pr'] as const)
      : (['push_and_pr'] as const)) {
      const isPush = action === 'push_and_pr'
      const label = isPush ? '推送并建 PR' : '合并 PR'
      const coverage = branch
        ? inspectActionPolicyScope(
            {
              project_id: repo.id,
              action,
              environment: 'production',
              reversibility: isPush ? 'reversible' : 'partially_reversible',
              affected_resources: [repo.remote_url, `base:${branch}`],
              now,
            },
            activePolicies,
            isPush ? 1 : 0,
          )
        : 'unknown'
      const noDelegation =
        coverage !== 'candidate' && coverage !== 'covered' && coverage !== 'unknown'
      const summary = {
        unknown: '默认分支未知，无法判断委托范围',
        not_covered: '没有覆盖此交付动作和默认分支的有效委托规则',
        nonexact: '匹配的规则含通配符；合并委托必须精确指定动作、环境和资源',
        owner_required: '匹配的规则要求所有者确认',
        deny: '匹配的规则明确拒绝此动作',
        candidate: '仓库和目标分支有候选授予规则；实际工作分支尚需匹配',
        covered: '策略覆盖仓库和默认分支；不是执行许可',
      }[coverage]
      pushFinding({
        code: `delegation_scope_${action}`,
        severity: noDelegation
          ? 'degraded'
          : coverage === 'unknown'
            ? 'optional_unavailable'
            : 'ready',
        fact: `${label}${branch ? `（目标 ${branch}）` : ''}：${summary}`,
        impact: noDelegation
          ? '不会仅凭当前策略自动放行；不阻断本地分支交付'
          : '当前工单证据、预算、GitHub 权限、分支保护和检查结果未验证',
        remediation: noDelegation
          ? inspectPolicy
          : '工单证据、预算、GitHub 权限、分支保护与检查结果未验证，仍由动作网关核验',
        ...(noDelegation ? { requires_owner_confirmation: true } : {}),
      })
    }
  }
  const recoveryCandidate = hasSupervisorRecoveryPolicyCandidate(activePolicies)
  pushFinding({
    code: 'delegation_scope_supervisor_recovery',
    severity: recoveryCandidate ? 'ready' : 'optional_unavailable',
    fact: recoveryCandidate
      ? '天问监督：存在本地监督恢复的显式候选规则，具体故障与任务未验证'
      : '天问监督：没有本地部分可逆恢复所需的显式委托规则',
    impact: recoveryCandidate
      ? '是否可执行仍需匹配当前任务资源、恢复选项、证据与预算'
      : '需要这类委托的恢复提案不会自动放行；确定性自愈和正常开发不受这条预检影响',
    remediation: recoveryCandidate ? '遇到具体故障时查看工单的实际恢复结果' : inspectPolicy,
    ...(!recoveryCandidate ? { requires_owner_confirmation: true } : {}),
  })

  // 5. 模型路由、门禁兼容性、加强评审与备用模型检查
  const selectedHarness = input.selectedHarness ?? 'omp'
  const reviewHarness = input.reviewHarness ?? selectedHarness
  const selectedGateSpec = HARNESS_GATE_SUPPORT_MATRIX[selectedHarness]
  const reviewGateSpec = HARNESS_GATE_SUPPORT_MATRIX[reviewHarness]
  if (selectedGateSpec === undefined || !selectedGateSpec.supportsUntrustedWorkspace) {
    pushFinding({
      code: 'harness_gate_incompatible',
      severity: 'blocker',
      fact: `选定执行 Harness（${selectedHarness}）未通过托管门禁与非信任工作区兼容矩阵校验`,
      impact: '无法可靠实施阶段门禁或隔离执行，拒绝默认交付',
      remediation: '切换至受支持的 Harness（omp / pi / claude / codex）',
    })
  }
  if (
    reviewHarness !== selectedHarness &&
    (reviewGateSpec === undefined || !reviewGateSpec.supportsUntrustedWorkspace)
  ) {
    pushFinding({
      code: 'harness_gate_incompatible',
      severity: 'blocker',
      fact: `选定评审 Harness（${reviewHarness}）未通过托管门禁与非信任工作区兼容矩阵校验`,
      impact: '独立评审门禁无法在非信任工作区安全执行',
      remediation: '切换评审 Harness 至受支持选项（omp / pi / claude / codex）',
    })
  }
  if (!input.routing.ok) {
    pushFinding({
      code: 'model_routing_invalid',
      severity: 'blocker',
      fact: `模型路由配置无效：${input.routing.error.detail}`,
      impact: '无法启动托管执行或调度模型',
      remediation:
        '修复 KEEL_MODEL_PROFILES_FILE / KEEL_MODEL_ALLOWLIST / KEEL_MODEL_PROFILE 配置后重试',
    })
  } else {
    if (repo.elevated_review === 'on') {
      const issues = checkElevatedReviewProfiles({
        repos: [
          {
            repoId: repo.id,
            remoteUrl: repo.remote_url,
            profile: repo.elevated_review_profile ?? null,
          },
        ],
        reviewHarness,
        routing: input.routing.value,
      })
      for (const issue of issues) {
        pushFinding({
          code: 'elevated_review_profile_unavailable',
          severity: 'blocker',
          fact: `仓库启用了 elevated_review，但加审 profile ${issue.profile ?? '(未配置)'}（harness=${issue.harness}）不可用：${issue.detail}`,
          impact: '命中敏感路径加强评审时会阻塞或降级人工',
          remediation: `在 KEEL_MODEL_PROFILES_FILE 中补齐 profile=${issue.profile ?? '<name>'}，或由所有者确认关闭加强评审`,
        })
      }
    }
    const backupIssues = checkBackupFallbackModels(
      input.routing.value,
      selectedHarness,
      input.availableBackupModels,
    )
    for (const backup of backupIssues) {
      pushFinding({
        code: 'backup_model_unavailable',
        severity: 'degraded',
        fact: `备用模型配置 ${backup.profile}（${backup.model}）不可用：${backup.reason}`,
        impact: '主模型仍可正常执行；当主模型发生配额耗尽或故障切换时将缺少备用回退',
        remediation: `在 KEEL_MODEL_ALLOWLIST 与可用目录中核对备用模型 ${backup.model}`,
      })
    }
  }

  // 6. 可选能力（跨仓系统自愈路由与升级授权）—— 缺失绝不误报基础交付不可用
  const systemic =
    input.systemicHealingConfigured !== undefined
      ? { configured: input.systemicHealingConfigured }
      : hasSystemicRoutingConfigured(env)
  if (!systemic.configured) {
    pushFinding({
      code: 'optional_systemic_healing_unconfigured',
      severity: 'optional_unavailable',
      fact:
        systemic.invalidReason ??
        '未配置跨仓系统自愈目标路由（KEEL_SYSTEMIC_TARGET_REPOS_JSON / FILE）',
      impact: '仅影响跨仓库自动提交系统性修复单的可选能力；本仓库基础开发/PR/交付完全正常',
      remediation:
        '如需启用系统自愈建单，可由所有者配置 KEEL_SYSTEMIC_TARGET_REPOS_FILE 并授权目标仓',
      requires_owner_confirmation: true,
    })
  }
  const hasUpgradeRule = Boolean(
    activePolicies.some((policy) =>
      policy.rules.some(
        (rule) =>
          rule.mode === 'delegated' &&
          (rule.actions.includes('repo_pr_merge') || rule.actions.includes('*')) &&
          rule.resource_selectors.some((p) => p.includes('upgrade') || p === '*'),
      ),
    ),
  )
  if (autonomyPreset === 'high_autonomy' && activePolicies.length > 0 && !hasUpgradeRule) {
    pushFinding({
      code: 'optional_upgrade_authorization_absent',
      severity: 'optional_unavailable',
      fact: '当前有效策略未包含可选自动升级授权模式',
      impact: '仅影响可选组件升级工作流；常规需求与缺陷修复的自主交付不受影响',
      remediation: '保持默认即可；如需开通自动升级需由所有者显式发布包含相应范围的策略',
      requires_owner_confirmation: true,
    })
  }
  if (autonomyPreset === 'high_autonomy') {
    const conservativeThreshold =
      typeof repo.max_auto_merge_files === 'number' &&
      repo.max_auto_merge_files > 0 &&
      repo.max_auto_merge_files <= 5
    if (conservativeThreshold) {
      const mergedRemediation = `keel register-repo ${repo.remote_url} --autonomy-preset high-autonomy --owner <owner> --confirm --max-auto-merge-files 0`
      pushFinding({
        code: 'conservative_threshold_residue',
        severity: 'optional_unavailable',
        fact: `仓库已设为 high_autonomy，但 max_auto_merge_files=${repo.max_auto_merge_files} 仍保留保守低阈值残留`,
        impact: '超过该文件数的常规重构或跨模块 PR 会提前降级等待人工批准合并',
        remediation: `确认后执行合并对齐命令：\`${mergedRemediation}\``,
        requires_owner_confirmation: true,
      })
    }
  }
  if (repo.verification_contract === null) {
    pushFinding({
      code: 'verification_contract_unconfigured',
      severity: 'optional_unavailable',
      fact: '仓库尚未配置确定性 verification_contract（project_verification 为 unconfigured）',
      impact:
        '本地确定性 verifyProjectCommit 不会执行项目级命令，将回退至隔离 flow:verify 与远端 required checks',
      remediation: `在目标仓库配置 .keel/verification.json 或注册时绑定验证契约以启用本地确定性校验门禁`,
    })
  }

  const fingerprintParts = [
    repo.remote_url,
    ingressEngine,
    localPath,
    routePath,
    autonomyPreset,
    repo.elevated_review ?? 'off',
    repo.elevated_review_profile ?? '',
    repo.default_branch ?? '',
    completionTarget ?? '',
    activePolicies
      .map((policy) => `${policy.id}@${policy.version}`)
      .sort()
      .join(','),
    input.routing.ok ? (input.routing.value.profile ?? '') : 'invalid_routing',
    String(input.hostTokenAvailable ?? true),
    systemic.configured ? 'sys_on' : 'sys_off',
  ]
  const configFingerprint = fingerprintParts.join('|')

  return {
    repo_id: repo.id,
    remote_url: repo.remote_url,
    host,
    enabled: repo.enabled ?? true,
    ingress_engine: ingressEngine,
    autonomy_preset: autonomyPreset,
    status: highestRepoStatus(findings),
    config_fingerprint: configFingerprint,
    findings,
    probed_at: now,
  }
}

/**
 * 聚合重复打断原因，并将「人工实际处置时间 (`human_action_ms`)」与
 * 「等待人工响应时间 (`human_wait_ms`)」严格拆开统计（口径与 #391 对齐）。
 */
export function summarizeRepeatedInterruptions(
  rows: readonly ReadinessDecisionRow[],
  nowIso: string = new Date().toISOString(),
): {
  readonly repeated_interruptions: readonly RepeatedInterruptionSummary[]
  readonly human_attention: HumanAttentionSummary
} {
  const nowMs = Date.parse(nowIso)
  const grouped = new Map<
    string,
    {
      reason_code: string
      category: string
      count: number
      human_action_ms: number
      human_wait_ms: number
      latest_at: string
    }
  >()
  let totalWaitMs = 0
  let totalActionMs = 0

  for (const row of rows) {
    const createdMs = Date.parse(row.created_at)
    const resolvedMs = row.resolved_at ? Date.parse(row.resolved_at) : Number.NaN
    const updatedMs = row.updated_at ? Date.parse(row.updated_at) : Number.NaN
    let waitMs = 0
    let actionMs =
      typeof row.explicit_action_ms === 'number' &&
      Number.isFinite(row.explicit_action_ms) &&
      row.explicit_action_ms >= 0
        ? Math.trunc(row.explicit_action_ms)
        : 0

    if (Number.isFinite(createdMs)) {
      if (Number.isFinite(resolvedMs) && resolvedMs >= createdMs) {
        if (
          actionMs === 0 &&
          Number.isFinite(updatedMs) &&
          updatedMs > createdMs &&
          updatedMs < resolvedMs
        ) {
          waitMs = updatedMs - createdMs
          actionMs = resolvedMs - updatedMs
        } else {
          waitMs = Math.max(0, resolvedMs - createdMs - actionMs)
        }
      } else if (Number.isFinite(nowMs) && nowMs >= createdMs) {
        waitMs = nowMs - createdMs
      }
    }

    totalWaitMs += waitMs
    totalActionMs += actionMs

    const key = `${row.action_category}:${row.decision_key}`
    const existing = grouped.get(key)
    if (existing === undefined) {
      grouped.set(key, {
        reason_code: row.decision_key,
        category: row.action_category,
        count: 1,
        human_action_ms: actionMs,
        human_wait_ms: waitMs,
        latest_at: row.created_at,
      })
    } else {
      existing.count += 1
      existing.human_action_ms += actionMs
      existing.human_wait_ms += waitMs
      if (row.created_at > existing.latest_at) existing.latest_at = row.created_at
    }
  }

  const repeated = [...grouped.values()].sort(
    (left, right) => right.count - left.count || right.human_wait_ms - left.human_wait_ms,
  )
  return {
    repeated_interruptions: repeated,
    human_attention: {
      total_decisions: rows.length,
      total_human_action_ms: totalActionMs,
      total_human_wait_ms: totalWaitMs,
    },
  }
}

export interface ConfigFaultEvaluationResult {
  readonly emitCodes: readonly string[]
  readonly suppressedCodes: readonly string[]
  readonly recoveredCodes: readonly string[]
}

/**
 * 重复配置故障去重与有界退避状态机：
 * 相同配置指纹下的相同故障在退避窗口内不刷屏、不额外制造人工等待；
 * 配置或 Git 能力指纹变化后自动失效并复检，故障消除时发出恢复信号以便触发 #397 旧技术请求重验。
 */
export class ConfigFaultTracker {
  private readonly minBackoffMs: number
  private readonly maxBackoffMs: number
  private readonly active = new Map<
    string,
    {
      readonly fingerprint: string
      readonly firstSeenMs: number
      readonly lastEmittedMs: number
      readonly attempts: number
      readonly nextAllowedMs: number
    }
  >()

  constructor(opts: { readonly minBackoffMs?: number; readonly maxBackoffMs?: number } = {}) {
    this.minBackoffMs = opts.minBackoffMs ?? 60_000
    this.maxBackoffMs = opts.maxBackoffMs ?? 30 * 60_000
  }

  evaluate(
    scopeKey: string,
    activeCodes: readonly string[],
    fingerprint: string,
    nowMs: number,
  ): ConfigFaultEvaluationResult {
    const activeSet = new Set(activeCodes)
    const emitCodes: string[] = []
    const suppressedCodes: string[] = []
    const recoveredCodes: string[] = []
    const prefix = `${scopeKey}::`

    for (const [entryKey] of this.active) {
      if (!entryKey.startsWith(prefix)) continue
      const code = entryKey.slice(prefix.length)
      if (!activeSet.has(code)) {
        this.active.delete(entryKey)
        recoveredCodes.push(code)
      }
    }

    for (const code of activeSet) {
      const entryKey = `${prefix}${code}`
      const prev = this.active.get(entryKey)
      if (prev === undefined || prev.fingerprint !== fingerprint) {
        this.active.set(entryKey, {
          fingerprint,
          firstSeenMs: nowMs,
          lastEmittedMs: nowMs,
          attempts: 1,
          nextAllowedMs: nowMs + this.minBackoffMs,
        })
        emitCodes.push(code)
        continue
      }
      if (nowMs >= prev.nextAllowedMs) {
        const nextAttempts = prev.attempts + 1
        const backoff = Math.min(
          this.maxBackoffMs,
          this.minBackoffMs * 2 ** Math.min(nextAttempts - 1, 10),
        )
        this.active.set(entryKey, {
          fingerprint,
          firstSeenMs: prev.firstSeenMs,
          lastEmittedMs: nowMs,
          attempts: nextAttempts,
          nextAllowedMs: nowMs + backoff,
        })
        emitCodes.push(code)
      } else {
        suppressedCodes.push(code)
      }
    }

    return { emitCodes, suppressedCodes, recoveredCodes }
  }
}

export interface CollectAutonomyReadinessOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly now?: () => string
  readonly selectedHarness?: ModelHarness
  readonly reviewHarness?: ModelHarness
  readonly gitCapability?: GitMergeProofCapability
  readonly resolveToken?: (host: string) => Promise<string | undefined>
  readonly repoId?: string
  readonly availableBackupModels?: ReadonlySet<string>
  readonly systemicHealingConfigured?: boolean
  readonly jstackVersion?: string | null
}

/** 通过只读 QueryRunner 汇总宿主 Git 能力、各已注册仓库就绪投影与重复人工打断统计（CLI 与 Console 共用）。 */
export async function collectAutonomyReadinessWithQuery(
  query: QueryRunner,
  opts: CollectAutonomyReadinessOptions = {},
): Promise<AutonomyReadinessReport> {
  const env = opts.env ?? process.env
  const nowIso = (opts.now ?? (() => new Date().toISOString()))()
  const gitCap = opts.gitCapability ?? (await probeHostGitCapability({ env }))
  const routing = loadModelRoutingSettings(env)
  const selectedHarness = opts.selectedHarness ?? 'omp'
  const reviewHarness = opts.reviewHarness ?? selectedHarness
  const tokenResolver = opts.resolveToken ?? ((host: string) => resolveGitHubToken(host, { env }))

  const repoRows = (await query(
    `SELECT id, provider, remote_url, default_branch, ingress_engine, local_path,
            route_package_path, autonomy_preset, max_auto_merge_files,
            verification_contract, elevated_review,
            elevated_review_profile, protected_paths
     FROM repo
     ${opts.repoId !== undefined ? 'WHERE id = $1' : ''}
     ORDER BY created_at ASC, id ASC`,
    opts.repoId !== undefined ? [opts.repoId] : [],
  )) as unknown as ReadinessRepoRow[]

  const repoIds = repoRows.map((row) => row.id)
  let policiesByRepo = new Map<string, DelegationPolicyVersion[]>()
  let decisions: ReadinessDecisionRow[] = []

  if (repoIds.length > 0) {
    const [policyRows, decisionRows] = await Promise.all([
      query(
        `SELECT ${DELEGATION_POLICY_SELECT}
         WHERE p.project_id = ANY($1::uuid[]) ORDER BY p.version DESC`,
        [repoIds],
      ),
      query(
        `SELECT r.id AS request_id, r.decision_key, r.action_category, r.status,
                r.created_at, r.updated_at, res.resolved_at
         FROM managed_decision_request r
         LEFT JOIN managed_decision_resolution res
           ON res.request_id = r.id AND res.request_revision = r.revision
         WHERE r.project_id = ANY($1::uuid[])
         ORDER BY r.created_at DESC
         LIMIT 500`,
        [repoIds],
      ),
    ])

    policiesByRepo = new Map<string, DelegationPolicyVersion[]>()
    for (const raw of policyRows) {
      const policy = raw.body as DelegationPolicyVersion | null | undefined
      if (policy == null) continue
      const existing = policiesByRepo.get(policy.project_id) ?? []
      existing.push(policy)
      policiesByRepo.set(policy.project_id, existing)
    }

    decisions = decisionRows.map((raw) => ({
      request_id: String(raw.request_id ?? ''),
      decision_key: String(raw.decision_key ?? ''),
      action_category: String(raw.action_category ?? ''),
      status: String(raw.status ?? ''),
      created_at:
        raw.created_at instanceof Date
          ? raw.created_at.toISOString()
          : String(raw.created_at ?? ''),
      updated_at:
        raw.updated_at instanceof Date
          ? raw.updated_at.toISOString()
          : typeof raw.updated_at === 'string'
            ? raw.updated_at
            : null,
      resolved_at:
        raw.resolved_at instanceof Date
          ? raw.resolved_at.toISOString()
          : typeof raw.resolved_at === 'string'
            ? raw.resolved_at
            : null,
    }))
  }

  // 按 host 去重探测凭据，同一 host 下多个仓只探测一次
  const hostTokenCache = new Map<string, boolean>()
  const repoProjections: RepoReadinessProjection[] = []
  for (const repo of repoRows) {
    let hostTokenAvailable: boolean | undefined
    if (repo.provider === 'github') {
      const parsed = parseRemoteUrl(
        repo.remote_url,
        env.KEEL_GITHUB_ENTERPRISE_HOSTS === undefined
          ? {}
          : { enterpriseHosts: env.KEEL_GITHUB_ENTERPRISE_HOSTS },
      )
      if (parsed.ok) {
        const tokenHost =
          parsed.value.port !== undefined && parsed.value.authority !== undefined
            ? parsed.value.authority
            : parsed.value.host
        if (hostTokenCache.has(tokenHost)) {
          hostTokenAvailable = hostTokenCache.get(tokenHost)
        } else {
          let resolved: string | undefined
          try {
            resolved = await tokenResolver(tokenHost)
          } catch {
            resolved = undefined
          }
          hostTokenAvailable = resolved !== undefined && resolved.trim() !== ''
          hostTokenCache.set(tokenHost, hostTokenAvailable)
        }
      }
    }

    repoProjections.push(
      evaluateRepoReadiness({
        repo,
        policies: policiesByRepo.get(repo.id) ?? [],
        routing,
        selectedHarness,
        reviewHarness,
        env,
        now: nowIso,
        ...(hostTokenAvailable === undefined ? {} : { hostTokenAvailable }),
        ...(opts.availableBackupModels === undefined
          ? {}
          : { availableBackupModels: opts.availableBackupModels }),
        ...(opts.systemicHealingConfigured === undefined
          ? {}
          : { systemicHealingConfigured: opts.systemicHealingConfigured }),
        ...(opts.jstackVersion === undefined ? {} : { jstackVersion: opts.jstackVersion }),
      }),
    )
  }

  const interruptions = summarizeRepeatedInterruptions(decisions, nowIso)
  const enabledRepos = repoProjections.filter((r) => r.enabled)
  let overallStatus: 'ready' | 'degraded' | 'blocker' = 'ready'
  if (!gitCap.ready || enabledRepos.some((r) => r.status === 'blocker')) {
    overallStatus = 'blocker'
  } else if (enabledRepos.some((r) => r.status === 'degraded')) {
    overallStatus = 'degraded'
  }

  const runtimeIdentity = readRuntimeIdentity()
  if (runtimeIdentity.manifestStatus === 'tampered') {
    overallStatus = 'blocker'
  }
  return {
    format: 'keel-readiness/v1',
    probed_at: nowIso,
    runtime_version: runtimeIdentity.version,
    runtime_digest: runtimeIdentity.runtimeDigest,
    source_commit: runtimeIdentity.sourceCommit,
    manifest_status: runtimeIdentity.manifestStatus,
    git_capability: gitCap,
    overall_status: overallStatus,
    repos: repoProjections,
    repeated_interruptions: interruptions.repeated_interruptions,
    human_attention: interruptions.human_attention,
  }
}

/** 通过控制面只读角色 `keel_control` 查询自治就绪报告（CLI `doctor` / `serve` / `register-repo` 共用）。 */
export async function collectAutonomyReadiness(
  opts: CollectAutonomyReadinessOptions = {},
): Promise<AutonomyReadinessReport> {
  return asRole('keel_control', (client) =>
    collectAutonomyReadinessWithQuery(async (sql, params) => {
      const res = await client.query(sql, [...params])
      return res.rows as readonly Record<string, unknown>[]
    }, opts),
  )
}
