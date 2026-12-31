import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ManagedTicketTask } from '../../contracts/managed.js'
import type {
  DecisionRequest,
  DelegationPolicyVersion,
  JstackTicketPackage,
} from '../../generated/managed.js'
import {
  effectiveProtectedPaths,
  HIGH_AUTONOMY_SENSITIVE_CODE_PATHS,
  matchesProtectedPath,
} from '../../shared/redline-policy.js'
import {
  isCleanRepoPathCandidate,
  isRelativeScopePath,
  normalizedScopePaths,
  stripRepoPathLineRef,
  stripScopePathTrailingSlashes,
} from '../../shared/scope-paths.js'
import { getRepoBinding, type RepoActionBinding } from './action-store.js'
import {
  type ReplanBudgetInheritance,
  readReplanBudgetInheritance,
} from './adaptive-rescue-policy.js'
import { resolveAutonomyRuntimeCapabilities } from './autonomy-runtime.js'
import { readTaskBudgetUsage } from './budget-evidence.js'
import type { DecisionOptionActionKind } from './decision-applicability.js'
import {
  findParallelScopeConflicts,
  hasDelegatedScopeExpansionAuthority,
  type ParallelScopeConflict,
  type ParallelTaskScope,
  scopePathsOverlap,
} from './escalation-policy.js'
import type { DecisionOptionControlEffect } from './policy-store.js'
import { listDelegationPoliciesInTx } from './policy-store.js'
import { inheritWorkflowObligationLedgerInTx } from './requirement-obligations.js'
import { ticketEvent } from './ticket-store.js'
import { workflowEvent } from './workflow-store.js'

export type ScopeAuthorityOrigin =
  | 'repo_default_unrestricted'
  | 'repo_owner_narrow'
  | 'workflow_explicit'
  | 'child_scope_followup'
  | 'legacy_unknown'

export interface EffectiveScopeAuthority {
  readonly origin: ScopeAuthorityOrigin
  readonly plannerScopePaths: readonly string[]
  readonly ownerAuthorizedScopePaths: readonly string[] | null
  readonly liveRepoDefaultScopePaths: readonly string[] | null
  readonly ownerCeilingPaths: readonly string[]
  readonly planHintOnly: boolean
}

export interface WorkflowNodeReference {
  readonly id: string
  readonly workflow_id: string
  readonly graph_version: number
  readonly node_key?: string
  readonly route_size: JstackTicketPackage['route']['size']
  readonly ticket_id: string
  readonly scope_paths: readonly string[]
  readonly workflow_scope_paths: readonly string[]
  readonly workflow_baseline_commit?: string
  readonly acceptance: readonly string[]
  readonly external_issue: string | null
  readonly node_external_issue?: string | null
  readonly workflow_external_issue?: string | null
  readonly parent_workflow_id?: string | null
  readonly workflow_completion_target?: 'branch_ready' | 'pr_ready' | 'merged'
  readonly graph_node_count?: number
}

export function scopeAllows(scope: string, path: string): boolean {
  return scope === '*' || path === scope || path.startsWith(`${scope}/`)
}

/** 计算两组 scope_paths 的精确交集（空数组表示交集为空）。 */
export function intersectScopePaths(
  left: readonly string[],
  right: readonly string[],
): readonly string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const pushUnique = (path: string) => {
    if (!seen.has(path)) {
      seen.add(path)
      out.push(path)
    }
  }
  for (const l of left) {
    for (const r of right) {
      if (scopeAllows(l, r)) {
        pushUnique(r)
      } else if (scopeAllows(r, l)) {
        pushUnique(l)
      }
    }
  }
  return out
}

const VALID_SCOPE_ORIGINS = new Set<ScopeAuthorityOrigin>([
  'repo_default_unrestricted',
  'repo_owner_narrow',
  'workflow_explicit',
  'child_scope_followup',
  'legacy_unknown',
])

export function parseScopeAuthorityOrigin(value: unknown): ScopeAuthorityOrigin {
  return typeof value === 'string' && VALID_SCOPE_ORIGINS.has(value as ScopeAuthorityOrigin)
    ? (value as ScopeAuthorityOrigin)
    : 'legacy_unknown'
}

/**
 * 区分规划提示（planner `scope_paths`）与真实所有者授权边界：
 * - 来自仓库接入默认授权（`repo_default_unrestricted` / `repo_owner_narrow`）的工作流，实时以 `repo.default_scope_paths`（未配置则 `['*']`）为所有者上限，`plannerScopePaths` 仅作规划提示；
 * - 显式工作流绑定（`workflow_explicit`）、跨工作流子流程（`child_scope_followup`）与来源不明旧配置（`legacy_unknown`）保守保留工作流 `scope_paths` 并与实时 `repo.default_scope_paths` 取交集。
 */
export function computeEffectiveScopeAuthority(input: {
  readonly origin?: ScopeAuthorityOrigin | null
  readonly workflowScopePaths: readonly string[]
  readonly nodeScopePaths: readonly string[]
  readonly ownerAuthorizedScopePaths?: readonly string[] | null
  readonly liveRepoDefaultScopePaths: readonly string[] | null
}): EffectiveScopeAuthority {
  const origin = input.origin ?? 'legacy_unknown'
  const liveRepoScope = input.liveRepoDefaultScopePaths
  const isRepoBound = origin === 'repo_default_unrestricted' || origin === 'repo_owner_narrow'
  const ownerCeilingPaths = isRepoBound
    ? (liveRepoScope ?? ['*'])
    : liveRepoScope === null
      ? [...input.workflowScopePaths]
      : intersectScopePaths(input.workflowScopePaths, liveRepoScope)
  return {
    origin,
    plannerScopePaths: [...input.nodeScopePaths],
    ownerAuthorizedScopePaths: input.ownerAuthorizedScopePaths ?? null,
    liveRepoDefaultScopePaths: liveRepoScope,
    ownerCeilingPaths,
    planHintOnly: isRepoBound,
  }
}

export async function resolveEffectiveScopeAuthorityInTx(
  c: PoolClient,
  input: {
    readonly workflowId: string
    readonly workflowScopePaths: readonly string[]
    readonly nodeScopePaths: readonly string[]
    readonly repoId: string
    readonly repoDefaultScopePaths?: readonly string[] | null
  },
): Promise<EffectiveScopeAuthority> {
  const boundRow = (
    await c.query<{ payload: Record<string, unknown> | null }>(
      `SELECT payload FROM managed_workflow_event
       WHERE workflow_id=$1 AND type='ManagedWorkflowBound'
       ORDER BY seq DESC LIMIT 1`,
      [input.workflowId],
    )
  ).rows[0]
  const payload = boundRow?.payload
  const origin = parseScopeAuthorityOrigin(payload?.scopeOrigin)
  const rawOwnerAuth = payload?.ownerAuthorizedScopePaths
  const ownerAuthorizedScopePaths = Array.isArray(rawOwnerAuth)
    ? rawOwnerAuth.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : null
  let liveRepoDefaultScopePaths = input.repoDefaultScopePaths
  if (liveRepoDefaultScopePaths === undefined) {
    const binding = await getRepoBinding(input.repoId, c)
    liveRepoDefaultScopePaths = binding?.default_scope_paths ?? null
  }
  return computeEffectiveScopeAuthority({
    origin,
    workflowScopePaths: input.workflowScopePaths,
    nodeScopePaths: input.nodeScopePaths,
    ownerAuthorizedScopePaths,
    liveRepoDefaultScopePaths,
  })
}

export interface AutoScopeExpansionVerdict {
  readonly allowed: boolean
  readonly reason: string
  readonly outsideNodePaths: readonly string[]
  readonly authority: EffectiveScopeAuthority
  readonly blockedReason?:
    | 'PROTECTED_PATH_TOUCHED'
    | 'OUTSIDE_OWNER_SCOPE'
    | 'SIBLING_NODE_SCOPE_CONFLICT'
    | 'CONSERVATIVE_MODE_REQUIRES_APPROVAL'
    | 'POLICY_MISSING_OR_REVOKED'
  readonly blockedPaths?: readonly string[]
}

export interface SameWorkflowSiblingScopeConflict {
  readonly siblingNodeId: string
  readonly siblingNodeKey: string
  readonly siblingTicketId: string
  readonly siblingStatus: string
  readonly candidatePath: string
  readonly conflictingScope: string
}

/**
 * 检查候选扩圈路径是否侵入同工作流当前图版本下未归档/未取消兄弟节点（含串行下游 `PENDING` 节点与并行在途节点）的专属 `scope_paths`（#721-38）。
 * 排除泛化 `['*']` 节点，仅对明确划分了具体目录/文件职责的兄弟节点生效，防止当前子票通过自动扩圈把兄弟票的活做进本票。
 */
export async function findSameWorkflowSiblingScopeConflictsInTx(
  c: PoolClient,
  workflowId: string,
  currentNodeId: string,
  candidatePaths: readonly string[],
  currentScopePaths: readonly string[] = [],
): Promise<readonly SameWorkflowSiblingScopeConflict[]> {
  const outsideCurrent = candidatePaths.filter(
    (path) => !currentScopePaths.some((scope) => scopeAllows(scope, path)),
  )
  if (outsideCurrent.length === 0) return []

  const siblingRows = (
    await c.query<{
      id: string
      node_key: string
      ticket_id: string
      status: string
      scope_paths: readonly string[]
      ticket_task_id: string | null
    }>(
      `SELECT n.id, n.node_key, n.ticket_id, n.status, n.scope_paths, n.ticket_task_id
       FROM managed_workflow_node n
       JOIN managed_workflow w
         ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
       WHERE n.workflow_id = $1
         AND n.id <> $2
         AND n.status NOT IN ('ARCHIVED', 'CANCELLED')`,
      [workflowId, currentNodeId],
    )
  ).rows
  if (siblingRows.length === 0) return []

  const conflicts: SameWorkflowSiblingScopeConflict[] = []
  const seen = new Set<string>()
  for (const sib of siblingRows) {
    const rawScopes =
      sib.ticket_task_id !== null
        ? await effectiveNodeScopePathsInTx(c, sib.ticket_task_id, sib.scope_paths)
        : sib.scope_paths
    const concreteScopes = rawScopes.filter((s) => s.trim() !== '' && s.trim() !== '*')
    if (concreteScopes.length === 0) continue

    for (const candidatePath of outsideCurrent) {
      for (const conflictingScope of concreteScopes) {
        if (scopePathsOverlap(candidatePath, conflictingScope)) {
          const key = `${sib.id}|${candidatePath}|${conflictingScope}`
          if (!seen.has(key)) {
            seen.add(key)
            conflicts.push({
              siblingNodeId: sib.id,
              siblingNodeKey: sib.node_key,
              siblingTicketId: sib.ticket_id,
              siblingStatus: sib.status,
              candidatePath,
              conflictingScope,
            })
          }
        }
      }
    }
  }
  return conflicts
}

export async function evaluateAutoScopeExpansionAuthorizationInTx(
  c: PoolClient,
  input: {
    readonly task: ManagedTicketTask
    readonly workflowNode: WorkflowNodeReference
    readonly repoBinding: RepoActionBinding | null
    readonly candidatePaths: readonly string[]
    readonly now: string
  },
): Promise<AutoScopeExpansionVerdict> {
  const authority = await resolveEffectiveScopeAuthorityInTx(c, {
    workflowId: input.workflowNode.workflow_id,
    workflowScopePaths: input.workflowNode.workflow_scope_paths,
    nodeScopePaths: input.workflowNode.scope_paths,
    repoId: input.task.repo_id,
    repoDefaultScopePaths: input.repoBinding?.default_scope_paths ?? null,
  })
  const outsideNodePaths = input.candidatePaths.filter(
    (path) => !input.workflowNode.scope_paths.some((scope) => scopeAllows(scope, path)),
  )
  if (outsideNodePaths.length === 0) {
    return { allowed: true, reason: 'within_node_scope', outsideNodePaths: [], authority }
  }
  const protectedPatterns = effectiveProtectedPaths(input.repoBinding?.protected_paths)
  const hitProtected = outsideNodePaths.filter((path) =>
    protectedPatterns.some((pattern) => matchesProtectedPath(path, pattern)),
  )
  if (hitProtected.length > 0) {
    return {
      allowed: false,
      reason: 'protected_paths',
      outsideNodePaths,
      authority,
      blockedReason: 'PROTECTED_PATH_TOUCHED',
      blockedPaths: hitProtected,
    }
  }
  const outsideCeiling = outsideNodePaths.filter(
    (path) => !authority.ownerCeilingPaths.some((scope) => scopeAllows(scope, path)),
  )
  if (outsideCeiling.length > 0) {
    return {
      allowed: false,
      reason: 'outside_owner_ceiling',
      outsideNodePaths,
      authority,
      blockedReason: 'OUTSIDE_OWNER_SCOPE',
      blockedPaths: outsideCeiling,
    }
  }
  const siblingConflicts = await findSameWorkflowSiblingScopeConflictsInTx(
    c,
    input.workflowNode.workflow_id,
    input.workflowNode.id,
    outsideNodePaths,
    input.workflowNode.scope_paths,
  )
  if (siblingConflicts.length > 0) {
    return {
      allowed: false,
      reason: 'sibling_node_scope_conflict',
      outsideNodePaths,
      authority,
      blockedReason: 'SIBLING_NODE_SCOPE_CONFLICT',
      blockedPaths: [...new Set(siblingConflicts.map((item) => item.candidatePath))],
    }
  }
  if (
    !resolveAutonomyRuntimeCapabilities(input.repoBinding?.autonomy_preset)
      .allowInPlaceScopeExpansion
  ) {
    return {
      allowed: false,
      reason: 'conservative_preset',
      outsideNodePaths,
      authority,
      blockedReason: 'CONSERVATIVE_MODE_REQUIRES_APPROVAL',
      blockedPaths: outsideNodePaths,
    }
  }
  const policies = await listDelegationPoliciesInTx(c, input.task.repo_id)
  if (
    !hasDelegatedScopeExpansionAuthority(input.task.repo_id, outsideNodePaths, input.now, policies)
  ) {
    return {
      allowed: false,
      reason: 'policy_missing_or_denied',
      outsideNodePaths,
      authority,
      blockedReason: 'POLICY_MISSING_OR_REVOKED',
      blockedPaths: outsideNodePaths,
    }
  }
  return {
    allowed: true,
    reason: authority.planHintOnly
      ? 'repo_delegated_scope_auto_expand'
      : 'delegated_policy_auto_expand',
    outsideNodePaths,
    authority,
  }
}

export async function effectiveNodeScopePathsInTx(
  c: PoolClient,
  taskId: string,
  baseScopePaths: readonly string[],
): Promise<readonly string[]> {
  const expanded = await c.query<{ payload: Record<string, unknown> | null }>(
    `SELECT payload FROM managed_ticket_event
     WHERE task_id=$1 AND type='ManagedTicketScopeExpanded'
     ORDER BY seq ASC`,
    [taskId],
  )
  const merged = [...baseScopePaths]
  const seen = new Set(baseScopePaths)
  for (const row of expanded.rows) {
    const added = row.payload?.addedPaths
    if (!Array.isArray(added)) continue
    for (const entry of added) {
      if (typeof entry === 'string' && entry.length > 0 && !seen.has(entry)) {
        seen.add(entry)
        merged.push(entry)
      }
    }
  }
  return merged
}

export async function workflowNodeForTicketInTx(
  c: PoolClient,
  taskId: string,
): Promise<WorkflowNodeReference | null> {
  const row = await c.query<WorkflowNodeReference>(
    `SELECT n.id,n.workflow_id,n.graph_version,n.node_key,n.ticket_id,n.scope_paths,n.acceptance,
       g.plan->>'route_size' AS route_size,
       w.scope_paths AS workflow_scope_paths,
       w.baseline_commit AS workflow_baseline_commit,
       COALESCE(n.external_issue,w.external_issue) AS external_issue,
       n.external_issue AS node_external_issue,
       w.external_issue AS workflow_external_issue,
       (
         SELECT NULLIF(b.payload->>'parentWorkflowId', '')
         FROM managed_workflow_event b
         WHERE b.workflow_id=w.id AND b.type='ManagedWorkflowBound'
         ORDER BY b.seq ASC LIMIT 1
       ) AS parent_workflow_id,
       w.completion_target AS workflow_completion_target,
       (
         SELECT count(*)::int
         FROM managed_workflow_node n2
         WHERE n2.workflow_id=n.workflow_id AND n2.graph_version=n.graph_version
       ) AS graph_node_count
     FROM managed_workflow_node n
     JOIN managed_workflow w ON w.id=n.workflow_id
     JOIN managed_workflow_graph g ON g.workflow_id=n.workflow_id AND g.version=n.graph_version
     WHERE n.ticket_task_id=$1 LIMIT 1`,
    [taskId],
  )
  const found = row.rows[0]
  if (found === undefined) return null
  return {
    ...found,
    scope_paths: await effectiveNodeScopePathsInTx(c, taskId, found.scope_paths),
  }
}

export async function expandManagedTicketScopeInTx(
  c: PoolClient,
  task: ManagedTicketTask,
  rawPaths: readonly string[],
  controlGeneration: number,
  meta?: {
    readonly autoExpanded?: boolean
    readonly reason?: string
  },
): Promise<
  Result<{
    readonly previousScopePaths: readonly string[]
    readonly addedPaths: readonly string[]
    readonly nextScopePaths: readonly string[]
  }>
> {
  const workflowNode = await workflowNodeForTicketInTx(c, task.id)
  if (workflowNode === null) {
    return err(makeError('CONFLICT', '只有绑定到 workflow 节点的 ticket 支持 --expand-scope'))
  }
  const cleanedInputs = rawPaths.map((raw) => {
    const trimmed = stripScopePathTrailingSlashes(
      stripRepoPathLineRef(raw.trim()).replace(/^\.\//, ''),
    )
    return trimmed
  })
  const dirtyInputs = cleanedInputs.filter((item) => !isCleanRepoPathCandidate(item))
  if (dirtyInputs.length > 0) {
    return err(
      makeError('SCHEMA_VIOLATION', `非法或带行号/散文碎片的扩圈路径：${dirtyInputs.join(', ')}`),
    )
  }
  const normalized = normalizedScopePaths(cleanedInputs)
  if (!normalized.ok) return normalized
  if (normalized.value.includes('*')) {
    return err(
      makeError('SCHEMA_VIOLATION', '--expand-scope 不允许通配符 *，请指定具体目录或文件前缀'),
    )
  }
  let candidateNormalized = normalized.value
  // #721-38：自动扩圈（如 review_rework_finding / execute 自动扩圈）严禁吞并同工作流未归档兄弟票的专属范围
  if (meta?.autoExpanded === true && meta.reason !== 'parallel_conflict_cleared_generated_files') {
    const siblingConflicts = await findSameWorkflowSiblingScopeConflictsInTx(
      c,
      workflowNode.workflow_id,
      workflowNode.id,
      candidateNormalized,
      workflowNode.scope_paths,
    )
    if (siblingConflicts.length > 0) {
      const blockedSet = new Set(siblingConflicts.map((item) => item.candidatePath))
      candidateNormalized = candidateNormalized.filter((p) => !blockedSet.has(p))
      if (candidateNormalized.length === 0) {
        return ok({
          previousScopePaths: workflowNode.scope_paths,
          addedPaths: [],
          nextScopePaths: workflowNode.scope_paths,
        })
      }
    }
  }
  const repoBinding = await getRepoBinding(task.repo_id, c)
  const authority = await resolveEffectiveScopeAuthorityInTx(c, {
    workflowId: workflowNode.workflow_id,
    workflowScopePaths: workflowNode.workflow_scope_paths,
    nodeScopePaths: workflowNode.scope_paths,
    repoId: task.repo_id,
    repoDefaultScopePaths: repoBinding?.default_scope_paths ?? null,
  })
  const outsideWorkflow = candidateNormalized.filter(
    (path) => !authority.ownerCeilingPaths.some((wfScope) => scopeAllows(wfScope, path)),
  )
  if (outsideWorkflow.length > 0) {
    return err(
      makeError(
        'STAGE_GATE_FAILED',
        `SCOPE_VIOLATION: 扩圈路径 [${outsideWorkflow.join(', ')}] 超出所有者授权上限 scope_paths（${authority.ownerCeilingPaths.join(', ')}）`,
      ),
    )
  }
  const addedPaths = candidateNormalized.filter(
    (path) => !workflowNode.scope_paths.some((scope) => scopeAllows(scope, path)),
  )
  const nextScopePaths = [...workflowNode.scope_paths, ...addedPaths]
  if (addedPaths.length > 0) {
    const auditMeta = {
      ...(meta?.autoExpanded === true ? { autoExpanded: true } : {}),
      ...(meta?.reason ? { reason: meta.reason } : {}),
    }
    await ticketEvent(c, task.id, 'ManagedTicketScopeExpanded', {
      nodeId: workflowNode.id,
      workflowId: workflowNode.workflow_id,
      addedPaths,
      previousScopePaths: workflowNode.scope_paths,
      nextScopePaths,
      controlGeneration,
      ...auditMeta,
    })
    await workflowEvent(c, workflowNode.workflow_id, 'ManagedWorkflowNodeScopeExpanded', {
      nodeId: workflowNode.id,
      ticketTaskId: task.id,
      addedPaths,
      previousScopePaths: workflowNode.scope_paths,
      nextScopePaths,
      controlGeneration,
      ...auditMeta,
    })
  }
  return ok({
    previousScopePaths: workflowNode.scope_paths,
    addedPaths,
    nextScopePaths,
  })
}

const SCOPE_EXPANSION_CATEGORY_RE = /(?:^|[._:/-])scope[._:/-]?expan/i
const SCOPE_EXPANSION_OPTION_RE =
  /(?:扩展|扩大|放宽|追加|新增|扩圈)[^\n]{0,32}(?:scope_paths|scope|受管范围|工作流范围|节点范围|路径范围|目录范围|白名单)|扩圈|(?:expand|widen|extend)[^\n]{0,32}scope/i
const STOP_OPTION_PREFIX_RE = /^(?:停止|取消|放弃|stop|cancel|reject)/i
const NON_EXPAND_STOP_PREFIX_RE =
  /^(?:不|拒绝|停止|取消|放弃|保持当前|仅在当前|deny|refuse|stop|cancel)/i

export function isScopeExpansionOptionText(text: string): boolean {
  const normalized = text.trim()
  if (NON_EXPAND_STOP_PREFIX_RE.test(normalized)) return false
  return SCOPE_EXPANSION_OPTION_RE.test(normalized)
}

export function isScopeExpansionDecisionMeta(input: {
  readonly actionCategory?: string | null | undefined
  readonly decisionKey?: string | null | undefined
  readonly requestedAction?: string | null | undefined
  readonly constraints?: readonly string[] | undefined
  readonly options?: readonly string[] | undefined
}): boolean {
  if (input.constraints?.some((item) => item.startsWith('scope_expansion:')) === true) return true
  if (
    SCOPE_EXPANSION_CATEGORY_RE.test(input.actionCategory ?? '') ||
    SCOPE_EXPANSION_CATEGORY_RE.test(input.decisionKey ?? '') ||
    SCOPE_EXPANSION_CATEGORY_RE.test(input.requestedAction ?? '')
  ) {
    return true
  }
  return (input.options ?? []).some((option) => isScopeExpansionOptionText(option))
}

export function extractCandidateScopePaths(
  rawResources: readonly string[],
  worktreePath?: string | null | undefined,
): readonly string[] {
  const normalizedWorktree =
    typeof worktreePath === 'string' && worktreePath.trim() !== ''
      ? stripScopePathTrailingSlashes(worktreePath.trim())
      : null
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of rawResources) {
    let trimmed = raw.trim()
    if (trimmed === '') continue
    if (normalizedWorktree !== null) {
      if (trimmed === normalizedWorktree) continue
      if (trimmed.startsWith(`${normalizedWorktree}/`)) {
        trimmed = trimmed.slice(normalizedWorktree.length + 1)
      }
    }
    trimmed = trimmed.replace(/^\.\//, '')
    trimmed = stripRepoPathLineRef(trimmed)
    trimmed = stripScopePathTrailingSlashes(trimmed)
    if (trimmed === '*' || !isRelativeScopePath(trimmed) || !isCleanRepoPathCandidate(trimmed))
      continue
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      out.push(trimmed)
      if (out.length >= 20) break
    }
  }
  return out
}

export interface PreparedScopeExpansionDecision {
  readonly question: string
  readonly options: readonly string[]
  readonly optionSpecs: ReadonlyArray<{
    readonly text: string
    readonly control_effect: DecisionOptionControlEffect
    readonly action_kind?: DecisionOptionActionKind
    readonly action_payload?: Record<string, unknown>
  }>
  readonly constraints: readonly string[]
  readonly expandable: boolean
  readonly repoFollowupEligible?: boolean
  readonly scopedResources?: readonly string[]
}

/**
 * 扫描同仓库全部活跃（非终态）任务的有效 scope_paths，识别与目标扩圈路径重叠的并行写入冲突。
 */
export async function findParallelActiveScopeConflictsInTx(
  c: PoolClient,
  repoId: string,
  excludeTaskId: string,
  candidatePaths: readonly string[],
): Promise<readonly ParallelScopeConflict[]> {
  if (candidatePaths.length === 0) return []
  const rows = (
    await c.query<{
      task_id: string
      ticket_id: string
      base_scope_paths: readonly string[] | null
      workflow_scope_paths: readonly string[] | null
    }>(
      `SELECT t.id AS task_id,
              t.ticket_id,
              cur.base_scope_paths,
              cur.workflow_scope_paths
       FROM managed_ticket_task t
       LEFT JOIN (
         SELECT n.ticket_task_id,
                n.scope_paths AS base_scope_paths,
                w.scope_paths AS workflow_scope_paths
         FROM managed_workflow_node n
         JOIN managed_workflow w
           ON w.id = n.workflow_id AND w.current_graph_version = n.graph_version
       ) cur
         ON cur.ticket_task_id = t.id
       WHERE t.repo_id = $1
         AND t.id <> $2
         AND t.status IN ('READY', 'RUNNING')`,
      [repoId, excludeTaskId],
    )
  ).rows
  if (rows.length === 0) return []
  const others: ParallelTaskScope[] = []
  for (const row of rows) {
    const base =
      Array.isArray(row.base_scope_paths) && row.base_scope_paths.length > 0
        ? row.base_scope_paths
        : Array.isArray(row.workflow_scope_paths)
          ? row.workflow_scope_paths
          : []
    const effective = await effectiveNodeScopePathsInTx(c, row.task_id, base)
    if (effective.length > 0) {
      others.push({
        taskId: row.task_id,
        ticketId: row.ticket_id,
        scopePaths: effective,
      })
    }
  }
  return findParallelScopeConflicts(candidatePaths, others)
}

/**
 * 归一化 scope_paths 扩圈类决策的选项与约束：
 * - 外层 workflow.scope_paths 允许扩圈且未命中有效 protected_paths 时，生成绑定具体路径的可执行批准选项；
 * - 若超出外层 workflow.scope_paths 但全部落在所有者预授权 repo.default_scope_paths 内、未命中敏感/保护路径且无并行写冲突，
 *   标记 `scope_expansion:repo_followup_eligible`，允许在保留已执行工作流图的前提下发起受控后续子工作流；
 * - 其余越界、并行写冲突、命中保护路径或缺少有效相对路径时，移除无法兑现的扩圈承诺选项并写明外层约束。
 */
export async function prepareScopeExpansionDecisionInTx(
  c: PoolClient,
  task: ManagedTicketTask,
  input: {
    readonly question: string
    readonly options: readonly string[]
    readonly affectedResources: readonly string[]
  },
): Promise<PreparedScopeExpansionDecision> {
  const [workflowNode, repoBinding] = await Promise.all([
    workflowNodeForTicketInTx(c, task.id),
    getRepoBinding(task.repo_id, c),
  ])
  const authority =
    workflowNode === null
      ? null
      : await resolveEffectiveScopeAuthorityInTx(c, {
          workflowId: workflowNode.workflow_id,
          workflowScopePaths: workflowNode.workflow_scope_paths,
          nodeScopePaths: workflowNode.scope_paths,
          repoId: task.repo_id,
          repoDefaultScopePaths: repoBinding?.default_scope_paths ?? null,
        })
  const candidatePaths = extractCandidateScopePaths(input.affectedResources, task.worktree_path)
  const addedPaths =
    workflowNode === null
      ? []
      : candidatePaths.filter(
          (path) => !workflowNode.scope_paths.some((scope) => scopeAllows(scope, path)),
        )
  const outsideWorkflow =
    workflowNode === null || authority === null
      ? candidatePaths
      : addedPaths.filter(
          (path) => !authority.ownerCeilingPaths.some((wfScope) => scopeAllows(wfScope, path)),
        )
  const protectedPatterns = effectiveProtectedPaths(repoBinding?.protected_paths)
  const protectedPaths = addedPaths.filter((path) =>
    protectedPatterns.some((pattern) => matchesProtectedPath(path, pattern)),
  )
  const nonExpansionAlternatives = input.options.filter((opt) => {
    const trimmed = opt.trim()
    return (
      trimmed !== '' &&
      trimmed !== '批准本次继续（仅一次）' &&
      !isScopeExpansionOptionText(trimmed) &&
      !STOP_OPTION_PREFIX_RE.test(trimmed) &&
      !/^(?:不|拒绝|deny|refuse|decline|no\b)/i.test(trimmed)
    )
  })

  if (
    workflowNode !== null &&
    addedPaths.length > 0 &&
    outsideWorkflow.length === 0 &&
    protectedPaths.length === 0
  ) {
    const conflicts = resolveAutonomyRuntimeCapabilities(repoBinding?.autonomy_preset)
      .allowInPlaceScopeExpansion
      ? []
      : await findParallelActiveScopeConflictsInTx(c, task.repo_id, task.id, addedPaths)
    if (conflicts.length > 0) {
      const conflictSummary = conflicts
        .slice(0, 4)
        .map((item) => `${item.ticketId}(${item.conflictingScope})`)
        .join(', ')
      const fallbackContinue = `保持当前允许范围 [${workflowNode.scope_paths.join(', ')}] 继续尝试`
      const secondary =
        nonExpansionAlternatives.length > 0
          ? nonExpansionAlternatives.slice(0, 8)
          : [fallbackContinue]
      const options = ['停止并等待人工处理（并行写冲突）', ...secondary]
      return {
        question:
          `${input.question}\n\n控制面核验：目标路径 [${addedPaths.join(', ')}] 与活跃并行任务 [${conflictSummary}] ` +
          '写入范围存在重叠冲突，受并行写隔离约束禁止自动扩圈，需由人工协调后处理。',
        options,
        optionSpecs: [
          { text: '停止并等待人工处理（并行写冲突）', control_effect: 'stop_and_wait' },
          ...secondary.map((text) => ({ text, control_effect: 'business_choice' as const })),
        ],
        constraints: [
          'scope_expansion:parallel_write_conflict',
          `parallel_write_conflicts:${JSON.stringify(conflicts)}`,
          `requested_scope_paths:${JSON.stringify(addedPaths)}`,
          `node_scope_paths:${JSON.stringify(workflowNode.scope_paths)}`,
          `workflow_scope_paths:${JSON.stringify(workflowNode.workflow_scope_paths)}`,
        ],
        expandable: false,
      }
    }
    const fallbackContinue = `保持当前允许范围 [${workflowNode.scope_paths.join(', ')}] 继续尝试`
    const secondary =
      nonExpansionAlternatives.length > 0
        ? nonExpansionAlternatives.slice(0, 8)
        : [fallbackContinue]
    const primaryOption = `批准将当前节点 scope_paths 扩展至 [${addedPaths.join(', ')}] 并继续执行`
    return {
      question: input.question,
      options: [primaryOption, ...secondary, '停止并等待人工处理'],
      optionSpecs: [
        {
          text: primaryOption,
          control_effect: 'approve_once',
          action_kind: 'expand_scope',
          action_payload: { expand_scope_paths: [...addedPaths] },
        },
        ...secondary.map((text) => ({ text, control_effect: 'business_choice' as const })),
        {
          text: '停止并等待人工处理',
          control_effect: 'stop_and_wait',
          action_kind: 'stop_and_wait',
        },
      ],
      constraints: [
        'scope_expansion:expandable',
        'scope_expansion_option_id:option-1',
        `scope_expansion_paths:${JSON.stringify(addedPaths)}`,
        `node_scope_paths:${JSON.stringify(workflowNode.scope_paths)}`,
        `workflow_scope_paths:${JSON.stringify(workflowNode.workflow_scope_paths)}`,
      ],
      expandable: true,
      scopedResources: addedPaths.map((path) => `scope:${path}`),
    }
  }

  // 工作流外技术扩圈：仅当所有者已预授权 repo.default_scope_paths、未命中保护/敏感路径且无并行冲突时，允许创建后续子工作流
  let parallelConflicts: readonly ParallelScopeConflict[] = []
  if (workflowNode !== null && outsideWorkflow.length > 0 && protectedPaths.length === 0) {
    const repoDefaultScopes = repoBinding?.default_scope_paths ?? null
    const allWithinRepoDefault =
      repoDefaultScopes !== null &&
      repoDefaultScopes.length > 0 &&
      outsideWorkflow.every((path) =>
        repoDefaultScopes.some((repoScope) => scopeAllows(repoScope, path)),
      )
    const hitsSensitive = outsideWorkflow.some((path) =>
      HIGH_AUTONOMY_SENSITIVE_CODE_PATHS.some((pat) => matchesProtectedPath(path, pat)),
    )
    if (allWithinRepoDefault && !hitsSensitive) {
      parallelConflicts = await findParallelActiveScopeConflictsInTx(
        c,
        task.repo_id,
        task.id,
        outsideWorkflow,
      )
      if (parallelConflicts.length === 0) {
        const fallbackContinue = `保持当前允许范围 [${workflowNode.scope_paths.join(', ')}] 继续尝试`
        const secondary =
          nonExpansionAlternatives.length > 0
            ? nonExpansionAlternatives.slice(0, 8)
            : [fallbackContinue]
        const primaryFollowup = `提出受控跨工作流技术扩圈子流程（范围 [${outsideWorkflow.join(', ')}]）并暂停当前工单等待衔接`
        return {
          question:
            `${input.question}\n\n控制面核验：路径 [${outsideWorkflow.join(', ')}] 超出当前工作流图，但已落入所有者预授权的 ` +
            `repo.default_scope_paths=[${repoDefaultScopes.join(', ')}] 且无并行写冲突；可提出受控后续子工作流继续交付。`,
          options: [primaryFollowup, ...secondary, '停止并等待人工处理'],
          optionSpecs: [
            { text: primaryFollowup, control_effect: 'approve_once' },
            ...secondary.map((text) => ({ text, control_effect: 'business_choice' as const })),
            { text: '停止并等待人工处理', control_effect: 'stop_and_wait' },
          ],
          constraints: [
            'scope_expansion:repo_followup_eligible',
            'scope_expansion_option_id:option-1',
            `scope_expansion_paths:${JSON.stringify(outsideWorkflow)}`,
            `outside_workflow_paths:${JSON.stringify(outsideWorkflow)}`,
            `repo_default_scope_paths:${JSON.stringify(repoDefaultScopes)}`,
            `node_scope_paths:${JSON.stringify(workflowNode.scope_paths)}`,
            `workflow_scope_paths:${JSON.stringify(workflowNode.workflow_scope_paths)}`,
          ],
          expandable: true,
          repoFollowupEligible: true,
          scopedResources: outsideWorkflow.map((path) => `scope:${path}`),
        }
      }
    }
  }

  const boundaryNotice =
    parallelConflicts.length > 0
      ? `控制面核验：路径 [${outsideWorkflow.join(', ')}] 与活跃并行任务 [${parallelConflicts.map((item) => `${item.ticketId}(${item.conflictingScope})`).join(', ')}] 存在写范围重叠冲突，受并行写隔离约束禁止自动发起跨工作流扩圈；请人工协调冲突后再继续。`
      : outsideWorkflow.length > 0
        ? `控制面核验：目标路径 [${outsideWorkflow.join(', ')}] 超出外层 workflow.scope_paths=[${workflowNode?.workflow_scope_paths.join(', ') ?? ''}]，受工作流不可变绑定约束无法在当前工单内直接扩圈；请停止当前工单，扩宽仓库默认范围或工作流 scope_paths 后重新派单。`
        : protectedPaths.length > 0
          ? `控制面核验：目标路径 [${protectedPaths.join(', ')}] 命中仓库 protected_paths 红线，受安全隔离约束禁止自动扩圈，需由人工显式确认。`
          : workflowNode === null
            ? '控制面核验：当前工单未绑定工作流节点，无法在工单内直接扩圈。'
            : '控制面核验：当前扩圈请求未声明可校验的新增相对路径，无法在工单内直接扩圈。'
  const fallbackContinue =
    workflowNode !== null
      ? `保持当前允许范围 [${workflowNode.scope_paths.join(', ')}] 继续尝试`
      : '保持当前范围继续尝试'
  const secondary =
    nonExpansionAlternatives.length > 0 ? nonExpansionAlternatives.slice(0, 8) : [fallbackContinue]

  const stopLead = '停止当前工单，调整仓库或工作流 scope_paths 后重新派单（推荐）'
  return {
    question: `${input.question}\n\n${boundaryNotice}`,
    options: [stopLead, ...secondary],
    optionSpecs: [
      { text: stopLead, control_effect: 'stop_and_wait' },
      ...secondary.map((text) => ({ text, control_effect: 'business_choice' as const })),
    ],
    constraints: [
      parallelConflicts.length > 0
        ? 'scope_expansion:parallel_write_conflict'
        : outsideWorkflow.length > 0
          ? 'scope_expansion:blocked_by_workflow'
          : protectedPaths.length > 0
            ? 'scope_expansion:hits_protected_paths'
            : 'scope_expansion:unresolvable_paths',
      ...(parallelConflicts.length > 0
        ? [`parallel_write_conflicts:${JSON.stringify(parallelConflicts)}`]
        : []),
      ...(outsideWorkflow.length > 0
        ? [`outside_workflow_paths:${JSON.stringify(outsideWorkflow)}`]
        : []),
      ...(protectedPaths.length > 0
        ? [`protected_scope_paths:${JSON.stringify(protectedPaths)}`]
        : []),
      ...(candidatePaths.length > 0
        ? [`requested_scope_paths:${JSON.stringify(candidatePaths)}`]
        : []),
      `node_scope_paths:${JSON.stringify(workflowNode?.scope_paths ?? [])}`,
      `workflow_scope_paths:${JSON.stringify(workflowNode?.workflow_scope_paths ?? [])}`,
    ],
    expandable: false,
  }
}

export interface SpawnScopeFollowupResult {
  readonly childWorkflowId: string
  readonly parentWorkflowId: string
  readonly requestedPaths: readonly string[]
  readonly repoDefaultScopePaths: readonly string[]
}

/**
 * 在不变更已执行工作流图的前提下，在所有者预授权 repo.default_scope_paths 内创建一个受控后续 ROUTING 子工作流。
 */
export async function spawnControlledScopeFollowupWorkflowInTx(
  c: PoolClient,
  input: {
    readonly task: ManagedTicketTask
    readonly rawPaths: readonly string[]
    readonly activePolicies: readonly DelegationPolicyVersion[]
    readonly now: string
    readonly rationale?: string
  },
): Promise<Result<SpawnScopeFollowupResult>> {
  const workflowNode = await workflowNodeForTicketInTx(c, input.task.id)
  if (workflowNode === null) {
    return err(makeError('CONFLICT', '仅绑定到 workflow 的任务支持生成受控扩圈子工作流'))
  }
  const normalized = normalizedScopePaths(input.rawPaths)
  if (!normalized.ok || normalized.value.length === 0) {
    return err(makeError('SCHEMA_VIOLATION', '受控跨工作流扩圈缺少合法目标路径'))
  }
  if (normalized.value.includes('*')) {
    return err(makeError('SCHEMA_VIOLATION', '受控扩圈禁止通配符 *'))
  }
  const requestedPaths = normalized.value
  const repoBinding = await getRepoBinding(input.task.repo_id, c)
  if (repoBinding === null) {
    return err(makeError('NOT_FOUND', '找不到仓库绑定配置'))
  }
  const repoDefaults = repoBinding.default_scope_paths
  if (repoDefaults === null || repoDefaults.length === 0) {
    return err(
      makeError(
        'PERMISSION_DENIED',
        'REPO_DEFAULT_SCOPE_MISSING: 仓库未配置所有者预授权的 default_scope_paths，禁止跨工作流扩圈',
      ),
    )
  }
  const outsideRepo = requestedPaths.filter(
    (path) => !repoDefaults.some((repoScope) => scopeAllows(repoScope, path)),
  )
  if (outsideRepo.length > 0) {
    return err(
      makeError(
        'PERMISSION_DENIED',
        `OUTSIDE_REPO_DEFAULT_SCOPE: 路径 [${outsideRepo.join(', ')}] 超出仓库预授权 default_scope_paths=[${repoDefaults.join(', ')}]`,
      ),
    )
  }
  const protectedPatterns = effectiveProtectedPaths(repoBinding.protected_paths)
  const hitProtected = requestedPaths.filter(
    (path) =>
      protectedPatterns.some((pat) => matchesProtectedPath(path, pat)) ||
      HIGH_AUTONOMY_SENSITIVE_CODE_PATHS.some((pat) => matchesProtectedPath(path, pat)),
  )
  if (hitProtected.length > 0) {
    return err(
      makeError(
        'PERMISSION_DENIED',
        `PROTECTED_PATH_TOUCHED: 跨工作流扩圈命中保护/敏感路径 [${hitProtected.join(', ')}]，须由人工批准`,
      ),
    )
  }
  if (
    !hasDelegatedScopeExpansionAuthority(
      input.task.repo_id,
      requestedPaths,
      input.now,
      input.activePolicies,
    )
  ) {
    return err(
      makeError(
        'PERMISSION_DENIED',
        'POLICY_MISSING_OR_REVOKED: 缺少有效且未撤销的 scope: 委托策略，禁止自动生成扩圈子工作流',
      ),
    )
  }
  const conflicts = await findParallelActiveScopeConflictsInTx(
    c,
    input.task.repo_id,
    input.task.id,
    requestedPaths,
  )
  if (conflicts.length > 0) {
    const preview = conflicts
      .slice(0, 4)
      .map((item) => `${item.ticketId}(${item.conflictingScope})`)
      .join(', ')
    return err(
      makeError(
        'CONFLICT',
        `PARALLEL_WRITE_CONFLICT: 目标路径与活跃并行任务 [${preview}] 存在重叠，拒绝自动扩圈`,
      ),
    )
  }

  const parentRow = (
    await c.query<{
      id: string
      package_digest: string
      repo_config_digest: string
      baseline_commit: string
      baseline_source: string
      worktree_root: string
      request: string
      scope_paths: readonly string[]
      completion_target: 'branch_ready' | 'pr_ready' | 'merged'
      verification_contract: unknown
    }>(
      `SELECT id, package_digest, repo_config_digest, baseline_commit, baseline_source,
              worktree_root, request, scope_paths, completion_target, verification_contract
       FROM managed_workflow WHERE id=$1 FOR SHARE`,
      [workflowNode.workflow_id],
    )
  ).rows[0]
  if (parentRow === undefined) {
    return err(makeError('NOT_FOUND', '找不到父工作流'))
  }

  const childWorkflowId = randomUUID()
  const childScopes = [...new Set([...workflowNode.scope_paths, ...requestedPaths])].slice(0, 50)
  const childRequest =
    `[Controlled Scope Follow-up from workflow ${parentRow.id} / task ${input.task.id} (${input.task.ticket_id})]\n` +
    `Expanded technical scope paths (within repo.default_scope_paths): [${requestedPaths.join(', ')}]\n` +
    (input.rationale ? `Rationale: ${input.rationale.slice(0, 800)}\n` : '') +
    `Original request: ${parentRow.request}`.slice(0, 16000)

  await c.query(
    `INSERT INTO managed_workflow(
       id, repo_id, package_digest, repo_config_digest, baseline_commit, baseline_source,
       worktree_root, request, scope_paths, external_issue, completion_target, status, verification_contract
     ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,NULL,$10,'ROUTING',$11::jsonb)`,
    [
      childWorkflowId,
      input.task.repo_id,
      parentRow.package_digest,
      parentRow.repo_config_digest,
      parentRow.baseline_commit,
      parentRow.baseline_source,
      parentRow.worktree_root,
      childRequest,
      JSON.stringify(childScopes),
      parentRow.completion_target,
      JSON.stringify(parentRow.verification_contract ?? null),
    ],
  )
  const parentUsage = await readTaskBudgetUsage(c, input.task.id)
  const parentInheritance = readReplanBudgetInheritance(input.task.handoff)
  const replanBudgetInheritance: ReplanBudgetInheritance = {
    root_task_id: parentInheritance?.root_task_id ?? input.task.id,
    root_workflow_id: parentInheritance?.root_workflow_id ?? parentRow.id,
    inherited_cost_usd: Number(
      ((parentUsage.cost_usd ?? 0) + (parentInheritance?.inherited_cost_usd ?? 0)).toFixed(6),
    ),
    inherited_tokens: (parentUsage.tokens ?? 0) + (parentInheritance?.inherited_tokens ?? 0),
    inherited_rescues: (parentInheritance?.inherited_rescues ?? 0) + 1,
    strategy_fingerprint: `scope_followup:${requestedPaths.join(',')}`,
  }

  await workflowEvent(c, childWorkflowId, 'ManagedWorkflowBound', {
    repoId: input.task.repo_id,
    packageDigest: parentRow.package_digest,
    baselineCommit: parentRow.baseline_commit,
    baselineSource: parentRow.baseline_source,
    repoConfigDigest: parentRow.repo_config_digest,
    worktreeRoot: parentRow.worktree_root,
    scopePaths: childScopes,
    scopeOrigin: 'child_scope_followup',
    ownerAuthorizedScopePaths: childScopes,
    externalIssue: null,
    completionTarget: parentRow.completion_target,
    parentWorkflowId: parentRow.id,
    parentTaskId: input.task.id,
    scopeExpansionPaths: requestedPaths,
    replanBudgetInheritance,
  })
  await inheritWorkflowObligationLedgerInTx(c, {
    parentWorkflowId: parentRow.id,
    parentTaskId: input.task.id,
    childWorkflowId,
    childCompletionTarget: parentRow.completion_target,
    fallbackTitle: input.task.ticket_title,
    tickets: [],
    nodesByKey: new Map(),
    reason: 'child_scope_followup',
  })
  await workflowEvent(c, parentRow.id, 'ManagedWorkflowChildScopeProposed', {
    childWorkflowId,
    parentTaskId: input.task.id,
    nodeId: workflowNode.id,
    requestedPaths,
    repoDefaultScopePaths: repoDefaults,
  })
  await ticketEvent(c, input.task.id, 'ManagedTicketScopeFollowupSpawned', {
    childWorkflowId,
    parentWorkflowId: parentRow.id,
    requestedPaths,
    repoDefaultScopePaths: repoDefaults,
  })

  return ok({
    childWorkflowId,
    parentWorkflowId: parentRow.id,
    requestedPaths,
    repoDefaultScopePaths: repoDefaults,
  })
}

export function parseJsonStringArrayConstraint(
  constraints: readonly string[],
  prefix: string,
): readonly string[] | null {
  const raw = constraints.find((item) => item.startsWith(prefix))
  if (raw === undefined) return null
  try {
    const parsed = JSON.parse(raw.slice(prefix.length)) as unknown
    if (!Array.isArray(parsed)) return null
    return parsed.filter((item): item is string => typeof item === 'string')
  } catch {
    return null
  }
}

export function parseJsonConstraintPaths(
  constraints: readonly string[],
  prefixes: readonly string[],
): readonly string[] {
  for (const prefix of prefixes) {
    const parsed = parseJsonStringArrayConstraint(constraints, prefix)
    if (parsed !== null && parsed.length > 0) return parsed
  }
  return []
}

/**
 * 在人工答复或人工覆盖批准扩圈选项时，在同一事务内实际扩展受管节点 scope_paths。
 * 返回 null 表示本次选择未请求扩圈；返回新 scope_paths 表示已完成受控扩圈落盘。
 */
export async function applyApprovedScopeExpansionInTx(
  c: PoolClient,
  task: ManagedTicketTask,
  request: DecisionRequest,
  option: { readonly id: string; readonly text: string },
  nextControlGeneration: number,
): Promise<Result<readonly string[] | null>> {
  const isScopeDecision = isScopeExpansionDecisionMeta({
    actionCategory: request.action_category,
    decisionKey: request.decision_key,
    constraints: request.constraints,
    options: request.options.map((entry) => entry.text),
  })
  if (!isScopeDecision) return ok(null)

  const boundOption = request.constraints.find((item) =>
    item.startsWith('scope_expansion_option_id:'),
  )
  let wantsExpand = false
  if (boundOption !== undefined) {
    wantsExpand = boundOption.slice('scope_expansion_option_id:'.length) === option.id
  } else if (
    request.constraints.includes('scope_expansion:blocked_by_workflow') ||
    request.constraints.includes('scope_expansion:unresolvable_paths')
  ) {
    wantsExpand = isScopeExpansionOptionText(option.text)
  } else {
    wantsExpand =
      isScopeExpansionOptionText(option.text) ||
      (!option.text.trim().startsWith('保持当前允许范围') &&
        SCOPE_EXPANSION_CATEGORY_RE.test(request.action_category))
  }
  if (!wantsExpand) return ok(null)

  const boundPaths = parseJsonStringArrayConstraint(request.constraints, 'scope_expansion_paths:')
  const candidatePaths =
    boundPaths ?? extractCandidateScopePaths(request.impact.affected_resources, task.worktree_path)
  if (candidatePaths.length === 0) {
    return err(
      makeError(
        'STAGE_GATE_FAILED',
        'SCOPE_VIOLATION: 扩圈决策缺少可校验的目标相对路径，禁止空放行；请调整仓库或工作流 scope_paths 后重派',
      ),
    )
  }

  const expanded = await expandManagedTicketScopeInTx(
    c,
    task,
    candidatePaths,
    nextControlGeneration,
  )
  if (!expanded.ok) return expanded
  return ok(expanded.value.nextScopePaths)
}
