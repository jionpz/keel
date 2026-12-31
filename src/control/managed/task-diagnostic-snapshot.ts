/**
 * 统一结构化只读任务诊断快照与上下文预算压缩器（Step D1）。
 *
 * 目标：
 * 1. 为天问监督器（`supervisor-actions.ts`）与天问决策器（`ticket-tianwen.ts`）提供同一份
 *    脱敏、准确、结构化的任务诊断事实：外部 outbox/PR/check 实态、仓库红线护栏、冷却态、
 *    以及严格过滤后的有效委托策略（防止模型误引已撤销/已替代旧策略导致无谓拒绝升级人工）；
 * 2. 提供确定性渐进压缩（`compactDiagnosticSnapshotJson`），在长周期任务下防止历史噪音
 *    触发 `CONTEXT_BUDGET_EXCEEDED` 导致诊断中断，同时绝不裁剪安全护栏、有效策略与当前请求。
 */

import type { PoolClient } from 'pg'
import { gitAuthSecrets, readTokenFromEnv } from '../../fact/github-auth.js'
import type { DelegationPolicyVersion } from '../../generated/managed.js'
import { sanitizeCiDiagnosticText } from '../../shared/ci.js'
import { objectRecord, toIsoString } from '../../shared/json-record.js'
import {
  effectiveProtectedPaths,
  HIGH_AUTONOMY_SENSITIVE_CODE_PATHS,
} from '../../shared/redline-policy.js'
import type { RepoActionBinding } from './action-store.js'
import { resolveAutonomyRuntimeCapabilities } from './autonomy-runtime.js'
import {
  filterActiveDelegationPolicies,
  type NonBusinessExitMetadata,
  readNonBusinessExitState,
} from './escalation-policy.js'

/** 剥离凭据、签名与本机路径前缀，供天问监督器与决策器只读诊断快照共用。 */
export function sanitizeSupervisionText(raw: string, maxLen = 1000): string {
  const secrets = gitAuthSecrets(readTokenFromEnv())
  const redacted = sanitizeCiDiagnosticText(raw, secrets, maxLen)
  return redacted
    .replace(/\/Users\/[^\s"'`),;]+/g, '<local-path>')
    .replace(/\/home\/[^\s"'`),;]+/g, '<local-path>')
    .replace(/\/private\/tmp\/[^\s"'`),;]+/g, '<temp-workspace>')
    .replace(/\/tmp\/[^\s"'`),;]+/g, '<temp-workspace>')
    .replace(/[A-Za-z]:\\[^\s"'`),;]+/g, '<local-path>')
    .slice(0, maxLen)
}

export interface TaskOutboxDiagnosticItem {
  readonly id: string
  readonly action: string
  readonly status: string
  readonly attempts: number
  readonly head_sha: string | null
  readonly pr_number: number | null
  readonly last_error: string | null
  readonly lease_until: string | null
}

export interface TaskCheckTargetDiagnosticItem {
  readonly id: string
  readonly pr_number: number
  readonly head_sha: string
  readonly status: string
  readonly failure_kind: string | null
  readonly reobserve_available: boolean
  readonly deadline_at: string | null
  readonly last_error: string | null
}

export interface TaskExternalDiagnosticState {
  readonly latest_outbox: TaskOutboxDiagnosticItem | null
  readonly uncertain_outbox_count: number
  readonly latest_check_target: TaskCheckTargetDiagnosticItem | null
}

export interface RepoGuardrailsSnapshot {
  readonly autonomy_preset: string
  readonly protected_paths: readonly string[]
  readonly sensitive_code_elevated_paths: readonly string[]
  readonly elevated_review_mode: string
  readonly elevated_review_profile: string | null
  readonly elevated_paths: readonly string[]
  readonly max_auto_merge_files: number
  readonly default_scope_paths: readonly string[]
}

export interface TaskCooldownSnapshot {
  readonly non_business_exit: NonBusinessExitMetadata | null
  readonly infra_backoff: {
    readonly consecutive: number
    readonly reason: string
    readonly retry_after: string
  } | null
}

export interface PromptDelegationPolicyView {
  readonly active_policies: readonly DelegationPolicyVersion[]
  readonly total_policies_count: number
  readonly revoked_without_active: boolean
}

/** 仅向大模型暴露当前有效、未撤销、未替代的委托策略，防止模型引用失效策略导致无谓拒绝。 */
export function selectActiveDelegationPoliciesForPrompt(
  policies: readonly DelegationPolicyVersion[],
  nowIso?: string,
): PromptDelegationPolicyView {
  const activePolicies =
    nowIso !== undefined && Number.isFinite(Date.parse(nowIso))
      ? filterActiveDelegationPolicies(policies, nowIso)
      : policies.filter(
          (policy) =>
            policy.approved_by_owner.trim() !== '' &&
            policy.revoked_at === undefined &&
            policy.superseded_by === undefined,
        )
  const hasRevoked = policies.some((policy) => policy.revoked_at !== undefined)
  return {
    active_policies: activePolicies,
    total_policies_count: policies.length,
    revoked_without_active: hasRevoked && activePolicies.length === 0,
  }
}

/** 从仓库绑定构建结构化护栏快照（红线路径、加审策略、文件上限与默认范围）。 */
export function buildRepoGuardrailsSnapshot(
  repo: Pick<
    RepoActionBinding,
    | 'autonomy_preset'
    | 'protected_paths'
    | 'elevated_review'
    | 'elevated_paths'
    | 'elevated_review_profile'
    | 'max_auto_merge_files'
    | 'default_scope_paths'
  > | null,
): RepoGuardrailsSnapshot | null {
  if (repo === null) return null
  const caps = resolveAutonomyRuntimeCapabilities(repo.autonomy_preset)
  return {
    autonomy_preset: caps.preset,
    protected_paths: effectiveProtectedPaths(repo.protected_paths),
    sensitive_code_elevated_paths: caps.enforceSensitiveCodeElevatedReview
      ? [...HIGH_AUTONOMY_SENSITIVE_CODE_PATHS]
      : [],
    elevated_review_mode: repo.elevated_review,
    elevated_review_profile: repo.elevated_review_profile,
    elevated_paths: repo.elevated_paths ?? [],
    max_auto_merge_files: repo.max_auto_merge_files,
    default_scope_paths: repo.default_scope_paths ?? ['*'],
  }
}

/** 从任务 handoff 提取当前非业务退出与基础设施退避状态。 */
export function extractTaskCooldownSnapshot(handoff: unknown): TaskCooldownSnapshot {
  const nonBusinessExit = readNonBusinessExitState(handoff)
  const rawBackoff = objectRecord(objectRecord(handoff)?.infra_backoff)
  const infraBackoff =
    rawBackoff !== null &&
    typeof rawBackoff.consecutive === 'number' &&
    typeof rawBackoff.reason === 'string' &&
    typeof rawBackoff.retry_after === 'string'
      ? {
          consecutive: rawBackoff.consecutive,
          reason: sanitizeSupervisionText(rawBackoff.reason, 200),
          retry_after: rawBackoff.retry_after,
        }
      : null
  return {
    non_business_exit: nonBusinessExit,
    infra_backoff: infraBackoff,
  }
}

/** 在控制面只读查询内读取任务最新的外部 outbox 与 check target 实态（所有错误文本均已脱敏）。 */
export async function readTaskExternalDiagnosticStateInTx(
  c: PoolClient,
  taskId: string,
): Promise<TaskExternalDiagnosticState> {
  const outboxRes = await c.query<{
    id: string
    action: string
    status: string
    attempts: number
    head_sha: string | null
    pr_number: number | null
    last_error: string | null
    lease_until: unknown
  }>(
    `SELECT o.id, i.action, o.status, o.attempts, i.head_sha, i.pr_number, o.last_error, o.lease_until
     FROM managed_action_outbox o
     JOIN managed_action_intent i ON i.id = o.action_intent_id
     WHERE i.task_id = $1
     ORDER BY o.updated_at DESC, o.created_at DESC
     LIMIT 1`,
    [taskId],
  )
  const uncertainRes = await c.query<{ cnt: number }>(
    `SELECT count(*)::int AS cnt
     FROM managed_action_outbox o
     JOIN managed_action_intent i ON i.id = o.action_intent_id
     WHERE i.task_id = $1 AND o.status = 'UNCERTAIN'`,
    [taskId],
  )
  const checkRes = await c.query<{
    id: string
    pr_number: number
    head_sha: string
    status: string
    failure_kind: string | null
    reobserve_deadline_at: unknown
    deadline_at: unknown
    last_error: string | null
  }>(
    `SELECT id, pr_number, head_sha, status, failure_kind, reobserve_deadline_at, deadline_at, last_error
     FROM managed_check_target
     WHERE task_id = $1
     ORDER BY updated_at DESC, created_at DESC
     LIMIT 1`,
    [taskId],
  )

  const ob = outboxRes.rows[0]
  const ct = checkRes.rows[0]

  return {
    latest_outbox:
      ob === undefined
        ? null
        : {
            id: ob.id,
            action: ob.action,
            status: ob.status,
            attempts: Number(ob.attempts ?? 0),
            head_sha: ob.head_sha,
            pr_number: ob.pr_number,
            last_error: ob.last_error === null ? null : sanitizeSupervisionText(ob.last_error, 400),
            lease_until: toIsoString(ob.lease_until),
          },
    uncertain_outbox_count: Number(uncertainRes.rows[0]?.cnt ?? 0),
    latest_check_target:
      ct === undefined
        ? null
        : {
            id: ct.id,
            pr_number: ct.pr_number,
            head_sha: ct.head_sha,
            status: ct.status,
            failure_kind: ct.failure_kind,
            reobserve_available: ct.reobserve_deadline_at === null,
            deadline_at: toIsoString(ct.deadline_at),
            last_error: ct.last_error === null ? null : sanitizeSupervisionText(ct.last_error, 400),
          },
  }
}

export const DEFAULT_DIAGNOSTIC_SNAPSHOT_MAX_CHARS = 160_000

/**
 * 按最新优先压缩 `observed_facts`：
 * `readTaskObservedFacts` 按最新提交/阶段倒序返回（头部为 `fresh: true`），
 * 压缩时必须优先完整保留全部 `fresh: true` 事实并从头部补充最新历史，禁止 `.slice(-keep)` 误裁最新事实。
 */
function compactObservedFacts(items: readonly unknown[], keep: number): unknown[] {
  const freshItems: unknown[] = []
  const staleItems: unknown[] = []
  for (const item of items) {
    if (objectRecord(item)?.fresh === true) {
      freshItems.push(item)
    } else {
      staleItems.push(item)
    }
  }
  if (freshItems.length >= keep) {
    return freshItems
  }
  return [...freshItems, ...staleItems.slice(0, keep - freshItems.length)]
}

/**
 * 确定性渐进压缩诊断 JSON，避免历史噪音触发 `CONTEXT_BUDGET_EXCEEDED`。
 *
 * 绝不裁剪关键安全与决策字段（`ticket`、`request`、`delegation_policies`、`repo_guardrails`、
 * `external_state`、`worktree_assessment`、`cooldown_state`）。
 */
export function compactDiagnosticSnapshotJson(
  payload: Record<string, unknown>,
  maxChars: number = DEFAULT_DIAGNOSTIC_SNAPSHOT_MAX_CHARS,
): string {
  const initial = JSON.stringify(payload)
  if (initial.length <= maxChars) return initial

  const working: Record<string, unknown> = { ...payload }

  // 1) 先压缩较长数组字段（stage/rescue 按时间正序取尾部最新，observed_facts 按最新倒序优先保留全部 fresh 事实）
  for (const [key, keep] of [
    ['stage_history', 4],
    ['rescue_history', 4],
  ] as const) {
    const val = working[key]
    if (Array.isArray(val) && val.length > keep) {
      working[key] = val.slice(-keep)
    }
  }
  if (Array.isArray(working.observed_facts) && working.observed_facts.length > 12) {
    working.observed_facts = compactObservedFacts(working.observed_facts, 12)
  }
  const pass1 = JSON.stringify(working)
  if (pass1.length <= maxChars) return pass1

  // 2) 若仍超限，裁剪项目记忆与可选观测明细（保留关键元数据）
  if (working.project_memory !== undefined) {
    const memObj = objectRecord(working.project_memory)
    if (memObj !== null && Array.isArray(memObj.decisions) && memObj.decisions.length > 3) {
      working.project_memory = {
        ...memObj,
        decisions: memObj.decisions.slice(0, 3),
        truncated_for_budget: true,
      }
    }
  }
  const pass2 = JSON.stringify(working)
  if (pass2.length <= maxChars) return pass2

  // 3) 最终保底：保留最新 2 条阶段与救援记录，observed_facts 仍完整保留全部 fresh: true 事实与头部最新记录
  for (const [key, keep] of [
    ['stage_history', 2],
    ['rescue_history', 2],
  ] as const) {
    const val = working[key]
    if (Array.isArray(val) && val.length > keep) {
      working[key] = val.slice(-keep)
    }
  }
  if (Array.isArray(working.observed_facts) && working.observed_facts.length > 6) {
    working.observed_facts = compactObservedFacts(working.observed_facts, 6)
  }
  working.snapshot_compacted = true
  return JSON.stringify(working)
}
