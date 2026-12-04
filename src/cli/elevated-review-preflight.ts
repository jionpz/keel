/**
 * 仓库 `elevated_review_profile` 分层配置体检（doctor / serve / register-repo 共用）。
 */

import type { RepoElevatedReviewProfileCheckInput } from '../execution/model-routing.js'
import { asRole } from '../fact/db.js'
import type { HarnessId } from './harness-options.js'
import { loadManagedHarnessRouting } from './managed-harness-routing.js'

/** 查询所有开启了 `elevated_review = 'on'` 的仓库，供启动期与诊断体检复核加审模型配置。 */
export async function loadEnabledElevatedReviewRepos(): Promise<
  readonly RepoElevatedReviewProfileCheckInput[]
> {
  const rows = await asRole('keel_control', (c) =>
    c.query<{
      id: string
      remote_url: string
      elevated_review_profile: string | null
    }>(
      `SELECT id, remote_url, elevated_review_profile
       FROM repo
       WHERE elevated_review = 'on'
       ORDER BY remote_url ASC`,
    ),
  )
  return rows.rows.map((row) => ({
    repoId: row.id,
    remoteUrl: row.remote_url,
    profile: row.elevated_review_profile,
  }))
}

/** 从部署环境解析 review 阶段实际使用的 Harness；路由文件不可用时回退传入默认 Harness。 */
export function resolveReviewHarnessForEnv(
  fallbackHarness: HarnessId,
  env: NodeJS.ProcessEnv = process.env,
): HarnessId {
  try {
    const routing = loadManagedHarnessRouting(undefined, env)
    return routing.stages.review ?? routing.defaultHarness
  } catch {
    return fallbackHarness
  }
}
