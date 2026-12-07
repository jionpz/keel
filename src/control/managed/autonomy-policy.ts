/** Autonomy First 统一风险授权预设构建与范围核验（#362 / #363）。 */

import { randomUUID } from 'node:crypto'
import { err, makeError, type Result } from '../../contracts/errors.js'
import { asRole } from '../../fact/db.js'
import type { DelegationPolicyVersion } from '../../generated/managed.js'
import { getRepoBinding } from './action-store.js'
import { publishDelegationPolicy } from './decision-store.js'

export const HIGH_AUTONOMY_POLICY_ID = 'autonomy-first-preset'
export const HIGH_AUTONOMY_MAX_ATTEMPTS = 5
export const HIGH_AUTONOMY_MAX_TOKENS = 4_000_000
export const HIGH_AUTONOMY_MAX_COST_USD = 50

const REVERSIBILITY_RANK = {
  reversible: 0,
  partially_reversible: 1,
  irreversible: 2,
} as const

const POLICY_STRICTNESS = {
  delegated: 0,
  owner_required: 1,
  deny: 2,
} as const

export interface BuildHighAutonomyPolicyInput {
  readonly id?: string
  readonly projectId: string
  readonly remoteUrl: string
  readonly defaultBranch: string
  readonly owner: string
  readonly now: string
  readonly version?: number
  readonly supersedesId?: string
  readonly validUntil?: string
  readonly requiredChecks?: readonly string[]
  readonly maxAttempts?: number
  readonly maxTokens?: number
  readonly maxCostUsd?: number
}

/**
 * 构建 Autonomy First 高自治 `DelegationPolicyVersion`：
 * 覆盖可逆技术决策、工作流内 `scope_expansion`、`verify` 复现返工、`push_and_pr` 与精确 `merge_pr`。
 */
export function buildHighAutonomyDelegationPolicy(
  input: BuildHighAutonomyPolicyInput,
): DelegationPolicyVersion {
  const maxAttempts = input.maxAttempts ?? HIGH_AUTONOMY_MAX_ATTEMPTS
  const maxTokens = input.maxTokens ?? HIGH_AUTONOMY_MAX_TOKENS
  const maxCostUsd = input.maxCostUsd ?? HIGH_AUTONOMY_MAX_COST_USD
  const requiredChecks = [...new Set(input.requiredChecks ?? [])]

  return {
    schema_version: '1.0',
    id: input.id ?? randomUUID(),
    policy_id: HIGH_AUTONOMY_POLICY_ID,
    version: input.version ?? 1,
    project_id: input.projectId,
    approved_by_owner: input.owner,
    approved_at: input.now,
    valid_from: input.now,
    ...(input.validUntil === undefined ? {} : { valid_until: input.validUntil }),
    rules: [
      {
        id: 'autonomy-reversible-decisions',
        decision_kinds: ['clarification', 'preference', 'design', 'recovery', 'budget'],
        actions: ['*'],
        resource_selectors: ['*'],
        environments: ['local', 'test', 'staging'],
        reversibility: 'reversible',
        impact_limits: {
          environments: ['local', 'test', 'staging'],
          reversibilities: ['reversible'],
          max_affected_resources: 64,
        },
        budget_limits: {
          max_attempts: maxAttempts,
          max_tokens: maxTokens,
          max_cost_usd: maxCostUsd,
        },
        required_evidence: [],
        required_checks: [],
        mode: 'delegated',
      },
      {
        id: 'autonomy-scope-expansion',
        decision_kinds: ['clarification', 'preference', 'design', 'recovery'],
        actions: ['*'],
        resource_selectors: ['scope:*'],
        environments: ['local', 'test'],
        reversibility: 'partially_reversible',
        impact_limits: {
          environments: ['local', 'test'],
          reversibilities: ['reversible', 'partially_reversible'],
          max_affected_resources: 32,
        },
        budget_limits: {
          max_attempts: maxAttempts,
        },
        required_evidence: [],
        required_checks: [],
        mode: 'delegated',
      },
      {
        id: 'autonomy-verify-targeted-rework',
        decision_kinds: ['recovery'],
        actions: ['ticket_verify_rework'],
        resource_selectors: ['verify:*'],
        environments: ['local', 'test'],
        reversibility: 'reversible',
        impact_limits: {
          environments: ['local', 'test'],
          reversibilities: ['reversible'],
          max_affected_resources: 8,
        },
        budget_limits: {
          max_attempts: maxAttempts,
        },
        required_evidence: [],
        required_checks: [],
        mode: 'delegated',
      },
      {
        id: 'autonomy-supervisory-recovery',
        decision_kinds: ['recovery', 'budget'],
        actions: ['supervisor_recovery'],
        resource_selectors: ['supervisor:*', 'worktree:*', 'stage:*', 'checks:*', 'profile:*'],
        environments: ['local', 'test', 'staging'],
        reversibility: 'partially_reversible',
        impact_limits: {
          environments: ['local', 'test', 'staging'],
          reversibilities: ['reversible', 'partially_reversible'],
          max_affected_resources: 16,
        },
        budget_limits: {
          max_attempts: maxAttempts,
          max_tokens: maxTokens,
          max_cost_usd: maxCostUsd,
        },
        required_evidence: [],
        required_checks: [],
        mode: 'delegated',
      },
      {
        id: 'autonomy-push-and-pr',
        decision_kinds: ['approval'],
        actions: ['push_and_pr'],
        resource_selectors: [input.remoteUrl, 'branch:*', `base:${input.defaultBranch}`],
        environments: ['production'],
        reversibility: 'reversible',
        impact_limits: {
          environments: ['production'],
          reversibilities: ['reversible'],
          max_affected_resources: 8,
        },
        budget_limits: {
          max_attempts: maxAttempts,
          max_tokens: maxTokens,
          max_cost_usd: maxCostUsd,
        },
        required_evidence: ['diff', 'verify', 'review'],
        required_checks: requiredChecks,
        mode: 'delegated',
      },
      {
        id: 'autonomy-merge-pr',
        decision_kinds: ['approval'],
        actions: ['merge_pr'],
        resource_selectors: [input.remoteUrl, `base:${input.defaultBranch}`],
        environments: ['production'],
        reversibility: 'partially_reversible',
        impact_limits: {
          environments: ['production'],
          reversibilities: ['reversible', 'partially_reversible'],
          max_affected_resources: 4,
        },
        budget_limits: {
          max_attempts: maxAttempts,
          max_tokens: maxTokens,
          max_cost_usd: maxCostUsd,
        },
        required_evidence: ['diff', 'verify', 'review', 'checks'],
        required_checks: requiredChecks,
        mode: 'delegated',
      },
    ],
    ...(input.supersedesId === undefined ? {} : { supersedes_id: input.supersedesId }),
    created_at: input.now,
  }
}

export interface PublishHighAutonomyPolicyInput {
  readonly projectId: string
  readonly owner: string
  readonly now: string
  readonly requiredChecks?: readonly string[]
  readonly validUntil?: string
  readonly maxAttempts?: number
  readonly maxTokens?: number
  readonly maxCostUsd?: number
}

/** 按仓库绑定信息发布或滚动升级高自治预设 `DelegationPolicyVersion`。 */
export async function publishHighAutonomyPolicy(
  input: PublishHighAutonomyPolicyInput,
): Promise<Result<DelegationPolicyVersion>> {
  const binding = await getRepoBinding(input.projectId)
  if (binding === null) {
    return err(makeError('NOT_FOUND', `找不到仓库 ${input.projectId}，无法发布高自治预设策略`))
  }

  const state = await asRole('keel_control', async (c) => {
    const versionRow = (
      await c.query<{ max_version: number | null }>(
        `SELECT MAX(version)::int AS max_version
         FROM managed_delegation_policy
         WHERE project_id=$1 AND policy_id=$2`,
        [input.projectId, HIGH_AUTONOMY_POLICY_ID],
      )
    ).rows[0]
    const activeRow = (
      await c.query<{ id: string }>(
        `SELECT id
         FROM managed_delegation_policy
         WHERE project_id=$1 AND policy_id=$2
           AND superseded_by IS NULL AND revoked_at IS NULL
         ORDER BY version DESC
         LIMIT 1`,
        [input.projectId, HIGH_AUTONOMY_POLICY_ID],
      )
    ).rows[0]
    return {
      nextVersion: (versionRow?.max_version ?? 0) + 1,
      supersedesId: activeRow?.id,
    }
  })

  const policy = buildHighAutonomyDelegationPolicy({
    projectId: input.projectId,
    remoteUrl: binding.remote_url,
    defaultBranch: binding.default_branch,
    owner: input.owner,
    now: input.now,
    version: state.nextVersion,
    ...(state.supersedesId === undefined ? {} : { supersedesId: state.supersedesId }),
    ...(input.validUntil === undefined ? {} : { validUntil: input.validUntil }),
    ...(input.requiredChecks === undefined ? {} : { requiredChecks: input.requiredChecks }),
    ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
    ...(input.maxTokens === undefined ? {} : { maxTokens: input.maxTokens }),
    ...(input.maxCostUsd === undefined ? {} : { maxCostUsd: input.maxCostUsd }),
  })

  return publishDelegationPolicy(policy, input.owner, input.now)
}

function activePolicyAt(policy: DelegationPolicyVersion, nowMs: number): boolean {
  if (
    policy.approved_by_owner.trim() === '' ||
    policy.revoked_at !== undefined ||
    policy.superseded_by !== undefined
  ) {
    return false
  }
  const from = Date.parse(policy.valid_from)
  if (!Number.isFinite(from) || from > nowMs) return false
  if (policy.valid_until === undefined) return true
  const until = Date.parse(policy.valid_until)
  return Number.isFinite(until) && nowMs < until
}

function selectorMatchesResource(selector: string, resource: string): boolean {
  if (selector === '*') return true
  if (!selector.includes('*')) return selector.length > 0 && selector === resource
  if (selector.endsWith('*') && !selector.slice(0, -1).includes('*')) {
    return resource.startsWith(selector.slice(0, -1))
  }
  return false
}

/** 校验候选路径列表是否已在有效且未撤销的 `DelegationPolicy` 中获明确 `scope:` 委托授权。 */
export function hasDelegatedScopeExpansionAuthority(
  projectId: string,
  candidatePaths: readonly string[],
  now: string,
  policies: readonly DelegationPolicyVersion[],
): boolean {
  if (candidatePaths.length === 0) return false
  const nowMs = Date.parse(now)
  if (!Number.isFinite(nowMs)) return false
  const resources = candidatePaths.map((path) => `scope:${path}`)

  const matching = policies
    .filter((policy) => policy.project_id === projectId && activePolicyAt(policy, nowMs))
    .flatMap((policy) =>
      policy.rules.filter((rule) => {
        const kindMatches =
          rule.decision_kinds.includes('*') || rule.decision_kinds.includes('design')
        const envMatches =
          (rule.environments.includes('*') || rule.environments.includes('local')) &&
          rule.impact_limits.environments.includes('local')
        const revAllowed =
          REVERSIBILITY_RANK.partially_reversible <= REVERSIBILITY_RANK[rule.reversibility] &&
          rule.impact_limits.reversibilities.includes('partially_reversible')
        const withinResourceLimit = resources.length <= rule.impact_limits.max_affected_resources
        const allResourcesMatch = resources.every((resource) =>
          rule.resource_selectors.some((selector) => selectorMatchesResource(selector, resource)),
        )
        return kindMatches && envMatches && revAllowed && withinResourceLimit && allResourcesMatch
      }),
    )

  if (matching.length === 0) return false
  const strictest = matching.reduce<'delegated' | 'owner_required' | 'deny'>(
    (current, rule) =>
      POLICY_STRICTNESS[rule.mode] > POLICY_STRICTNESS[current] ? rule.mode : current,
    'delegated',
  )
  if (strictest !== 'delegated') return false

  return matching.some(
    (rule) =>
      rule.mode === 'delegated' &&
      rule.resource_selectors.every(
        (selector) => selector.startsWith('scope:') && selector.length > 6,
      ),
  )
}
