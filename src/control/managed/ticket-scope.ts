import type { PoolClient } from 'pg'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ManagedTicketTask } from '../../contracts/managed.js'
import type { DecisionRequest, JstackTicketPackage } from '../../generated/managed.js'
import { effectiveProtectedPaths, matchesProtectedPath } from '../../shared/redline-policy.js'
import {
  isRelativeScopePath,
  normalizedScopePaths,
  stripScopePathTrailingSlashes,
} from '../../shared/scope-paths.js'
import { getRepoBinding } from './action-store.js'
import { ticketEvent } from './ticket-store.js'
import { workflowEvent } from './workflow-store.js'

export interface WorkflowNodeReference {
  readonly id: string
  readonly workflow_id: string
  readonly graph_version: number
  readonly route_size: JstackTicketPackage['route']['size']
  readonly ticket_id: string
  readonly scope_paths: readonly string[]
  readonly workflow_scope_paths: readonly string[]
  readonly acceptance: readonly string[]
  readonly external_issue: string | null
}

export function scopeAllows(scope: string, path: string): boolean {
  return scope === '*' || path === scope || path.startsWith(`${scope}/`)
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
    `SELECT n.id,n.workflow_id,n.graph_version,n.ticket_id,n.scope_paths,n.acceptance,
       g.plan->>'route_size' AS route_size,
       w.scope_paths AS workflow_scope_paths,
       COALESCE(w.external_issue,n.external_issue) AS external_issue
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
  const normalized = normalizedScopePaths(rawPaths)
  if (!normalized.ok) return normalized
  if (normalized.value.includes('*')) {
    return err(
      makeError('SCHEMA_VIOLATION', '--expand-scope 不允许通配符 *，请指定具体目录或文件前缀'),
    )
  }
  const outsideWorkflow = normalized.value.filter(
    (path) => !workflowNode.workflow_scope_paths.some((wfScope) => scopeAllows(wfScope, path)),
  )
  if (outsideWorkflow.length > 0) {
    return err(
      makeError(
        'STAGE_GATE_FAILED',
        `SCOPE_VIOLATION: 扩圈路径 [${outsideWorkflow.join(', ')}] 超出 workflow 外层 scope_paths（${workflowNode.workflow_scope_paths.join(', ')}）`,
      ),
    )
  }
  const addedPaths = normalized.value.filter(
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
    trimmed = stripScopePathTrailingSlashes(trimmed)
    if (trimmed === '*' || !isRelativeScopePath(trimmed)) continue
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
  readonly constraints: readonly string[]
  readonly expandable: boolean
  readonly scopedResources?: readonly string[]
}

/**
 * 归一化 scope_paths 扩圈类决策的选项与约束：
 * - 外层 workflow.scope_paths 允许扩圈且未命中有效 protected_paths 时，生成绑定具体路径的可执行批准选项；
 * - 超出外层 workflow.scope_paths、命中保护路径或缺少有效相对路径时，移除无法兑现的扩圈承诺选项并写明外层约束。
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
  const candidatePaths = extractCandidateScopePaths(input.affectedResources, task.worktree_path)
  const addedPaths =
    workflowNode === null
      ? []
      : candidatePaths.filter(
          (path) => !workflowNode.scope_paths.some((scope) => scopeAllows(scope, path)),
        )
  const outsideWorkflow =
    workflowNode === null
      ? candidatePaths
      : addedPaths.filter(
          (path) =>
            !workflowNode.workflow_scope_paths.some((wfScope) => scopeAllows(wfScope, path)),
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
    const fallbackContinue = `保持当前允许范围 [${workflowNode.scope_paths.join(', ')}] 继续尝试`
    const secondary =
      nonExpansionAlternatives.length > 0
        ? nonExpansionAlternatives.slice(0, 8)
        : [fallbackContinue]
    return {
      question: input.question,
      options: [
        `批准将当前节点 scope_paths 扩展至 [${addedPaths.join(', ')}] 并继续执行`,
        ...secondary,
        '停止并等待人工处理',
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

  const boundaryNotice =
    outsideWorkflow.length > 0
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

  return {
    question: `${input.question}\n\n${boundaryNotice}`,
    options: ['停止当前工单，调整仓库或工作流 scope_paths 后重新派单（推荐）', ...secondary],
    constraints: [
      outsideWorkflow.length > 0
        ? 'scope_expansion:blocked_by_workflow'
        : protectedPaths.length > 0
          ? 'scope_expansion:hits_protected_paths'
          : 'scope_expansion:unresolvable_paths',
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

function parseJsonStringArrayConstraint(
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
