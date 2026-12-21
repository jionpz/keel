/**
 * 终态 managed workflow 工作树与 bare mirror 基线引用的安全垃圾回收。
 *
 * 边界约束：
 *   - 只回收进入终态（DONE / CANCELLED / FAILED）且已满保留期的工作流目录；
 *   - 绝不删除仍关联非终态 ticket、RUNNING stage、活跃/未决 outbox，或仍被非终态父工作流
 *     （如 replan_split 子流程）依赖的工作流；
 *   - 绝不删除 worktree_root 之外、符号链接（含 worktree_root 本身为符号链接）、根目录、
 *     worktree_root 本身或与宿主仓库 local_path 重叠的目录；
 *   - 同步清理 bare mirror 中的 `refs/heads/keel-baseline/<workflowId>`，基线释放失败时不提前
 *     标记已清理，留待下轮重试。
 */

import { lstat, realpath, rm } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { err, errorFrom, makeError, ok, type Result } from '../../contracts/errors.js'
import { asRole } from '../../fact/db.js'
import { GitWorkspace } from '../../fact/git-workspace.js'
import { workflowEvent } from './workflow-store.js'

export const DEFAULT_TERMINAL_WORKTREE_RETENTION_HOURS = 24
export const MAX_TERMINAL_WORKTREE_RETENTION_HOURS = 87_600 // 10 年上界，防止时间计算溢出
export const DEFAULT_TERMINAL_WORKTREE_RETENTION_MS =
  DEFAULT_TERMINAL_WORKTREE_RETENTION_HOURS * 60 * 60 * 1000
export const MAX_TERMINAL_WORKTREE_RETENTION_MS =
  MAX_TERMINAL_WORKTREE_RETENTION_HOURS * 60 * 60 * 1000
export const DEFAULT_WORKTREE_GC_INTERVAL_MS = 10 * 60 * 1000
export const WORKTREE_RETENTION_HOURS_ENV = 'KEEL_WORKTREE_RETENTION_HOURS'
const DEFAULT_WORKTREE_GC_LIMIT = 32
const MAX_WORKTREE_GC_LIMIT = 500

export interface PruneTerminalWorktreesOptions {
  /** 终态工作流保留时长（毫秒）；默认 24 小时。 */
  readonly retentionMs?: number
  /** 仅针对指定 workflow 执行清理（仍校验终态、保留期与路径边界）。 */
  readonly workflowId?: string
  /** 单次扫描最多处理的终态工作流数量，默认 32。 */
  readonly limit?: number
  /** 为 true 时仅预演，不删除磁盘目录、不删基线引用、不写清理事件。 */
  readonly dryRun?: boolean
  /** 注入当前时间 ISO 字符串（便于确定性测试）。 */
  readonly now?: string
  /** 注入 GitWorkspace 实例（便于测试指定 bare mirror 根目录）。 */
  readonly gitWorkspace?: GitWorkspace
}

export interface SkippedWorktreePath {
  readonly path: string
  readonly reason: string
}

export interface PrunedWorkflowWorktreeItem {
  readonly workflowId: string
  readonly repoId: string
  readonly status: 'DONE' | 'CANCELLED' | 'FAILED'
  readonly updatedAt: string
  readonly removedPaths: readonly string[]
  readonly skippedPaths: readonly SkippedWorktreePath[]
  readonly baselineRefReleased: boolean
  readonly dryRun: boolean
}

export interface PruneTerminalWorktreesResult {
  readonly now: string
  readonly retentionMs: number
  readonly dryRun: boolean
  readonly scannedWorkflows: number
  readonly prunedWorkflows: number
  readonly removedPaths: number
  readonly releasedBaselineRefs: number
  readonly items: readonly PrunedWorkflowWorktreeItem[]
}

/**
 * 解析环境变量中的终态 worktree 保留时长（毫秒）。
 * 设为 `off` / `disabled` / `-1` 时返回 `null` 表示禁用后台自动清理。
 */
export function resolveWorktreeRetentionMs(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number | null {
  const raw = env[WORKTREE_RETENTION_HOURS_ENV]?.trim()
  if (raw === undefined || raw === '') return DEFAULT_TERMINAL_WORKTREE_RETENTION_MS
  const lower = raw.toLowerCase()
  if (lower === 'off' || lower === 'disabled' || lower === '-1') return null
  const hours = Number(raw)
  if (!Number.isFinite(hours) || hours < 0 || hours > MAX_TERMINAL_WORKTREE_RETENTION_HOURS) {
    return DEFAULT_TERMINAL_WORKTREE_RETENTION_MS
  }
  return Math.floor(hours * 60 * 60 * 1000)
}

function isStrictChildPath(parentDir: string, candidatePath: string): boolean {
  const rel = relative(parentDir, candidatePath)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function pathsOverlap(a: string, b: string): boolean {
  const resolvedA = resolve(a)
  const resolvedB = resolve(b)
  return (
    resolvedA === resolvedB ||
    isStrictChildPath(resolvedA, resolvedB) ||
    isStrictChildPath(resolvedB, resolvedA)
  )
}

type PathSafetyCheck =
  | { readonly kind: 'removable'; readonly canonicalPath: string }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unsafe'; readonly reason: string }

async function checkRemovableWorktreePath(
  worktreeRoot: string,
  worktreePath: string,
  repoLocalPath: string | null,
): Promise<PathSafetyCheck> {
  if (!isAbsolute(worktreeRoot) || !isAbsolute(worktreePath)) {
    return { kind: 'unsafe', reason: 'non_absolute_path' }
  }
  const resolvedRoot = resolve(worktreeRoot)
  const resolvedPath = resolve(worktreePath)
  if (resolvedRoot === '/' || !isStrictChildPath(resolvedRoot, resolvedPath)) {
    return { kind: 'unsafe', reason: 'outside_worktree_root' }
  }
  if (repoLocalPath !== null && isAbsolute(repoLocalPath)) {
    const resolvedRepo = resolve(repoLocalPath)
    if (pathsOverlap(resolvedRoot, resolvedRepo) || pathsOverlap(resolvedPath, resolvedRepo)) {
      return { kind: 'unsafe', reason: 'overlaps_repo_local_path' }
    }
  }

  let rootStat: Awaited<ReturnType<typeof lstat>>
  try {
    rootStat = await lstat(resolvedRoot)
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return { kind: 'absent' }
    }
    return { kind: 'unsafe', reason: 'worktree_root_stat_failed' }
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { kind: 'unsafe', reason: 'worktree_root_unsafe' }
  }

  let statResult: Awaited<ReturnType<typeof lstat>>
  try {
    statResult = await lstat(resolvedPath)
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return { kind: 'absent' }
    }
    return { kind: 'unsafe', reason: 'stat_failed' }
  }

  if (statResult.isSymbolicLink()) {
    return { kind: 'unsafe', reason: 'symlink_rejected' }
  }
  if (!statResult.isDirectory()) {
    return { kind: 'unsafe', reason: 'not_a_directory' }
  }

  let canonicalRoot: string
  let canonicalPath: string
  try {
    canonicalRoot = await realpath(resolvedRoot)
    canonicalPath = await realpath(resolvedPath)
  } catch {
    return { kind: 'unsafe', reason: 'realpath_failed' }
  }

  if (canonicalRoot === '/' || !isStrictChildPath(canonicalRoot, canonicalPath)) {
    return { kind: 'unsafe', reason: 'realpath_outside_worktree_root' }
  }

  if (repoLocalPath !== null && isAbsolute(repoLocalPath)) {
    try {
      const canonicalRepo = await realpath(repoLocalPath)
      if (
        pathsOverlap(canonicalRoot, canonicalRepo) ||
        pathsOverlap(canonicalPath, canonicalRepo)
      ) {
        return { kind: 'unsafe', reason: 'realpath_overlaps_repo_local_path' }
      }
    } catch {
      // 宿主仓库目录可能已不存在；前述词法检查已覆盖
    }
  }

  return { kind: 'removable', canonicalPath }
}

interface CandidateWorkflowRow {
  readonly id: string
  readonly repo_id: string
  readonly status: 'DONE' | 'CANCELLED' | 'FAILED'
  readonly worktree_root: string
  readonly updated_at: Date | string
  readonly repo_local_path: string | null
}

/**
 * 扫描并清理已进入终态且满保留期的 managed workflow 工作树目录及 bare mirror 基线引用。
 */
export async function pruneTerminalWorkflowWorktrees(
  options: PruneTerminalWorktreesOptions = {},
): Promise<Result<PruneTerminalWorktreesResult>> {
  const now = options.now ?? new Date().toISOString()
  const nowMs = Date.parse(now)
  if (!Number.isFinite(nowMs)) {
    return err(makeError('SCHEMA_VIOLATION', 'worktree-prune 时间参数不是合法 ISO 时间'))
  }
  const retentionMs = options.retentionMs ?? DEFAULT_TERMINAL_WORKTREE_RETENTION_MS
  if (
    !Number.isFinite(retentionMs) ||
    retentionMs < 0 ||
    retentionMs > MAX_TERMINAL_WORKTREE_RETENTION_MS
  ) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `retentionMs 必须是 0-${MAX_TERMINAL_WORKTREE_RETENTION_MS} 之间的有限毫秒数`,
      ),
    )
  }
  const cutoffDate = new Date(nowMs - retentionMs)
  if (!Number.isFinite(cutoffDate.getTime())) {
    return err(makeError('SCHEMA_VIOLATION', 'worktree-prune 保留截止时间计算溢出'))
  }
  const cutoffIso = cutoffDate.toISOString()

  const rawLimit = options.limit ?? DEFAULT_WORKTREE_GC_LIMIT
  if (!Number.isSafeInteger(rawLimit) || rawLimit <= 0 || rawLimit > MAX_WORKTREE_GC_LIMIT) {
    return err(makeError('SCHEMA_VIOLATION', `limit 必须是 1-${MAX_WORKTREE_GC_LIMIT} 的整数`))
  }
  const dryRun = options.dryRun === true
  const gitWorkspace = options.gitWorkspace ?? new GitWorkspace()

  try {
    const candidates = await asRole('keel_control', async (c) => {
      // 批量模式（未指定 workflowId）在 SQL 层直接跳过仍含活跃票/阶段/outbox/活跃父流程依赖的记录，
      // 避免少量长期阻塞的旧终态流程占满 LIMIT 饿死后续可清理工作流。
      const batchSafetyPredicate =
        options.workflowId !== undefined
          ? ''
          : `
           AND NOT EXISTS (
             SELECT 1 FROM managed_workflow_node n
             JOIN managed_ticket_task t ON t.id = n.ticket_task_id
             WHERE n.workflow_id = w.id
               AND t.status NOT IN ('DONE', 'MERGED', 'FAILED', 'CANCELLED')
           )
           AND NOT EXISTS (
             SELECT 1 FROM managed_workflow_node n
             JOIN managed_ticket_stage s ON s.task_id = n.ticket_task_id
             WHERE n.workflow_id = w.id AND s.status = 'RUNNING'
           )
           AND NOT EXISTS (
             SELECT 1 FROM managed_workflow_node n
             JOIN managed_action_intent i ON i.task_id = n.ticket_task_id
             JOIN managed_action_outbox o ON o.action_intent_id = i.id
             WHERE n.workflow_id = w.id
               AND o.status IN ('PENDING', 'LEASED', 'EXECUTING', 'UNCERTAIN')
           )
           AND NOT EXISTS (
             SELECT 1 FROM managed_workflow_event ev
             JOIN managed_workflow pw ON pw.id = (ev.payload->>'parentWorkflowId')::uuid
             WHERE ev.workflow_id = w.id
               AND ev.type = 'ManagedWorkflowBound'
               AND ev.payload ? 'parentWorkflowId'
               AND (ev.payload->>'parentWorkflowId') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
               AND pw.status NOT IN ('DONE', 'CANCELLED', 'FAILED')
           )
           AND NOT EXISTS (
             SELECT 1 FROM managed_workflow_node pn
             JOIN managed_workflow pw
               ON pw.id = pn.workflow_id AND pw.current_graph_version = pn.graph_version
             WHERE pn.last_error = 'REPLAN_SUPERSEDED_DELIVERED:' || w.id::text
               AND pw.status NOT IN ('DONE', 'CANCELLED', 'FAILED')
           )`
      const res = await c.query<CandidateWorkflowRow>(
        `SELECT w.id,
                w.repo_id,
                w.status,
                w.worktree_root,
                w.updated_at,
                r.local_path AS repo_local_path
         FROM managed_workflow w
         LEFT JOIN repo r ON r.id = w.repo_id
         WHERE w.status IN ('DONE', 'CANCELLED', 'FAILED')
           AND w.updated_at <= $1::timestamptz
           AND ($2::uuid IS NULL OR w.id = $2)
           AND (
             $2::uuid IS NOT NULL
             OR NOT EXISTS (
               SELECT 1 FROM managed_workflow_event e
               WHERE e.workflow_id = w.id
                 AND e.type = 'ManagedWorkflowWorktreesPruned'
             )
           )
           ${batchSafetyPredicate}
         ORDER BY w.updated_at ASC, w.id ASC
         LIMIT $3`,
        [cutoffIso, options.workflowId ?? null, rawLimit],
      )
      return res.rows
    })

    const items: PrunedWorkflowWorktreeItem[] = []
    let prunedWorkflows = 0
    let totalRemovedPaths = 0
    let totalReleasedBaselineRefs = 0

    for (const wf of candidates) {
      const updatedAtIso =
        wf.updated_at instanceof Date ? wf.updated_at.toISOString() : String(wf.updated_at)

      const inspection = await asRole('keel_control', async (c) => {
        const current = (
          await c.query<{ status: string }>('SELECT status FROM managed_workflow WHERE id=$1', [
            wf.id,
          ])
        ).rows[0]
        if (current === undefined || !['DONE', 'CANCELLED', 'FAILED'].includes(current.status)) {
          return { blocker: 'workflow_not_terminal' as const, paths: [] as string[] }
        }

        // 若当前终态工作流属于仍活跃父工作流的 replan 子工作流，保留其工作树供父根验收读取提交。
        const activeParent = await c.query(
          `SELECT 1 FROM managed_workflow_event ev
           JOIN managed_workflow pw ON pw.id = (ev.payload->>'parentWorkflowId')::uuid
           WHERE ev.workflow_id = $1
             AND ev.type = 'ManagedWorkflowBound'
             AND ev.payload ? 'parentWorkflowId'
             AND (ev.payload->>'parentWorkflowId') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
             AND pw.status NOT IN ('DONE', 'CANCELLED', 'FAILED')
           UNION ALL
           SELECT 1 FROM managed_workflow_node pn
           JOIN managed_workflow pw
             ON pw.id = pn.workflow_id AND pw.current_graph_version = pn.graph_version
           WHERE pn.last_error = 'REPLAN_SUPERSEDED_DELIVERED:' || $1::text
             AND pw.status NOT IN ('DONE', 'CANCELLED', 'FAILED')
           LIMIT 1`,
          [wf.id],
        )
        if (activeParent.rowCount !== 0) {
          return { blocker: 'referenced_by_active_parent_workflow' as const, paths: [] as string[] }
        }

        const linked = (
          await c.query<{
            node_worktree_path: string | null
            task_id: string | null
            task_status: string | null
            task_worktree_path: string | null
          }>(
            `SELECT n.worktree_path AS node_worktree_path,
                    t.id AS task_id,
                    t.status AS task_status,
                    t.worktree_path AS task_worktree_path
             FROM managed_workflow_node n
             LEFT JOIN managed_ticket_task t ON t.id = n.ticket_task_id
             WHERE n.workflow_id = $1`,
            [wf.id],
          )
        ).rows

        const taskIds: string[] = []
        const pathSet = new Set<string>()
        for (const row of linked) {
          if (row.node_worktree_path !== null && row.node_worktree_path.trim() !== '') {
            pathSet.add(row.node_worktree_path)
          }
          if (row.task_worktree_path !== null && row.task_worktree_path.trim() !== '') {
            pathSet.add(row.task_worktree_path)
          }
          if (row.task_id !== null) {
            if (
              row.task_status !== null &&
              !['DONE', 'MERGED', 'FAILED', 'CANCELLED'].includes(row.task_status)
            ) {
              return { blocker: 'non_terminal_ticket' as const, paths: [] as string[] }
            }
            taskIds.push(row.task_id)
          }
        }

        if (taskIds.length > 0) {
          const runningStages = await c.query(
            `SELECT 1 FROM managed_ticket_stage
             WHERE task_id = ANY($1::uuid[]) AND status = 'RUNNING'
             LIMIT 1`,
            [taskIds],
          )
          if (runningStages.rowCount !== 0) {
            return { blocker: 'running_stage' as const, paths: [] as string[] }
          }

          const activeOutboxes = await c.query(
            `SELECT 1 FROM managed_action_outbox o
             JOIN managed_action_intent i ON i.id = o.action_intent_id
             WHERE i.task_id = ANY($1::uuid[])
               AND o.status IN ('PENDING', 'LEASED', 'EXECUTING', 'UNCERTAIN')
             LIMIT 1`,
            [taskIds],
          )
          if (activeOutboxes.rowCount !== 0) {
            return { blocker: 'active_or_uncertain_outbox' as const, paths: [] as string[] }
          }
        }

        return { blocker: null, paths: [...pathSet].sort() }
      })

      if (inspection.blocker !== null) {
        items.push({
          workflowId: wf.id,
          repoId: wf.repo_id,
          status: wf.status,
          updatedAt: updatedAtIso,
          removedPaths: [],
          skippedPaths: [{ path: wf.worktree_root, reason: inspection.blocker }],
          baselineRefReleased: false,
          dryRun,
        })
        continue
      }

      const activePaths =
        inspection.paths.length === 0
          ? []
          : await asRole('keel_control', async (c) => {
              const res = await c.query<{ path: string }>(
                `SELECT DISTINCT worktree_path AS path
                 FROM managed_ticket_task
                 WHERE status NOT IN ('DONE', 'MERGED', 'FAILED', 'CANCELLED')
                   AND worktree_path IS NOT NULL AND worktree_path <> ''
                 UNION
                 SELECT DISTINCT n.worktree_path AS path
                 FROM managed_workflow_node n
                 JOIN managed_workflow w ON w.id = n.workflow_id
                 WHERE w.status NOT IN ('DONE', 'CANCELLED', 'FAILED')
                   AND n.worktree_path IS NOT NULL AND n.worktree_path <> ''`,
              )
              return res.rows.map((r) => r.path)
            })

      const removedPaths: string[] = []
      const skippedPaths: SkippedWorktreePath[] = []

      for (const targetPath of inspection.paths) {
        const safety = await checkRemovableWorktreePath(
          wf.worktree_root,
          targetPath,
          wf.repo_local_path,
        )
        if (safety.kind === 'absent') continue
        if (safety.kind === 'unsafe') {
          skippedPaths.push({ path: targetPath, reason: safety.reason })
          continue
        }

        const overlapsActive = activePaths.some(
          (activePath) =>
            isAbsolute(activePath) &&
            (pathsOverlap(targetPath, activePath) ||
              pathsOverlap(safety.canonicalPath, activePath)),
        )
        if (overlapsActive) {
          skippedPaths.push({ path: targetPath, reason: 'referenced_by_active_task' })
          continue
        }

        if (!dryRun) {
          try {
            await rm(safety.canonicalPath, { recursive: true, force: true })
          } catch {
            skippedPaths.push({ path: targetPath, reason: 'rm_failed' })
            continue
          }
        }
        removedPaths.push(targetPath)
      }

      let baselineRefReleased = false
      if (skippedPaths.length === 0) {
        if (dryRun) {
          baselineRefReleased = await gitWorkspace.hasManagedBaseline(wf.repo_id, wf.id)
        } else {
          const outcome = await gitWorkspace.releaseManagedBaselineIfPresent(wf.repo_id, wf.id)
          if (outcome === 'released') {
            baselineRefReleased = true
          } else if (outcome === 'failed') {
            skippedPaths.push({
              path: `refs/heads/keel-baseline/${wf.id}`,
              reason: 'baseline_release_failed',
            })
          }
        }
      }

      if (!dryRun && skippedPaths.length === 0) {
        await asRole('keel_control', async (c) => {
          await workflowEvent(c, wf.id, 'ManagedWorkflowWorktreesPruned', {
            removedPaths,
            baselineRefReleased,
            retentionMs,
            prunedAt: now,
          })
        })
      }

      if (removedPaths.length > 0 || baselineRefReleased) {
        prunedWorkflows++
        totalRemovedPaths += removedPaths.length
        if (baselineRefReleased) totalReleasedBaselineRefs++
      }

      items.push({
        workflowId: wf.id,
        repoId: wf.repo_id,
        status: wf.status,
        updatedAt: updatedAtIso,
        removedPaths,
        skippedPaths,
        baselineRefReleased,
        dryRun,
      })
    }

    return ok({
      now,
      retentionMs,
      dryRun,
      scannedWorkflows: candidates.length,
      prunedWorkflows,
      removedPaths: totalRemovedPaths,
      releasedBaselineRefs: totalReleasedBaselineRefs,
      items,
    })
  } catch (error) {
    return err(errorFrom(error, 'WORKSPACE_ERROR', '清理终态 workflow 工作树失败'))
  }
}
