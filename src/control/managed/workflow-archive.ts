import { lstat, mkdir, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { err, errorFrom, makeError, ok, type Result } from '../../contracts/errors.js'
import type {
  ManagedTicketStageRecord,
  ManagedTicketTask,
  ManagedWorkflow,
  ManagedWorkflowNode,
  ManagedWorkflowStatus,
} from '../../contracts/managed.js'
import type { PullRequestStateGateway } from '../../contracts/pull-request-state.js'
import { asRole } from '../../fact/db.js'
import { fetchMergedBaseIntoWorktree } from '../../fact/git-push.js'
import { GitWorkspace, managedBaselineBranch } from '../../fact/git-workspace.js'
import type { JstackRoutePackage, JstackRoutePlan } from '../../generated/managed.js'
import { sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import { resolveGitRemoteTimeoutMs } from '../../shared/managed-limits.js'
import { parseRepoVerification } from '../../shared/project-verification.js'
import {
  effectiveProtectedPaths,
  matchesProtectedPath,
  type RepoElevatedReviewPolicy,
} from '../../shared/redline-policy.js'
import {
  type BoundPullRequest,
  checkGateMatchesEvidence,
  observeBoundPullRequest,
} from './check-reconcile.js'
import { listCheckEvidence, listCheckEvidenceInTx } from './check-store.js'
import { reconcileTicketHeadDrift } from './head-drift.js'
import { convergeClosedUnmergedPrTask } from './pr-closed-convergence.js'
import { readLatestObligationLedgerInTx } from './requirement-obligations.js'
import { buildTicketPackageForNode } from './route-protocol.js'
import { createManagedTicketTaskFromPackage } from './ticket-context.js'
import { stageGateDigest } from './ticket-protocol.js'
import { scopeAllows } from './ticket-scope.js'
import {
  assertManagedTicketStatusTransition,
  getManagedTicketTask,
  ticketEvent,
} from './ticket-store.js'
import {
  commitExists,
  createTicketRepository,
  diffDigest,
  formatWorkflowNodeBranch,
  inspectTicketWorktree,
  integrateDependencyCommits,
  isAncestor,
  populateConflictInputRefsAndSummary,
  probeAndIntegrateDependencyCommits,
  reattachWorktreeToBoundBranch,
  resolveExpectedTicketBranchInTx,
} from './ticket-workspace.js'
import {
  attachNodeTicket,
  insertWorkflowEvidence,
  listWorkflowNodes,
  listWorkflowNodesInTx,
  type ManagedWorkflowClaim,
  nodeStatusForTicket,
  setNodeStatus,
  withManagedWorkflowClaim,
  workflowEvent,
} from './workflow-store.js'

export interface RepoLocation {
  readonly id: string
  readonly local_path: string | null
  readonly remote_url: string
  readonly default_branch: string
  readonly git_remote_timeout_ms?: number | null
}

export async function repoLocation(repoId: string): Promise<
  Result<{
    readonly id: string
    readonly local_path: string
    readonly remote_url: string
    readonly default_branch: string
    readonly git_remote_timeout_ms: number | null
  }>
> {
  const result = await asRole('keel_control', (c) =>
    c.query<RepoLocation>(
      'SELECT id,local_path,remote_url,default_branch,git_remote_timeout_ms FROM repo WHERE id=$1',
      [repoId],
    ),
  )
  const repo = result.rows[0]
  if (repo === undefined) return err(makeError('NOT_FOUND', '找不到 repo'))
  if (repo.local_path === null || !repo.local_path.startsWith('/'))
    return err(makeError('WORKSPACE_ERROR', 'managed workflow 需要 repo.local_path'))
  let path: string
  try {
    path = await realpath(repo.local_path)
  } catch {
    return err(makeError('WORKSPACE_ERROR', 'repo.local_path 不可用'))
  }
  return ok({
    id: repo.id,
    local_path: path,
    remote_url: repo.remote_url,
    default_branch: repo.default_branch,
    git_remote_timeout_ms:
      typeof repo.git_remote_timeout_ms === 'number' ? repo.git_remote_timeout_ms : null,
  })
}

/**
 * 解析 workflow 读取与克隆的对象源。
 *
 * `local_path` 在两种模式下都作为绑定门槛；`remote_mirror` 从 bare mirror 与
 * 固定基线引用读取（放在 `refs/heads/` 以兼容 `--single-branch`，并防止远端强推后被 GC 回收）。
 */
export async function workflowSource(
  workflow: ManagedWorkflow,
): Promise<Result<{ readonly path: string; readonly sourceBranch?: string }>> {
  const repo = await repoLocation(workflow.repo_id)
  if (!repo.ok) return repo
  if ((workflow.baseline_source ?? 'local') === 'local') {
    return ok({ path: repo.value.local_path })
  }
  const path = new GitWorkspace().managedMirrorPath(workflow.repo_id)
  if (!(await commitExists(path, workflow.baseline_commit))) {
    return err(makeError('WORKSPACE_ERROR', '镜像中缺少 workflow 基线'))
  }
  return ok({ path, sourceBranch: managedBaselineBranch(workflow.id) })
}

export function depsDone(
  nodes: readonly ManagedWorkflowNode[],
  node: ManagedWorkflowNode,
): boolean {
  const byKey = new Map(nodes.map((entry) => [entry.node_key, entry]))
  return node.depends_on.every((key) => {
    const dependency = byKey.get(key)
    return dependency?.status === 'ARCHIVED'
  })
}

interface ResolvedNodeBaseline {
  readonly commit: string
  readonly sourcePath: string
  readonly fanInDependencies: readonly {
    readonly key: string
    readonly commit: string
    readonly sourcePath: string
  }[]
}

async function nodeBaseCommit(
  repoPath: string,
  workflow: ManagedWorkflow,
  nodes: readonly ManagedWorkflowNode[],
  node: ManagedWorkflowNode,
): Promise<Result<ResolvedNodeBaseline>> {
  if (node.depends_on.length === 0) {
    return ok({ commit: workflow.baseline_commit, sourcePath: repoPath, fanInDependencies: [] })
  }
  const byKey = new Map(nodes.map((entry) => [entry.node_key, entry]))
  const commits: { key: string; commit: string; sourcePath: string }[] = []
  for (const key of node.depends_on) {
    const dependency = byKey.get(key)
    if (
      dependency === undefined ||
      dependency.output_commit === null ||
      dependency.worktree_path === null
    )
      return err(makeError('CONFLICT', `依赖 ${key} 没有可用的输出 commit`))
    commits.push({
      key,
      commit: dependency.output_commit,
      sourcePath: dependency.worktree_path,
    })
  }
  for (const candidate of commits) {
    let covers = true
    for (const other of commits) {
      if (other.commit === candidate.commit) continue
      if (!(await isAncestor(candidate.sourcePath, other.commit, candidate.commit))) {
        covers = false
        break
      }
    }
    if (covers) {
      return ok({
        commit: candidate.commit,
        sourcePath: candidate.sourcePath,
        fanInDependencies: [],
      })
    }
  }
  const first = commits[0]
  if (first === undefined) {
    return err(makeError('CONFLICT', '多依赖基线缺少有效前置提交'))
  }
  return ok({
    commit: first.commit,
    sourcePath: first.sourcePath,
    fanInDependencies: commits,
  })
}

function nodeBranch(workflow: ManagedWorkflow, node: ManagedWorkflowNode): string {
  return formatWorkflowNodeBranch(workflow.id, node.node_key)
}

export async function cloneFromManagedSource(
  workflow: ManagedWorkflow,
  sourcePath: string,
  targetPath: string,
  branch: string,
  baseCommit: string,
  sourceBranch: string | undefined,
  fallbackDetail: string,
): Promise<Result<void>> {
  const repo = await repoLocation(workflow.repo_id).catch(() => null)
  const repoTimeoutMs = repo !== null && repo.ok ? repo.value.git_remote_timeout_ms : null
  const resolvedTimeoutMs = resolveGitRemoteTimeoutMs(repoTimeoutMs)
  const runClone = async (): Promise<Result<void>> => {
    try {
      await createTicketRepository(
        sourcePath,
        targetPath,
        branch,
        baseCommit,
        sourceBranch,
        resolvedTimeoutMs,
      )
      return ok(undefined)
    } catch (error) {
      return err(errorFrom(error, 'WORKSPACE_ERROR', fallbackDetail))
    }
  }
  if (sourceBranch === undefined) return runClone()
  return new GitWorkspace({ repoGitRemoteTimeoutMs: repoTimeoutMs }).withManagedMirrorLock(
    workflow.repo_id,
    'managed-mirror-clone',
    runClone,
  )
}

interface IntegrationConflictHandoff {
  readonly failure_code: 'INTEGRATION_MERGE_CONFLICT'
  readonly base_commit: string
  readonly workflow_baseline_commit: string
  readonly conflict_files: readonly string[]
  readonly conflict_fingerprint: string
  readonly inputs: readonly {
    readonly node_key: string
    readonly commit_sha: string
    readonly ref: string
    readonly changed_files: readonly string[]
    readonly diff_stat: string
  }[]
}

async function buildIntegrationConflictHandoff(
  worktreePath: string,
  workflowBaselineCommit: string,
  baseCommit: string,
  conflictFiles: readonly string[],
  fanInDependencies: readonly {
    readonly key: string
    readonly commit: string
    readonly sourcePath: string
  }[],
): Promise<Result<IntegrationConflictHandoff>> {
  const inputsRes = await populateConflictInputRefsAndSummary(
    worktreePath,
    workflowBaselineCommit,
    fanInDependencies,
  )
  if (!inputsRes.ok) return inputsRes
  const sortedConflicts = [...new Set(conflictFiles)].sort()
  const conflictFingerprint = sha256CanonicalJson({
    inputs: fanInDependencies.map((dep) => [dep.key, dep.commit]),
    conflict_files: sortedConflicts,
  })
  return ok({
    failure_code: 'INTEGRATION_MERGE_CONFLICT',
    base_commit: baseCommit,
    workflow_baseline_commit: workflowBaselineCommit,
    conflict_files: sortedConflicts,
    conflict_fingerprint: conflictFingerprint,
    inputs: inputsRes.value,
  })
}

export function validateConflictRepairScope(
  conflictFiles: readonly string[],
  nodeScopePaths: readonly string[],
  workflowScopePaths: readonly string[],
  protectedPaths?: readonly string[] | null,
): Result<void> {
  if (conflictFiles.length === 0) {
    return err(
      makeError('CONFLICT', 'DEPENDENCY_HANDOFF_CONFLICT: 冲突修复无法识别具体冲突文件路径'),
    )
  }
  const outsideFiles = conflictFiles.filter(
    (file) =>
      !nodeScopePaths.some((scope) => scopeAllows(scope, file)) ||
      !workflowScopePaths.some((scope) => scopeAllows(scope, file)),
  )
  if (outsideFiles.length > 0) {
    return err(
      makeError(
        'PERMISSION_DENIED',
        `SCOPE_VIOLATION: DEPENDENCY_CONFLICT_OUT_OF_SCOPE: 合流冲突文件超出工作流授权范围（${outsideFiles.join(', ')}）`,
      ),
    )
  }
  const effectiveProtected = effectiveProtectedPaths(protectedPaths)
  const hitProtected = conflictFiles.filter((file) =>
    effectiveProtected.some((pattern) => matchesProtectedPath(file, pattern)),
  )
  if (hitProtected.length > 0) {
    return err(
      makeError(
        'PERMISSION_DENIED',
        `SCOPE_VIOLATION: DEPENDENCY_CONFLICT_OUT_OF_SCOPE: 合流冲突文件命中受保护路径（${hitProtected.join(', ')}）`,
      ),
    )
  }
  return ok(undefined)
}

async function ensureWorktree(
  repoPath: string,
  workflow: ManagedWorkflow,
  node: ManagedWorkflowNode,
  baseCommit: string,
  sourceBranch?: string,
  fanInDependencies: readonly {
    readonly key: string
    readonly commit: string
    readonly sourcePath: string
  }[] = [],
  allowConflictRepair?: {
    readonly nodeScopePaths: readonly string[]
    readonly workflowScopePaths: readonly string[]
    readonly workflowBaselineCommit: string
    readonly protectedPaths?: readonly string[] | null
  },
): Promise<
  Result<{
    readonly path: string
    readonly branch: string
    readonly baseCommit: string
    readonly integrationConflict?: IntegrationConflictHandoff
  }>
> {
  const path = join(workflow.worktree_root, `${workflow.id.slice(0, 8)}-${node.node_key}`)
  const branch = nodeBranch(workflow, node)
  const validateConflictFilesScope = (conflictFiles: readonly string[]): Result<void> =>
    allowConflictRepair === undefined
      ? validateConflictRepairScope(conflictFiles, ['*'], ['*'])
      : validateConflictRepairScope(
          conflictFiles,
          allowConflictRepair.nodeScopePaths,
          allowConflictRepair.workflowScopePaths,
          allowConflictRepair.protectedPaths,
        )

  try {
    const existing = await inspectTicketWorktree(path)
    if (existing.ok) {
      if (
        fanInDependencies.length >= 2 &&
        existing.value.clean &&
        existing.value.branch === branch
      ) {
        let allIncluded = true
        for (const dep of fanInDependencies) {
          if (!(await isAncestor(existing.value.path, dep.commit, existing.value.head))) {
            allIncluded = false
            break
          }
        }
        if (allIncluded) {
          return ok({ path: existing.value.path, branch, baseCommit: existing.value.head })
        }
        if (allowConflictRepair !== undefined && existing.value.head === baseCommit) {
          const probed = await probeAndIntegrateDependencyCommits(
            existing.value.path,
            fanInDependencies,
          )
          if (!probed.ok) return probed
          if (probed.value.kind === 'integrated') {
            return ok({
              path: existing.value.path,
              branch,
              baseCommit: probed.value.commit,
            })
          }
          const scopeCheck = validateConflictFilesScope(probed.value.conflictFiles)
          if (!scopeCheck.ok) return scopeCheck
          const conflictHandoff = await buildIntegrationConflictHandoff(
            existing.value.path,
            allowConflictRepair.workflowBaselineCommit,
            probed.value.prefixCommit,
            probed.value.conflictFiles,
            fanInDependencies,
          )
          if (!conflictHandoff.ok) return conflictHandoff
          return ok({
            path: existing.value.path,
            branch,
            baseCommit: probed.value.prefixCommit,
            integrationConflict: conflictHandoff.value,
          })
        }
      }
      if (
        allowConflictRepair !== undefined &&
        node.ticket_task_id === null &&
        existing.value.branch === branch &&
        (!existing.value.clean || existing.value.head !== baseCommit)
      ) {
        await rm(path, { recursive: true, force: true })
      } else {
        if (
          !existing.value.clean ||
          existing.value.head !== baseCommit ||
          existing.value.branch !== branch
        )
          return err(makeError('CONFLICT', '既有 ticket worktree 与图基线不一致'))
        return ok({ path: existing.value.path, branch, baseCommit })
      }
    } else if (node.ticket_task_id === null) {
      // #721-5：尚未绑定在途任务的节点工作树若残留上次 clone 中断的半成品目录，自动清理后重新克隆自愈
      const stat = await lstat(path).catch(() => null)
      if (stat !== null && !stat.isSymbolicLink()) {
        await rm(path, { recursive: true, force: true })
      }
    }
  } catch {
    // 不存在：继续创建。
  }
  await mkdir(dirname(path), { recursive: true })
  const cloned = await cloneFromManagedSource(
    workflow,
    repoPath,
    path,
    branch,
    baseCommit,
    sourceBranch,
    '无法创建 ticket worktree',
  )
  if (!cloned.ok) return cloned
  let resolvedBaseCommit = baseCommit
  let integrationConflict: IntegrationConflictHandoff | undefined
  if (fanInDependencies.length >= 2) {
    if (allowConflictRepair !== undefined) {
      const probed = await probeAndIntegrateDependencyCommits(path, fanInDependencies)
      if (!probed.ok) {
        await rm(path, { recursive: true, force: true }).catch(() => undefined)
        return probed
      }
      if (probed.value.kind === 'integrated') {
        resolvedBaseCommit = probed.value.commit
      } else {
        const scopeCheck = validateConflictFilesScope(probed.value.conflictFiles)
        if (!scopeCheck.ok) {
          await rm(path, { recursive: true, force: true }).catch(() => undefined)
          return scopeCheck
        }
        const conflictHandoff = await buildIntegrationConflictHandoff(
          path,
          allowConflictRepair.workflowBaselineCommit,
          probed.value.prefixCommit,
          probed.value.conflictFiles,
          fanInDependencies,
        )
        if (!conflictHandoff.ok) {
          await rm(path, { recursive: true, force: true }).catch(() => undefined)
          return conflictHandoff
        }
        resolvedBaseCommit = probed.value.prefixCommit
        integrationConflict = conflictHandoff.value
      }
    } else {
      const integrated = await integrateDependencyCommits(path, fanInDependencies)
      if (!integrated.ok) {
        await rm(path, { recursive: true, force: true }).catch(() => undefined)
        return integrated
      }
      resolvedBaseCommit = integrated.value.commit
    }
  }
  const inspect = await inspectTicketWorktree(path)
  if (!inspect.ok) return inspect
  if (inspect.value.head !== resolvedBaseCommit)
    return err(makeError('WORKSPACE_ERROR', '新建 ticket worktree 的 HEAD 与图基线不一致'))
  return ok({
    path: inspect.value.path,
    branch,
    baseCommit: resolvedBaseCommit,
    ...(integrationConflict === undefined ? {} : { integrationConflict }),
  })
}

export async function materializeOneNode(
  claim: ManagedWorkflowClaim,
  routePackage: JstackRoutePackage,
): Promise<Result<{ readonly nodeKey: string } | null>> {
  const source = await workflowSource(claim.workflow)
  if (!source.ok) return source
  try {
    return await withManagedWorkflowClaim(claim, async (c) => {
      const nodes = await listWorkflowNodesInTx(
        c,
        claim.workflow.id,
        claim.workflow.current_graph_version,
      )
      const node = nodes.find(
        (entry) =>
          entry.status === 'PENDING' && entry.ticket_task_id === null && depsDone(nodes, entry),
      )
      if (node === undefined) return null
      const base = await nodeBaseCommit(source.value.path, claim.workflow, nodes, node)
      if (!base.ok) throw base.error
      if (!(await commitExists(base.value.sourcePath, base.value.commit)))
        throw makeError('CONFLICT', '图节点基线 commit 不存在')
      const deltaConflictEvent = await c.query<{ failure_code: string | null }>(
        `SELECT payload->>'failureCode' AS failure_code
         FROM managed_workflow_event
         WHERE workflow_id=$1
           AND type='ManagedWorkflowDeltaRepairSpawned'
           AND (payload->>'toGraphVersion')::int=$2
           AND payload->>'deltaNodeKey'=$3
         ORDER BY seq DESC
         LIMIT 1`,
        [claim.workflow.id, claim.workflow.current_graph_version, node.node_key],
      )
      const isConflictRepairDelta =
        deltaConflictEvent.rows[0]?.failure_code === 'INTEGRATION_MERGE_CONFLICT'
      const repoProtectedPaths = isConflictRepairDelta
        ? ((
            await c.query<{ protected_paths: readonly string[] | null }>(
              'SELECT protected_paths FROM repo WHERE id=$1',
              [claim.workflow.repo_id],
            )
          ).rows[0]?.protected_paths ?? null)
        : null
      const worktree = await ensureWorktree(
        base.value.sourcePath,
        claim.workflow,
        node,
        base.value.commit,
        base.value.sourcePath === source.value.path ? source.value.sourceBranch : undefined,
        base.value.fanInDependencies,
        isConflictRepairDelta
          ? {
              nodeScopePaths: node.scope_paths,
              workflowScopePaths: claim.workflow.scope_paths,
              workflowBaselineCommit: claim.workflow.baseline_commit,
              protectedPaths: repoProtectedPaths,
            }
          : undefined,
      )
      if (!worktree.ok) throw worktree.error
      const resolvedBaselineCommit = worktree.value.baseCommit
      const plan = await c.query<{ plan: JstackRoutePlan }>(
        'SELECT plan FROM managed_workflow_graph WHERE workflow_id=$1 AND version=$2',
        [claim.workflow.id, claim.workflow.current_graph_version],
      )
      const routePlan = plan.rows[0]?.plan
      if (routePlan === undefined) throw makeError('PROTOCOL_ERROR', '找不到当前图计划')
      const ticket = routePlan.tickets.find((entry) => entry.key === node.node_key)
      if (ticket === undefined) throw makeError('PROTOCOL_ERROR', '图节点不在当前计划中')
      const ticketPackage = buildTicketPackageForNode(routePackage, ticket)
      if (!ticketPackage.ok) throw ticketPackage.error
      const rawVerification = claim.workflow.verification_contract
      const verification =
        rawVerification == null ? ok(null) : parseRepoVerification(rawVerification)
      if (!verification.ok) throw verification.error
      const boundRow = (
        await c.query<{
          snapshot: RepoElevatedReviewPolicy | null
          inheritance: Record<string, unknown> | null
        }>(
          `SELECT payload->'elevatedReviewSnapshot' AS snapshot,
                  payload->'replanBudgetInheritance' AS inheritance
           FROM managed_workflow_event
           WHERE workflow_id=$1 AND type='ManagedWorkflowBound'
           ORDER BY seq ASC LIMIT 1`,
          [claim.workflow.id],
        )
      ).rows[0]
      const elevatedReviewSnapshot =
        boundRow?.snapshot !== null && boundRow?.snapshot !== undefined
          ? boundRow.snapshot
          : undefined
      const created = await createManagedTicketTaskFromPackage(
        claim.workflow.repo_id,
        ticketPackage.value,
        worktree.value.path,
        {
          baselineCommit: resolvedBaselineCommit,
          taskId: node.id,
          verificationBaselineCommit: claim.workflow.baseline_commit,
          verificationContract: verification.value,
          ...(elevatedReviewSnapshot === undefined ? {} : { elevatedReviewSnapshot }),
        },
      )
      if (!created.ok) throw created.error
      if (boundRow?.inheritance !== null && boundRow?.inheritance !== undefined) {
        await c.query(
          `UPDATE managed_ticket_task
           SET handoff = COALESCE(handoff, '{}'::jsonb) || jsonb_build_object('replan_budget_inheritance', $2::jsonb)
           WHERE id=$1`,
          [created.value, JSON.stringify(boundRow.inheritance)],
        )
      }
      const initialLedger = await readLatestObligationLedgerInTx(c, claim.workflow.id)
      if (initialLedger !== null) {
        await c.query(
          `UPDATE managed_ticket_task
           SET handoff = COALESCE(handoff, '{}'::jsonb) || jsonb_build_object('requirement_ledger_revision', $2::int)
           WHERE id=$1`,
          [created.value, initialLedger.ledger_revision],
        )
      }
      if (worktree.value.integrationConflict !== undefined) {
        await c.query(
          `UPDATE managed_ticket_task
           SET handoff = COALESCE(handoff, '{}'::jsonb) || jsonb_build_object('integration_conflict', $2::jsonb)
           WHERE id=$1`,
          [created.value, JSON.stringify(worktree.value.integrationConflict)],
        )
      }
      await attachNodeTicket(c, node.id, {
        task_id: created.value,
        base_commit: resolvedBaselineCommit,
        worktree_path: worktree.value.path,
      })
      await workflowEvent(c, claim.workflow.id, 'ManagedWorkflowNodeMaterialized', {
        nodeId: node.id,
        nodeKey: node.node_key,
        ticketTaskId: created.value,
        baseCommit: resolvedBaselineCommit,
        worktreePath: worktree.value.path,
        branch: worktree.value.branch,
        ...(base.value.fanInDependencies.length >= 2
          ? {
              dependencyBaselines: base.value.fanInDependencies.map((dep) => ({
                nodeKey: dep.key,
                commit: dep.commit,
              })),
            }
          : {}),
        ...(worktree.value.integrationConflict === undefined
          ? {}
          : {
              integrationConflict: {
                conflictFiles: worktree.value.integrationConflict.conflict_files,
                conflictFingerprint: worktree.value.integrationConflict.conflict_fingerprint,
                inputs: worktree.value.integrationConflict.inputs.map((entry) => ({
                  nodeKey: entry.node_key,
                  commitSha: entry.commit_sha,
                  ref: entry.ref,
                })),
              },
            }),
      })
      return { nodeKey: node.node_key }
    })
  } catch (error) {
    return err(errorFrom(error, 'WORKSPACE_ERROR', '节点物化失败'))
  }
}

export async function syncNodeFromTicket(
  claim: ManagedWorkflowClaim,
  nodeId: string,
): Promise<Result<ManagedWorkflowNode | null>> {
  const node = await asRole('keel_control', (c) =>
    c.query<ManagedWorkflowNode>('SELECT * FROM managed_workflow_node WHERE id=$1', [nodeId]),
  )
  const current = node.rows[0]
  if (current === undefined || current.ticket_task_id === null) return ok(null)
  if (current.status === 'ARCHIVED' || current.status === 'CANCELLED') return ok(current)
  return asRole('keel_control', async (c) => {
    const ticket = (
      await c.query<ManagedTicketTask>('SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE', [
        current.ticket_task_id,
      ])
    ).rows[0]
    if (ticket === undefined) return err(makeError('NOT_FOUND', '节点绑定的 ticket 不存在'))
    const locked = (
      await c.query<ManagedWorkflowNode>(
        'SELECT * FROM managed_workflow_node WHERE id=$1 FOR UPDATE',
        [nodeId],
      )
    ).rows[0]
    if (locked === undefined) return err(makeError('NOT_FOUND', 'workflow 节点不存在'))
    if (['ARCHIVED', 'CANCELLED'].includes(locked.status)) return ok(locked)
    const lease = await c.query(
      `SELECT id FROM managed_workflow
       WHERE id=$1 AND status='RUNNING' AND lease_token=$2 AND lease_until>clock_timestamp()
       FOR UPDATE SKIP LOCKED`,
      [claim.workflow.id, claim.token],
    )
    if (lease.rowCount !== 1) return err(makeError('CONFLICT', '无法确认节点同步的 workflow lease'))
    const mapped = nodeStatusForTicket(ticket)
    if (locked.status === 'FAILED' && mapped.status !== 'READY') {
      const errText = locked.last_error ?? ''
      const isActionGatewayRecoverable =
        (errText.startsWith('ACTION_UNCERTAIN:') ||
          errText.startsWith('ORPHANED_GATEWAY_WAIT:') ||
          errText.startsWith('ACTION_FAILED:')) &&
        [
          'WAITING_GATEWAY',
          'MERGING',
          'PR_OPENED',
          'CHECKING',
          'PR_READY',
          'MERGED',
          'DONE',
        ].includes(ticket.status)
      if (mapped.status === 'PR_READY' && !errText.startsWith('archive ')) {
        // 子票已达到可归档终局态（DONE / MERGED / 非 merged 目标 PR_READY）：满足 node_guard 后步进到 PR_READY
        await setNodeStatus(c, nodeId, 'READY', { lastError: null })
      } else if (errText.startsWith('CHECK_FAILED:')) {
        const hasCiReworkRecovery =
          ['WAITING_HUMAN', 'WAITING_GATEWAY', 'PR_OPENED', 'CHECKING', 'PR_READY'].includes(
            ticket.status,
          ) &&
          (
            await c.query(
              `SELECT seq FROM managed_ticket_event WHERE task_id=$1
                 AND type IN (
                   'ManagedCiReworkRequested',
                   'ManagedCiReworkEscalated',
                   'ManagedHeadDriftAdopted',
                   'ManagedPrHeadAdopted',
                   'ManagedHeadDriftRejected',
                   'ManagedBranchSyncReverifyRequested'
                 )
               LIMIT 1`,
              [ticket.id],
            )
          ).rowCount === 1
        const hasPendingReobserve =
          (ticket.status === 'CHECKING' || ticket.status === 'PR_READY') &&
          (
            await c.query(
              `SELECT id FROM managed_check_target WHERE task_id=$1
                 AND reobserve_deadline_at IS NOT NULL AND status IN ('CHECKING','READY')`,
              [ticket.id],
            )
          ).rowCount === 1
        if (!hasCiReworkRecovery && !hasPendingReobserve) return ok(locked)
        await setNodeStatus(c, nodeId, 'READY', { lastError: null })
      } else if (isActionGatewayRecoverable) {
        await setNodeStatus(c, nodeId, 'READY', { lastError: null })
      } else {
        return ok(locked)
      }
    }
    const nextStatus = mapped.status
    if (nextStatus === locked.status) return ok(locked)
    await setNodeStatus(c, nodeId, nextStatus, {
      outputCommit: mapped.outputCommit,
      lastError: mapped.lastError,
    })
    await workflowEvent(c, claim.workflow.id, 'ManagedWorkflowNodeUpdated', {
      nodeId,
      from: locked.status,
      to: nextStatus,
      ticketStatus: ticket.status,
    })
    return ok({
      ...locked,
      status: nextStatus,
      output_commit: mapped.outputCommit ?? locked.output_commit,
    })
  })
}

async function archiveNode(
  claim: ManagedWorkflowClaim,
  routePackage: JstackRoutePackage,
  node: ManagedWorkflowNode,
  pullRequests: PullRequestStateGateway | undefined,
): Promise<Result<boolean>> {
  const workflow = claim.workflow
  if (node.ticket_task_id === null) return ok(false)
  let remote: BoundPullRequest | null = null
  let remoteTargetId: string | null = null
  try {
    if (workflow.completion_target === 'pr_ready' || workflow.completion_target === 'merged') {
      // PR 返工后同一 ticket 会保留多条 READY check target，必须优先选择与当前 handoff
      // 交付证据（check_gate.target_id 或 head_sha）匹配的最新一条，否则归档会绑定到返工前的旧提交。
      // 找不到匹配项时回退到排序后的首个 READY target（listCheckEvidence 按 created_at DESC, id DESC 返回）。
      const ticket = await getManagedTicketTask(node.ticket_task_id)
      const handoff =
        ticket !== null &&
        typeof ticket.handoff === 'object' &&
        ticket.handoff !== null &&
        !Array.isArray(ticket.handoff)
          ? (ticket.handoff as Record<string, unknown>)
          : null
      const checkGate =
        handoff !== null &&
        typeof handoff.check_gate === 'object' &&
        handoff.check_gate !== null &&
        !Array.isArray(handoff.check_gate)
          ? (handoff.check_gate as Record<string, unknown>)
          : null
      const deliveryTargetId = typeof checkGate?.target_id === 'string' ? checkGate.target_id : null
      const deliveryHead = typeof handoff?.head_sha === 'string' ? handoff.head_sha : null
      const targets = await listCheckEvidence({ taskId: node.ticket_task_id })
      const readyTargets = targets.filter((entry) => entry.target.status === 'READY')
      const bound =
        (deliveryTargetId === null
          ? undefined
          : readyTargets.find((entry) => entry.target.id === deliveryTargetId)) ??
        (deliveryHead === null
          ? undefined
          : readyTargets.find((entry) => entry.target.head_sha === deliveryHead)) ??
        readyTargets[0] ??
        (targets.length === 1 ? targets[0] : undefined)
      if (bound === undefined) return err(makeError('STALE_EVIDENCE', 'archive 缺少可用的绑定 PR'))
      if (pullRequests === undefined)
        return err(makeError('STAGE_GATE_FAILED', 'archive 缺少可用的 PR 只读对账网关'))
      const observed = await observeBoundPullRequest(bound.target, pullRequests, {
        allowMergedHeadMismatch: workflow.completion_target === 'pr_ready',
        allowClosedUnmergedHeadMismatch: true,
      })
      if (!observed.ok) {
        const isCurrentTarget =
          bound.target.status === 'READY' &&
          bound.target.repo_id === workflow.repo_id &&
          deliveryTargetId === bound.target.id &&
          deliveryHead === bound.target.head_sha
        if (
          workflow.completion_target === 'pr_ready' &&
          isCurrentTarget &&
          'changedOpenHeadSha' in observed
        ) {
          const reconciled = await reconcileTicketHeadDrift({
            taskId: bound.target.task_id,
            remoteUrl: bound.target.remote_url,
            baseBranch: bound.target.base_branch,
            headBranch: bound.target.head_branch,
            prNumber: bound.target.pr_number,
            targetId: bound.target.id,
            archiveObservation: { claim, nodeId: node.id, headSha: observed.changedOpenHeadSha },
            trigger: 'archive_pr_ready',
            pullRequestStates: pullRequests,
            skipWorkflowLock: true,
          })
          if (!reconciled.ok) return reconciled
          if (reconciled.value.outcome !== 'unchanged') {
            await syncNodeFromTicket(claim, node.id)
            return ok(false)
          }
        }
        return observed
      }
      if (observed.value.disposition === 'CLOSED_UNMERGED') {
        const detail = `PR_CLOSED_UNMERGED: PR #${bound.target.pr_number} 已关闭且未合并`
        const converged = await convergeClosedUnmergedPrTask({
          taskId: bound.target.task_id,
          prNumber: bound.target.pr_number,
          prUrl: bound.target.pr_url,
          detail,
          source: 'workflow_archive',
          now: new Date().toISOString(),
          workflowClaim: claim,
        })
        if (!converged.ok) return converged
        if (converged.value.converged || converged.value.taskStatus === 'CANCELLED') {
          return ok(false)
        }
        return err(makeError('STALE_EVIDENCE', detail))
      }
      if (
        workflow.completion_target === 'merged' &&
        (observed.value.disposition !== 'MERGED' ||
          observed.value.mergeSha === null ||
          !/^[a-f0-9]{40}$/.test(observed.value.mergeSha))
      ) {
        return err(
          makeError(
            'STALE_EVIDENCE',
            `PR_NOT_MERGED: PR #${bound.target.pr_number} 远端尚未确认合并`,
          ),
        )
      }
      remote = observed.value
      remoteTargetId = bound.target.id
    }
    let resolvedOutputMergeCommit: string | null = null
    if (
      workflow.completion_target === 'merged' &&
      remote?.mergeSha !== undefined &&
      remote.mergeSha !== null &&
      /^[a-f0-9]{40}$/.test(remote.mergeSha)
    ) {
      const ticketPreview = await getManagedTicketTask(node.ticket_task_id)
      const repoPreview = await repoLocation(workflow.repo_id)
      if (ticketPreview !== null) {
        let reachable = await commitExists(ticketPreview.worktree_path, remote.mergeSha)
        if (!reachable && repoPreview.ok) {
          if (await commitExists(repoPreview.value.local_path, remote.mergeSha)) {
            await fetchMergedBaseIntoWorktree({
              worktreePath: ticketPreview.worktree_path,
              remoteUrl: repoPreview.value.local_path,
              baseBranch: repoPreview.value.default_branch,
              expectedSha: remote.mergeSha,
              token: null,
            })
            reachable = await commitExists(ticketPreview.worktree_path, remote.mergeSha)
          }
          const mirrorPath = new GitWorkspace().managedMirrorPath(workflow.repo_id)
          if (!reachable && (await commitExists(mirrorPath, remote.mergeSha))) {
            await fetchMergedBaseIntoWorktree({
              worktreePath: ticketPreview.worktree_path,
              remoteUrl: mirrorPath,
              baseBranch: repoPreview.value.default_branch,
              expectedSha: remote.mergeSha,
              token: null,
            })
            reachable = await commitExists(ticketPreview.worktree_path, remote.mergeSha)
          }
          const remoteUrl = repoPreview.value.remote_url
          const canFetchRemote =
            remoteUrl.startsWith('file://') ||
            remoteUrl.startsWith('/') ||
            /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//.test(remoteUrl) ||
            (workflow.baseline_source ?? 'local') === 'remote_mirror' ||
            process.env.GITHUB_TOKEN !== undefined ||
            process.env.GH_TOKEN !== undefined
          if (!reachable && canFetchRemote) {
            await fetchMergedBaseIntoWorktree({
              worktreePath: ticketPreview.worktree_path,
              remoteUrl,
              baseBranch: repoPreview.value.default_branch,
              expectedSha: remote.mergeSha,
              timeoutMs: resolveGitRemoteTimeoutMs(repoPreview.value.git_remote_timeout_ms),
            })
            reachable = await commitExists(ticketPreview.worktree_path, remote.mergeSha)
          }
        }
        if (reachable) {
          resolvedOutputMergeCommit = remote.mergeSha
        }
      }
    }
    const archived = await asRole('keel_control', async (c): Promise<Result<boolean>> => {
      const lease = await c.query(
        `SELECT id FROM managed_workflow WHERE id=$1 AND status='RUNNING'
           AND lease_token=$2 AND lease_until>clock_timestamp() FOR UPDATE`,
        [workflow.id, claim.token],
      )
      if (lease.rowCount !== 1) return err(makeError('CONFLICT', 'archive workflow lease 已失效'))
      const ticket = (
        await c.query<ManagedTicketTask>(
          'SELECT * FROM managed_ticket_task WHERE id=$1 FOR UPDATE',
          [node.ticket_task_id],
        )
      ).rows[0]
      if (ticket === undefined) return err(makeError('NOT_FOUND', '找不到 ticket task'))
      const currentNode = (
        await c.query<ManagedWorkflowNode>(
          'SELECT * FROM managed_workflow_node WHERE id=$1 FOR UPDATE',
          [node.id],
        )
      ).rows[0]
      if (currentNode?.status !== 'PR_READY') return ok(false)
      const canArchive =
        workflow.completion_target === 'pr_ready'
          ? ticket.status === 'PR_READY'
          : workflow.completion_target === 'merged'
            ? ticket.status === 'MERGED'
            : ticket.status === 'DONE'
      if (!canArchive) return ok(false)
      const stages = (
        await c.query<ManagedTicketStageRecord>(
          'SELECT * FROM managed_ticket_stage WHERE task_id=$1 ORDER BY attempt',
          [ticket.id],
        )
      ).rows
      const handoff =
        ticket.handoff !== null && typeof ticket.handoff === 'object'
          ? (ticket.handoff as Record<string, unknown>)
          : {}
      const head = typeof handoff.head_sha === 'string' ? handoff.head_sha : null
      if (head === null || !/^[a-f0-9]{40}$/.test(head))
        return err(makeError('STALE_EVIDENCE', 'archive 缺少准确 head SHA'))
      let inspected = await inspectTicketWorktree(ticket.worktree_path)
      if (!inspected.ok) return inspected
      if (!inspected.value.clean || inspected.value.head !== head)
        return err(makeError('STALE_EVIDENCE', 'archive 工作树不再匹配 handoff head'))
      if (inspected.value.branch === 'HEAD' || !inspected.value.branch.startsWith('ai/')) {
        const expectedBranch = await resolveExpectedTicketBranchInTx(c, ticket, {
          workflowNode: { workflow_id: workflow.id, node_key: currentNode.node_key },
          stages,
        })
        const reattached = await reattachWorktreeToBoundBranch({
          worktreePath: ticket.worktree_path,
          expectedBranch,
          targetHeadSha: head,
          baselineCommit: ticket.baseline_commit,
          expectedInputCommit: head,
        })
        if (reattached.ok && reattached.value.reattached) {
          inspected = {
            ...inspected,
            value: {
              path: reattached.value.path,
              head: reattached.value.head,
              branch: reattached.value.branch,
              clean: reattached.value.clean,
            },
          }
        }
      }
      const diff = await diffDigest(ticket.worktree_path, ticket.baseline_commit, head)
      if (!diff.ok) return diff
      if (handoff.diff_digest !== diff.value)
        return err(makeError('STALE_EVIDENCE', 'archive diff 与 handoff 不一致'))
      const mergeSync =
        handoff.merge_sync !== null &&
        typeof handoff.merge_sync === 'object' &&
        !Array.isArray(handoff.merge_sync)
          ? (handoff.merge_sync as Record<string, unknown>)
          : null
      let syncedExecuteCommit: string | null = null
      let syncedExecuteDiff: string | null = null
      const executeCommitRef =
        typeof mergeSync?.execute_commit_sha === 'string' &&
        /^[a-f0-9]{40}$/.test(mergeSync.execute_commit_sha)
          ? mergeSync.execute_commit_sha
          : typeof mergeSync?.previous_head_sha === 'string' &&
              /^[a-f0-9]{40}$/.test(mergeSync.previous_head_sha)
            ? mergeSync.previous_head_sha
            : null
      if (
        mergeSync?.conflict !== true &&
        mergeSync?.synced_head_sha === head &&
        executeCommitRef !== null &&
        (await isAncestor(ticket.worktree_path, executeCommitRef, head))
      ) {
        const prevDiff = await diffDigest(
          ticket.worktree_path,
          ticket.baseline_commit,
          executeCommitRef,
        )
        if (prevDiff.ok) {
          syncedExecuteCommit = executeCommitRef
          syncedExecuteDiff = prevDiff.value
        }
      }
      for (const definition of routePackage.stage_templates) {
        const passed = stages.filter((record) => record.stage === definition.stage).at(-1)
        const gateDigest = stageGateDigest(definition)
        const acceptSyncedExecute =
          definition.stage === 'execute' &&
          syncedExecuteCommit !== null &&
          syncedExecuteDiff !== null &&
          passed?.output_commit === syncedExecuteCommit
        const expectedCommit = acceptSyncedExecute ? syncedExecuteCommit : head
        const expectedDiff = acceptSyncedExecute ? syncedExecuteDiff : diff.value
        if (
          passed === undefined ||
          !['SUCCEEDED', 'REUSED'].includes(passed.status) ||
          passed.evidence_digest === null ||
          passed.baseline_commit !== ticket.baseline_commit ||
          passed.output_commit !== expectedCommit ||
          passed.package_digest !== ticket.package_digest ||
          passed.gate_digest !== gateDigest
        )
          return err(
            makeError('STAGE_GATE_FAILED', `archive 缺 ${definition.stage} 的当前完成证据`),
          )
        const valid = await c.query(
          `SELECT id FROM managed_workflow_evidence
           WHERE workflow_id=$1 AND graph_version=$2 AND stage=$3 AND status='VALID'
             AND input_commit=$4 AND diff_digest=$5 AND stage_digest=$6 AND evidence_digest=$7
             AND (node_id=$8 OR id=$9)`,
          [
            workflow.id,
            node.graph_version,
            definition.stage,
            expectedCommit,
            expectedDiff,
            gateDigest,
            passed.evidence_digest,
            node.id,
            passed.reused_from_evidence_id,
          ],
        )
        if (valid.rowCount === 0)
          return err(
            makeError('STALE_EVIDENCE', `archive ${definition.stage} 的 workflow 证据已失效`),
          )
      }
      const checkGate =
        handoff.check_gate !== null && typeof handoff.check_gate === 'object'
          ? (handoff.check_gate as Record<string, unknown>)
          : null
      let boundPrNumber = remote?.number ?? null
      if (remoteTargetId !== null) {
        const [bound] = await listCheckEvidenceInTx(c, {
          taskId: ticket.id,
          targetId: remoteTargetId,
        })
        if (
          bound === undefined ||
          bound.target.repo_id !== ticket.repo_id ||
          inspected.value.branch !== bound.target.head_branch ||
          !checkGateMatchesEvidence(bound, checkGate, head, diff.value)
        )
          return err(
            makeError('STALE_EVIDENCE', 'archive 缺少与当前 PR、分支及提交匹配的持久 check 证据'),
          )
        boundPrNumber = bound.target.pr_number
        const repo = await c.query(
          `SELECT id FROM repo WHERE id=$1 AND remote_url=$2 AND default_branch=$3`,
          [bound.target.repo_id, bound.target.remote_url, bound.target.base_branch],
        )
        if (repo.rowCount !== 1)
          return err(makeError('STALE_EVIDENCE', 'archive 的 repo remote 或默认分支已变化'))
      }
      const mergeGate =
        handoff.merge_gate !== null && typeof handoff.merge_gate === 'object'
          ? (handoff.merge_gate as Record<string, unknown>)
          : null
      if (workflow.completion_target === 'merged') {
        const expectedMergeSha = remote?.mergeSha ?? null
        if (
          mergeGate === null ||
          expectedMergeSha === null ||
          mergeGate.merge_sha !== expectedMergeSha ||
          mergeGate.head_sha !== head ||
          (boundPrNumber !== null && mergeGate.pr_number !== boundPrNumber)
        ) {
          return err(
            makeError('STALE_EVIDENCE', 'archive 缺少与当前合并提交和 PR 匹配的 merge_gate 证据'),
          )
        }
        const mergeOutbox = await c.query(
          `SELECT o.id FROM managed_action_outbox o
           JOIN managed_action_intent i ON i.id=o.action_intent_id
           WHERE i.task_id=$1
             AND i.action='merge_pr'
             AND i.head_sha=$2
             AND o.status='SUCCEEDED'
             AND o.result->'merge'->>'merge_sha'=$3
           LIMIT 1`,
          [ticket.id, head, expectedMergeSha],
        )
        if (mergeOutbox.rowCount !== 1) {
          return err(
            makeError('STALE_EVIDENCE', 'archive 缺少已成功结算的受控 merge_pr outbox 证据'),
          )
        }
      }
      const gateDigest = sha256Text(routePackage.archive_gate)
      const target = sha256CanonicalJson({
        node_id: node.id,
        ticket_task_id: ticket.id,
        head_sha: head,
        check_evidence: checkGate?.evidence_digest ?? null,
        ...(workflow.completion_target === 'merged' ? { merge_sha: remote?.mergeSha ?? null } : {}),
        archive_gate: gateDigest,
      })
      const ticketHandoffObj =
        typeof ticket.handoff === 'object' &&
        ticket.handoff !== null &&
        !Array.isArray(ticket.handoff)
          ? (ticket.handoff as Record<string, unknown>)
          : null
      const integrationConflictObj =
        typeof ticketHandoffObj?.integration_conflict === 'object' &&
        ticketHandoffObj.integration_conflict !== null &&
        !Array.isArray(ticketHandoffObj.integration_conflict)
          ? (ticketHandoffObj.integration_conflict as {
              readonly inputs?: readonly {
                readonly node_key?: string
                readonly commit_sha?: string
              }[]
            })
          : null
      const archivedConflictInputs = Array.isArray(integrationConflictObj?.inputs)
        ? integrationConflictObj.inputs
            .filter(
              (entry) =>
                typeof entry?.node_key === 'string' && typeof entry?.commit_sha === 'string',
            )
            .map((entry) => ({ node_key: entry.node_key!, commit_sha: entry.commit_sha! }))
        : []
      const evidence = {
        projection: 'jstack-managed-v1',
        node_key: node.node_key,
        ticket_id: node.ticket_id,
        ticket_task_id: ticket.id,
        head_sha: head,
        workflow_baseline_commit: workflow.baseline_commit,
        ...(archivedConflictInputs.length === 0 ? {} : { conflict_inputs: archivedConflictInputs }),
        pr: checkGate ?? null,
        ...(mergeGate === null ? {} : { merge_gate: mergeGate }),
        ...(remote === null ? {} : { remote_pr: remote }),
        archive_gate: gateDigest,
        stages: stages.map((record) => ({
          stage: record.stage,
          status: record.status,
          input_commit: record.input_commit,
          output_commit: record.output_commit,
          evidence_digest: record.evidence_digest,
          reused_from_evidence_id: record.reused_from_evidence_id,
        })),
        note: 'archive 记录关闭门证据；远端 issue 的关闭仍需受控写入口。',
      }
      const stillLeased = await c.query(
        `SELECT id FROM managed_workflow WHERE id=$1 AND lease_token=$2 AND lease_until>clock_timestamp()`,
        [workflow.id, claim.token],
      )
      if (stillLeased.rowCount !== 1)
        return err(makeError('CONFLICT', 'archive workflow lease 已失效'))
      await insertWorkflowEvidence(c, {
        workflow_id: workflow.id,
        graph_version: node.graph_version,
        node_id: node.id,
        stage: 'archive',
        input_commit: head,
        diff_digest: diff.value,
        stage_digest: gateDigest,
        branch: '',
        target_digest: target,
        result_digest: sha256CanonicalJson({
          head_sha: head,
          ticket_status: ticket.status,
          ...(workflow.completion_target === 'merged'
            ? { merge_sha: remote?.mergeSha ?? null }
            : {}),
        }),
        evidence_digest: sha256CanonicalJson(evidence),
        result: {
          head_sha: head,
          ticket_status: ticket.status,
          ...(workflow.completion_target === 'merged'
            ? { merge_sha: remote?.mergeSha ?? null }
            : {}),
        },
        evidence,
      })
      if (workflow.completion_target === 'merged') {
        assertManagedTicketStatusTransition(ticket.status, 'DONE', 'ArchiveMerged')
        const supObj =
          typeof ticket.handoff === 'object' && ticket.handoff !== null
            ? (ticket.handoff as { supervision?: { active_rescue?: Record<string, unknown> } })
                .supervision
            : undefined
        const activeRescue = supObj?.active_rescue
        const doneTicket = await c.query(
          `UPDATE managed_ticket_task
           SET status='DONE',
               handoff=COALESCE(handoff,'{}'::jsonb) #- '{supervision,active_rescue}',
               updated_at=now()
           WHERE id=$1 AND status='MERGED'`,
          [ticket.id],
        )
        if (doneTicket.rowCount !== 1) {
          return err(makeError('CONFLICT', 'ticket task 已不在 MERGED 状态，拒绝归档'))
        }
        await ticketEvent(c, ticket.id, 'ManagedTicketCompleted', {
          stage: 'archive',
          headSha: head,
          ...(remote?.mergeSha ? { mergeSha: remote.mergeSha } : {}),
          completionTarget: workflow.completion_target,
        })
        if (activeRescue !== undefined) {
          await ticketEvent(c, ticket.id, 'ManagedSupervisorOutcomeTracked', {
            ...(typeof activeRescue.request_id === 'string'
              ? { requestId: activeRescue.request_id }
              : {}),
            ...(typeof activeRescue.fault_fingerprint === 'string'
              ? { faultFingerprint: activeRescue.fault_fingerprint }
              : {}),
            ...(typeof activeRescue.fault_class === 'string'
              ? { faultClass: activeRescue.fault_class }
              : {}),
            ...(typeof activeRescue.action === 'string' ? { action: activeRescue.action } : {}),
            effective: true,
            progressReason: 'task_delivered',
          })
        }
      }
      const finalOutputCommit =
        workflow.completion_target === 'merged' && resolvedOutputMergeCommit !== null
          ? resolvedOutputMergeCommit
          : head
      await setNodeStatus(c, node.id, 'ARCHIVED', {
        outputCommit: finalOutputCommit,
        lastError: null,
      })
      await workflowEvent(c, workflow.id, 'ManagedWorkflowNodeArchived', {
        nodeId: node.id,
        nodeKey: node.node_key,
        headSha: head,
        ...(remote?.mergeSha ? { mergeSha: remote.mergeSha } : {}),
        targetDigest: target,
      })
      return ok(true)
    })
    if (!archived.ok && archived.error.kind !== 'CONFLICT' && remote?.disposition === 'MERGED')
      return err(
        makeError(
          'STALE_EVIDENCE',
          `PR_MERGED_EVIDENCE_MISSING: PR #${remote.number} 已合并，${archived.error.detail}`,
        ),
      )
    return archived
  } catch (error) {
    return err(errorFrom(error, 'CONFLICT', 'archive 失败'))
  }
}

export async function reconcileWorkflowNodes(
  claim: ManagedWorkflowClaim,
  routePackage: JstackRoutePackage,
  pullRequests: PullRequestStateGateway | undefined,
): Promise<Result<void>> {
  const workflow = claim.workflow
  const nodes = await listWorkflowNodes(workflow.id, workflow.current_graph_version)
  for (const node of nodes) {
    const synced = await syncNodeFromTicket(claim, node.id)
    if (!synced.ok) return synced
    if (synced.value?.status === 'PR_READY') {
      const archived = await archiveNode(claim, routePackage, synced.value, pullRequests)
      if (!archived.ok && archived.error.kind === 'CONFLICT') return archived
      if (archived.ok && !archived.value) {
        const latest = await syncNodeFromTicket(claim, node.id)
        if (!latest.ok) return latest
        if (latest.value?.status !== 'PR_READY') continue
      }
      if (!archived.ok || !archived.value) {
        const detail = archived.ok
          ? 'archive ticket 未达到固定 completion_target'
          : `archive ${archived.error.kind}: ${archived.error.detail}`
        const failed = await withManagedWorkflowClaim(claim, async (c) => {
          await setNodeStatus(c, node.id, 'FAILED', { lastError: detail })
          await workflowEvent(c, workflow.id, 'ManagedWorkflowArchiveFailed', {
            nodeId: node.id,
            reason: detail,
          })
        })
        if (!failed.ok) return failed
      }
    } else if (
      (synced.value?.status === 'CANCELLED' || node.status === 'CANCELLED') &&
      node.ticket_task_id !== null &&
      pullRequests !== undefined
    ) {
      const taskId = node.ticket_task_id
      const pendingReceipt = await asRole('keel_control', async (c) => {
        const taskRes = await c.query<{ handoff: Record<string, unknown> | null }>(
          'SELECT handoff FROM managed_ticket_task WHERE id=$1',
          [taskId],
        )
        const rejection = taskRes.rows[0]?.handoff?.pr_decision_rejection as
          | {
              readonly pr_number?: number
              readonly head_sha?: string
              readonly actor_id?: string
            }
          | undefined
        if (
          rejection === undefined ||
          typeof rejection.pr_number !== 'number' ||
          typeof rejection.head_sha !== 'string'
        ) {
          return null
        }
        const closedEv = await c.query(
          `SELECT 1 FROM managed_ticket_event
           WHERE task_id=$1
             AND type='ManagedPrClosedOnReject'
             AND (payload->>'prNumber')::int=$2
             AND payload->>'headSha'=$3
           LIMIT 1`,
          [taskId, rejection.pr_number, rejection.head_sha],
        )
        if (closedEv.rowCount === 1) return null
        return {
          taskId,
          prNumber: rejection.pr_number,
          headSha: rejection.head_sha,
          actorId: typeof rejection.actor_id === 'string' ? rejection.actor_id : 'local-operator',
        }
      })
      if (pendingReceipt !== null) {
        const evidences = await listCheckEvidence({ taskId: pendingReceipt.taskId })
        const target =
          evidences.find((e) => e.target.pr_number === pendingReceipt.prNumber)?.target ??
          evidences[0]?.target
        if (target !== undefined) {
          const observed = await observeBoundPullRequest(target, pullRequests, {
            allowMergedHeadMismatch: true,
          })
          if (observed.ok && observed.value.disposition === 'CLOSED_UNMERGED') {
            const recorded = await withManagedWorkflowClaim(claim, async (c) => {
              const dup = await c.query(
                `SELECT 1 FROM managed_ticket_event
                 WHERE task_id=$1
                   AND type='ManagedPrClosedOnReject'
                   AND (payload->>'prNumber')::int=$2
                   AND payload->>'headSha'=$3
                 LIMIT 1`,
                [pendingReceipt.taskId, pendingReceipt.prNumber, pendingReceipt.headSha],
              )
              if (dup.rowCount === 0) {
                await ticketEvent(c, pendingReceipt.taskId, 'ManagedPrClosedOnReject', {
                  prNumber: pendingReceipt.prNumber,
                  headSha: pendingReceipt.headSha,
                  actorId: pendingReceipt.actorId,
                  reconciled: true,
                })
              }
            })
            if (!recorded.ok) return recorded
          }
        }
      }
    }
  }
  return ok(undefined)
}

export function summarizeWorkflowNodes(nodes: readonly ManagedWorkflowNode[]): {
  status: ManagedWorkflowStatus
  lastError: string | null
} {
  const result = (status: ManagedWorkflowStatus, lastError: string | null = null) => ({
    status,
    lastError,
  })
  if (nodes.length === 0) return result('PAUSED', 'workflow 当前图没有节点')
  if (nodes.every((node) => node.status === 'ARCHIVED')) return result('DONE')
  const hasReady =
    nodes.some(
      (node) => node.status === 'READY' || node.status === 'RUNNING' || node.status === 'PR_READY',
    ) ||
    nodes.some(
      (node) => node.status === 'PENDING' && node.ticket_task_id === null && depsDone(nodes, node),
    )
  if (hasReady) return result('READY')
  if (nodes.some((node) => node.status === 'WAITING_HUMAN')) return result('WAITING_HUMAN')
  if (nodes.some((node) => node.status === 'WAITING_GATEWAY')) return result('WAITING_GATEWAY')
  const failed = nodes.find((node) => node.status === 'FAILED')
  if (failed !== undefined) return result('PAUSED', failed.last_error)
  const cancelled = nodes.find((node) => node.status === 'CANCELLED')
  if (cancelled !== undefined) return result('CANCELLED', cancelled.last_error)
  return result('PAUSED', 'workflow 有未归档节点但没有可调度节点')
}
