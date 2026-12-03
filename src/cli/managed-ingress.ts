import { readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { err, makeError, ok, type Result } from '../contracts/errors.js'
import { validateRoutePackage } from '../control/managed/route-protocol.js'
import { createManagedWorkflow } from '../control/managed/workflow-runtime.js'
import { findLegacyIssueConflict } from '../control/managed/workflow-store.js'
import { asRole } from '../fact/db.js'
import type { IssueInfo } from '../fact/github-provider.js'
import { resolveKeelHome } from '../fact/project-root.js'
import type {
  ManagedIngressConfig,
  PollIssueInput,
  PollIssueOutcome,
  RepoRow,
} from '../ingress/poller.js'

const MAX_ROUTE_PACKAGE_BYTES = 2 * 1024 * 1024
const MAX_REQUEST_CHARS = 16000

/**
 * managed 引擎仓库的接入前预检。
 *
 * 依次校验：
 *   1. `local_path` 已绑定且本地目录可用；
 *   2. 存在可用 route 包路径（`repo.route_package_path` 优先，其次 `KEEL_JSTACK_ROUTE_PACKAGE`）；
 *   3. route 包文件 ≤ 2 MiB、为合法 JSON 且通过 `validateRoutePackage`；
 *   4. `completion_target === 'pr_ready'`。
 */
export async function managedIngressPreflight(
  repo: RepoRow,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Result<ManagedIngressConfig>> {
  if (
    repo.local_path === undefined ||
    repo.local_path === null ||
    !repo.local_path.startsWith('/')
  ) {
    return err(
      makeError('WORKSPACE_ERROR', 'managed ingress 需要 register-repo --local-path 绑定本地仓库'),
    )
  }
  try {
    await realpath(repo.local_path)
  } catch {
    return err(makeError('WORKSPACE_ERROR', 'repo.local_path 不可用'))
  }

  const envPackage = env.KEEL_JSTACK_ROUTE_PACKAGE?.trim()
  const routePackagePath =
    repo.route_package_path ??
    (envPackage === undefined || envPackage === '' ? undefined : envPackage)
  if (routePackagePath === undefined) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        '缺少 route 包：repo.route_package_path 与 KEEL_JSTACK_ROUTE_PACKAGE 均未配置',
      ),
    )
  }

  let raw: unknown
  try {
    const bytes = await readFile(routePackagePath)
    if (bytes.length > MAX_ROUTE_PACKAGE_BYTES) {
      return err(makeError('SCHEMA_VIOLATION', 'route 包超过 2MiB'))
    }
    raw = JSON.parse(bytes.toString('utf8'))
  } catch {
    return err(makeError('SCHEMA_VIOLATION', 'route 包不存在或不是合法 JSON'))
  }

  const validated = validateRoutePackage(raw)
  if (!validated.ok) return validated

  if (validated.value.package.completion_target !== 'pr_ready') {
    return err(
      makeError('SCHEMA_VIOLATION', 'managed ingress 需要 completion_target=pr_ready 的 route 包'),
    )
  }

  return ok({
    routePackagePath,
    scopePaths: repo.default_scope_paths ?? ['*'],
  })
}

/**
 * 查询同一 issue 在 managed / legacy 引擎下的既有持有状态。
 *
 * 只要存在任何历史或活跃的 `managed_workflow`、`ACTIVE` 的 `managed_issue_claim`，
 * 或任意 `legacy-v01` task，均返回非空状态字串供 poller 跳过建单（双引擎防双跑）。
 */
export async function findManagedIssueWorkflowStatus(
  repoId: string,
  externalRef: string,
): Promise<string | undefined> {
  const managed = await asRole('keel_control', async (c) => {
    const workflow = await c.query<{ status: string }>(
      `SELECT status FROM managed_workflow
       WHERE repo_id=$1 AND external_issue=$2
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [repoId, externalRef],
    )
    if (workflow.rows[0] !== undefined) return workflow.rows[0].status

    const claim = await c.query(
      `SELECT 1 FROM managed_issue_claim
       WHERE repo_id=$1 AND issue_ref=$2 AND status='ACTIVE'
       LIMIT 1`,
      [repoId, externalRef],
    )
    if (claim.rowCount === 1) return 'CLAIMED'
    return undefined
  })
  if (managed !== undefined) return managed

  if (await findLegacyIssueConflict(repoId, externalRef)) return 'LEGACY_OWNED'
  return undefined
}

/**
 * 从 GitHub 读取 issue 详情并在受控镜像基线上创建 `remote_mirror` managed workflow。
 *
 * 并发冲突或被 legacy 引擎占用（`CONFLICT`）视为已认领，`created: false` 返回而不触发 `issue_error`。
 */
export async function runManagedIssue(
  input: PollIssueInput,
  deps: {
    getIssue(remoteUrl: string, n: number): Promise<Result<IssueInfo>>
  },
): Promise<Result<PollIssueOutcome>> {
  const m = input.managed
  if (m === undefined) {
    return err(makeError('PROTOCOL_ERROR', '缺少 managed ingress 参数'))
  }

  const issue = await deps.getIssue(m.remoteUrl, m.issueNumber)
  if (!issue.ok) return issue
  if (issue.value.state === 'closed') return ok({ created: false })

  const rawRequest = `GitHub issue ${m.externalRef}：${issue.value.title}\n\n${issue.value.body}\n\n来源：${input.issueUrl}`
  const request = Array.from(rawRequest).slice(0, MAX_REQUEST_CHARS).join('')

  const created = await createManagedWorkflow(input.repoId, m.routePackagePath, request, {
    baselineSource: 'remote_mirror',
    scopePaths: m.scopePaths,
    worktreeRoot: join(resolveKeelHome(), 'workflows', input.repoId),
    externalIssue: m.externalRef,
  })
  if (!created.ok) {
    if (created.error.kind === 'CONFLICT') return ok({ created: false })
    return created
  }
  return ok({ created: true })
}
