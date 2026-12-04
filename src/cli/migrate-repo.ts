/**
 * keel migrate-repo —— R7（#250）：将已注册仓库从 `legacy` 平滑迁移到 `managed`。
 *
 * 设计原则：
 *   - 冻结 `legacy-v01` 在维护态（仅 bugfix 与在途 drain），所有新能力均只在 `managed` 演化；
 *   - 迁移前强制校验目标仓库、route 包（`pr_ready` 或 `merged`）与本地仓库绑定 `local_path`；
 *   - 支持 `--dry-run` 只读预览；实际写入必须显式传 `--confirm`；
 *   - 在途 `legacy-v01` 任务支持 `--in-flight drain`（默认自然收尾）或 `--in-flight cancel`
 *     （安全取消尚未绑定 PR 的在途任务，已绑定 PR 的任务保留等待 PR 状态收口）。
 */

import { open, realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import { err, makeError, ok, type Result } from '../contracts/errors.js'
import { validateRoutePackage } from '../control/managed/route-protocol.js'
import { asOwner, asOwnerTx } from '../fact/db.js'
import { validateAttachedDir } from '../fact/project-root.js'
import { normalizeRemoteUrl } from '../fact/remote-url.js'
import { PR_BINDING_FILTER } from '../fact/task-pull-request.js'
import { workspaceError } from '../fact/workspace-error.js'
import { TERMINAL_STATUSES } from '../shared/ids.js'
import { parseArgs } from './argv.js'
import { cleanupDriverIfNeeded, plainDriver } from './task-driver.js'

const MAX_ROUTE_PACKAGE_BYTES = 2 * 1024 * 1024
const PG_UNIQUE_VIOLATION = '23505'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type MigrateInFlightMode = 'drain' | 'cancel'

export interface InFlightLegacyTask {
  readonly id: string
  readonly status: string
  readonly title: string
  readonly has_bound_pr: boolean
}

export interface MigrateRepoOptions {
  readonly repo: string
  readonly routePackagePath?: string
  readonly localPath?: string
  readonly inFlight?: MigrateInFlightMode
  readonly dryRun?: boolean
  readonly confirm?: boolean
  readonly now?: string
}

export interface MigrateRepoResult {
  readonly repoId: string
  readonly remoteUrl: string
  readonly previousEngine: 'legacy' | 'managed'
  readonly targetEngine: 'managed'
  readonly completionTarget: 'pr_ready' | 'merged'
  readonly routePackagePath: string
  readonly localPath: string
  readonly inFlightMode: MigrateInFlightMode
  readonly applied: boolean
  readonly inFlightTasks: readonly InFlightLegacyTask[]
  readonly drainedTaskIds: readonly string[]
  readonly cancelledTaskIds: readonly string[]
  readonly preservedPrTaskIds: readonly string[]
}

const HELP = `用法:
  keel migrate-repo <repoId|remoteUrl> [--route-package <file>] [--local-path <dir>] [--in-flight drain|cancel] [--dry-run] [--confirm] [--json]

将已注册仓库从 legacy 接入引擎平滑升级到 managed（冻结 legacy-v01 仅保留在途收尾与维护）：
  --route-package FILE     目标 jstack route 包 JSON 文件（completion_target 须为 pr_ready 或 merged）；
                           仓库已配置 route_package_path 时可省略以沿用原配置
  --local-path DIR         绑定或更新本地 git 工作区目录；未传时要求仓库已绑定可用 local_path
  --in-flight drain|cancel 在途 legacy-v01 任务处置策略（默认 drain：自然收尾；cancel：取消未绑定 PR 的任务）
  --dry-run                只读检查与预览迁移计划，不写数据库
  --confirm                确认执行仓库切换与在途策略（未传 --dry-run 时必填）
  --json                   以 JSON 格式输出结果`

async function readAndValidateRoutePackage(
  rawPath: string,
): Promise<Result<{ readonly path: string; readonly completionTarget: 'pr_ready' | 'merged' }>> {
  if (rawPath.trim() === '') {
    return err(makeError('SCHEMA_VIOLATION', '--route-package 需要非空文件路径'))
  }
  const abs = resolve(rawPath.trim())
  try {
    const file = await open(abs)
    let raw: unknown
    try {
      const info = await file.stat()
      if (!info.isFile()) {
        return err(makeError('SCHEMA_VIOLATION', 'route 包必须是常规文件'))
      }
      if (info.size > MAX_ROUTE_PACKAGE_BYTES) {
        return err(makeError('CONTEXT_BUDGET_EXCEEDED', 'route 包超过 2MiB'))
      }
      const text = await file.readFile({ encoding: 'utf8' })
      if (Buffer.byteLength(text, 'utf8') > MAX_ROUTE_PACKAGE_BYTES) {
        return err(makeError('CONTEXT_BUDGET_EXCEEDED', 'route 包超过 2MiB'))
      }
      raw = JSON.parse(text)
    } finally {
      await file.close()
    }
    const validated = validateRoutePackage(raw)
    if (!validated.ok) return validated
    const target = validated.value.package.completion_target
    if (target !== 'pr_ready' && target !== 'merged') {
      return err(
        makeError(
          'SCHEMA_VIOLATION',
          'managed ingress 需要 completion_target=pr_ready 或 merged 的 route 包',
        ),
      )
    }
    const canonical = await realpath(abs)
    return ok({ path: canonical, completionTarget: target })
  } catch (error) {
    if (error instanceof SyntaxError) {
      return err(makeError('SCHEMA_VIOLATION', 'route 包不是合法 JSON'))
    }
    return err(makeError('SCHEMA_VIOLATION', `route 包文件不存在或不可读取：${abs}`))
  }
}

export async function migrateRepo(options: MigrateRepoOptions): Promise<Result<MigrateRepoResult>> {
  const repoKey = options.repo.trim()
  if (repoKey === '') {
    return err(makeError('SCHEMA_VIOLATION', '请指定目标仓库 repoId 或 remoteUrl'))
  }
  const inFlightMode: MigrateInFlightMode = options.inFlight ?? 'drain'
  if (inFlightMode !== 'drain' && inFlightMode !== 'cancel') {
    return err(makeError('SCHEMA_VIOLATION', '--in-flight 仅支持 drain 或 cancel'))
  }
  const now = options.now ?? new Date().toISOString()

  const repoRow = await asOwner(async (c) => {
    const query = UUID_RE.test(repoKey)
      ? `SELECT id, provider, remote_url, local_path, ingress_engine, route_package_path
         FROM repo WHERE id = $1 LIMIT 1`
      : `SELECT id, provider, remote_url, local_path, ingress_engine, route_package_path
         FROM repo
         WHERE remote_url = $1 OR regexp_replace(regexp_replace(remote_url, '/+$', ''), '\\.git$', '', 'i') = $2
         ORDER BY created_at, id
         LIMIT 1`
    const params = UUID_RE.test(repoKey) ? [repoKey] : [repoKey, normalizeRemoteUrl(repoKey)]
    const res = await c.query<{
      id: string
      provider: string
      remote_url: string
      local_path: string | null
      ingress_engine: 'legacy' | 'managed'
      route_package_path: string | null
    }>(query, params)
    return res.rows[0]
  })
  if (repoRow === undefined) {
    return err(makeError('NOT_FOUND', `找不到已注册仓库：${repoKey}`))
  }
  if (repoRow.provider !== 'github') {
    return err(
      makeError(
        'CAPABILITY_UNSUPPORTED',
        `migrate-repo 仅支持 github 仓库（当前为 ${repoRow.provider}）`,
      ),
    )
  }

  const candidateRoutePath = options.routePackagePath ?? repoRow.route_package_path
  if (
    candidateRoutePath === null ||
    candidateRoutePath === undefined ||
    candidateRoutePath.trim() === ''
  ) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        '缺少 --route-package：迁移至 managed 需要 pr_ready 或 merged route 包',
      ),
    )
  }
  const validatedRoute = await readAndValidateRoutePackage(candidateRoutePath)
  if (!validatedRoute.ok) return validatedRoute

  let resolvedLocalPath: string
  if (options.localPath !== undefined) {
    const attached = await validateAttachedDir(options.localPath, repoRow.remote_url)
    if (!attached.ok) return attached
    resolvedLocalPath = attached.value.path
  } else {
    if (repoRow.local_path === null || !repoRow.local_path.startsWith('/')) {
      return err(
        makeError('WORKSPACE_ERROR', '目标仓库尚未绑定本地目录，请传入 --local-path <dir>'),
      )
    }
    try {
      resolvedLocalPath = await realpath(repoRow.local_path)
    } catch {
      return err(makeError('WORKSPACE_ERROR', `仓库已绑定目录不可用：${repoRow.local_path}`))
    }
  }

  const inFlightRows = await asOwner(async (c) => {
    const res = await c.query<{
      id: string
      status: string
      title: string
      has_bound_pr: boolean
    }>(
      `SELECT t.id, t.status, t.title,
              EXISTS (SELECT 1 FROM event WHERE task_id = t.id AND ${PR_BINDING_FILTER}) AS has_bound_pr
       FROM task t
       WHERE t.repo_id = $1
         AND NOT (t.status = ANY($2::text[]))
       ORDER BY t.created_at ASC, t.id ASC`,
      [repoRow.id, [...TERMINAL_STATUSES]],
    )
    return res.rows
  })

  if (options.dryRun === true) {
    return ok({
      repoId: repoRow.id,
      remoteUrl: repoRow.remote_url,
      previousEngine: repoRow.ingress_engine,
      targetEngine: 'managed',
      completionTarget: validatedRoute.value.completionTarget,
      routePackagePath: validatedRoute.value.path,
      localPath: resolvedLocalPath,
      inFlightMode,
      applied: false,
      inFlightTasks: inFlightRows,
      drainedTaskIds: inFlightMode === 'drain' ? inFlightRows.map((t) => t.id) : [],
      cancelledTaskIds:
        inFlightMode === 'cancel'
          ? inFlightRows.filter((t) => !t.has_bound_pr).map((t) => t.id)
          : [],
      preservedPrTaskIds:
        inFlightMode === 'cancel'
          ? inFlightRows.filter((t) => t.has_bound_pr).map((t) => t.id)
          : [],
    })
  }

  if (options.confirm !== true) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `将迁移仓库 ${repoRow.id}（${repoRow.ingress_engine} -> managed，在途 legacy 任务 ${inFlightRows.length} 条，策略 ${inFlightMode}）；预览请加 --dry-run，执行请加 --confirm`,
      ),
    )
  }

  try {
    await asOwnerTx(async (c) => {
      await c.query(
        `UPDATE repo
         SET ingress_engine = 'managed',
             route_package_path = $2,
             local_path = $3
         WHERE id = $1`,
        [repoRow.id, validatedRoute.value.path, resolvedLocalPath],
      )
    })
  } catch (error) {
    const pgErr = error as { code?: unknown }
    if (pgErr.code === PG_UNIQUE_VIOLATION) {
      const occ = await asOwner((c) =>
        c.query<{ id: string }>('SELECT id FROM repo WHERE local_path = $1', [resolvedLocalPath]),
      )
      return err(
        makeError(
          'CONFLICT',
          workspaceError('local_path_taken', {
            path: resolvedLocalPath,
            repo: repoRow.id,
            occupied_by: occ.rows[0]?.id ?? '(unknown)',
          }).detail,
        ),
      )
    }
    throw error
  }

  const drainedTaskIds: string[] = []
  const cancelledTaskIds: string[] = []
  const preservedPrTaskIds: string[] = []

  if (inFlightMode === 'drain') {
    for (const task of inFlightRows) drainedTaskIds.push(task.id)
  } else {
    for (const task of inFlightRows) {
      if (task.has_bound_pr) {
        preservedPrTaskIds.push(task.id)
        continue
      }
      const driver = (await cleanupDriverIfNeeded(task.id, null)) ?? plainDriver(null)
      const advanced = await driver.advance(task.id, { type: 'Cancelled' }, now)
      if (advanced.ok && advanced.value.advanced) {
        cancelledTaskIds.push(task.id)
      } else {
        preservedPrTaskIds.push(task.id)
      }
    }
  }

  return ok({
    repoId: repoRow.id,
    remoteUrl: repoRow.remote_url,
    previousEngine: repoRow.ingress_engine,
    targetEngine: 'managed',
    completionTarget: validatedRoute.value.completionTarget,
    routePackagePath: validatedRoute.value.path,
    localPath: resolvedLocalPath,
    inFlightMode,
    applied: true,
    inFlightTasks: inFlightRows,
    drainedTaskIds,
    cancelledTaskIds,
    preservedPrTaskIds,
  })
}

export async function migrateRepoMain(argv: readonly string[]): Promise<void> {
  const { positionals, flags } = parseArgs(argv)
  if (flags.help === true) {
    console.log(HELP)
    return
  }
  const repo = positionals[0]
  if (repo === undefined || positionals.length !== 1) {
    console.error(HELP)
    process.exitCode = 1
    return
  }
  const rawRoutePackage = flags['route-package']
  if (
    rawRoutePackage !== undefined &&
    (typeof rawRoutePackage !== 'string' || rawRoutePackage.trim() === '')
  ) {
    console.error('migrate-repo: --route-package 需要文件路径')
    process.exitCode = 1
    return
  }
  const rawLocalPath = flags['local-path']
  if (
    rawLocalPath !== undefined &&
    (typeof rawLocalPath !== 'string' || rawLocalPath.trim() === '')
  ) {
    console.error('migrate-repo: --local-path 需要目录路径')
    process.exitCode = 1
    return
  }
  const rawInFlight = flags['in-flight']
  if (rawInFlight !== undefined && rawInFlight !== 'drain' && rawInFlight !== 'cancel') {
    console.error('migrate-repo: --in-flight 仅支持 drain 或 cancel')
    process.exitCode = 1
    return
  }

  const result = await migrateRepo({
    repo,
    ...(typeof rawRoutePackage === 'string' ? { routePackagePath: rawRoutePackage } : {}),
    ...(typeof rawLocalPath === 'string' ? { localPath: rawLocalPath } : {}),
    ...(rawInFlight !== undefined ? { inFlight: rawInFlight } : {}),
    ...(flags['dry-run'] === true ? { dryRun: true } : {}),
    ...(flags.confirm === true ? { confirm: true } : {}),
  })
  if (!result.ok) {
    console.error(`migrate-repo: ${result.error.detail}`)
    process.exitCode = 1
    return
  }

  if (flags.json === true) {
    console.log(JSON.stringify(result.value, null, 2))
    return
  }

  const v = result.value
  console.log(
    `${v.applied ? '已迁移' : '迁移预览（未写入）'} repo ${v.repoId}: ${v.previousEngine} -> ${v.targetEngine} (${v.completionTarget})`,
  )
  console.log(`  routePackage: ${v.routePackagePath}`)
  console.log(`  localPath: ${v.localPath}`)
  console.log(
    `  inFlight (${v.inFlightMode}): total=${v.inFlightTasks.length} drained=${v.drainedTaskIds.length} cancelled=${v.cancelledTaskIds.length} preservedPr=${v.preservedPrTaskIds.length}`,
  )
}
