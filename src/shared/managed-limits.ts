/** managed 单次运行（阶段、路线规划、天问）的缺省墙钟上限。 */
export const MANAGED_STAGE_TIMEOUT_MS = 15 * 60_000
export const MANAGED_STAGE_CLEANUP_MS = 5_000

/** 远端 PR required checks 失败后允许免审批自动回流修复重推的默认上限。 */
export const MANAGED_TICKET_CI_REWORK_LIMIT = 2

/** 远端/本地分支头变更允许免审批自动重验的独立上限与退避阶梯（不占用代码返工次数）。 */
export const MANAGED_TICKET_HEAD_DRIFT_LIMIT = 3
export const MANAGED_HEAD_DRIFT_BACKOFF_SECONDS = [0, 15, 60] as const

/** 纯机械 base 前移同步与真实代码冲突同步的独立预算（不混淆健康主干推进与代码返工）。 */
export const MANAGED_PURE_BASE_SYNC_LIMIT = 8
export const MANAGED_MERGE_CONFLICT_SYNC_LIMIT = 2
export const MANAGED_MERGE_QUEUE_LEASE_SECONDS = 300

/** 批量回查仍未确认的远端动作，下一次普通回查最快等一个默认周期。 */
export const MANAGED_UNCERTAIN_RECONCILE_INTERVAL_MS = 60_000

/** 必需检查等待窗口默认 30 分钟，允许配置范围 1 分钟 ~ 6 小时。 */
export const DEFAULT_CHECK_TIMEOUT_MS = 30 * 60_000
export const MIN_CHECK_TIMEOUT_MS = 60_000
export const MAX_CHECK_TIMEOUT_MS = 6 * 3600_000

/**
 * 解析仓库级必需检查等待时限：
 * 优先级：`repo.check_timeout_ms` > `env.KEEL_CHECK_TIMEOUT_MS` > `DEFAULT_CHECK_TIMEOUT_MS`（30 分钟）。
 */
export function resolveCheckTimeoutMs(
  repoCheckTimeoutMs: number | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (
    typeof repoCheckTimeoutMs === 'number' &&
    Number.isSafeInteger(repoCheckTimeoutMs) &&
    repoCheckTimeoutMs >= MIN_CHECK_TIMEOUT_MS &&
    repoCheckTimeoutMs <= MAX_CHECK_TIMEOUT_MS
  ) {
    return repoCheckTimeoutMs
  }
  const rawEnv = env.KEEL_CHECK_TIMEOUT_MS?.trim()
  if (rawEnv !== undefined && rawEnv !== '' && /^\d+$/.test(rawEnv)) {
    const parsed = Number(rawEnv)
    if (
      Number.isSafeInteger(parsed) &&
      parsed >= MIN_CHECK_TIMEOUT_MS &&
      parsed <= MAX_CHECK_TIMEOUT_MS
    ) {
      return parsed
    }
  }
  return DEFAULT_CHECK_TIMEOUT_MS
}

/** 计算活跃检查（queued / in_progress）自动续等的最大总等待时长（封顶 6 小时）。 */
export function maxActiveCheckWaitMs(baseWindowMs: number): number {
  const safeBase =
    Number.isFinite(baseWindowMs) && baseWindowMs > 0 ? baseWindowMs : DEFAULT_CHECK_TIMEOUT_MS
  return Math.min(Math.max(safeBase * 3, 90 * 60_000), MAX_CHECK_TIMEOUT_MS)
}

/** 远端 Git 传输（clone / fetch / push / ls-remote）默认超时 10 分钟，允许配置范围 10 秒 ~ 60 分钟。 */
export const DEFAULT_GIT_REMOTE_TIMEOUT_MS = 10 * 60_000
export const MIN_GIT_REMOTE_TIMEOUT_MS = 10_000
export const MAX_GIT_REMOTE_TIMEOUT_MS = 60 * 60_000

/**
 * 解析仓库级远端 Git 传输超时时限：
 * 优先级：`repo.git_remote_timeout_ms` > `env.KEEL_GIT_REMOTE_TIMEOUT_MS` > `DEFAULT_GIT_REMOTE_TIMEOUT_MS`（10 分钟）。
 */
export function resolveGitRemoteTimeoutMs(
  repoGitRemoteTimeoutMs: number | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (
    typeof repoGitRemoteTimeoutMs === 'number' &&
    Number.isSafeInteger(repoGitRemoteTimeoutMs) &&
    repoGitRemoteTimeoutMs >= MIN_GIT_REMOTE_TIMEOUT_MS &&
    repoGitRemoteTimeoutMs <= MAX_GIT_REMOTE_TIMEOUT_MS
  ) {
    return repoGitRemoteTimeoutMs
  }
  const rawEnv = env.KEEL_GIT_REMOTE_TIMEOUT_MS?.trim()
  if (rawEnv !== undefined && rawEnv !== '' && /^\d+$/.test(rawEnv)) {
    const parsed = Number(rawEnv)
    if (
      Number.isSafeInteger(parsed) &&
      parsed >= MIN_GIT_REMOTE_TIMEOUT_MS &&
      parsed <= MAX_GIT_REMOTE_TIMEOUT_MS
    ) {
      return parsed
    }
  }
  return DEFAULT_GIT_REMOTE_TIMEOUT_MS
}

/**
 * 同仓镜像文件锁默认等待上限：至少覆盖一次远端传输周期 + 30 秒余量，
 * 避免首个任务在慢速 clone/fetch 期间导致同仓并发任务在 30 秒提前报 lock_timeout。
 */
export function resolveGitMirrorLockTimeoutMs(remoteTimeoutMs: number): number {
  const safeTimeout =
    Number.isFinite(remoteTimeoutMs) && remoteTimeoutMs > 0
      ? Math.trunc(remoteTimeoutMs)
      : DEFAULT_GIT_REMOTE_TIMEOUT_MS
  return Math.max(30_000, safeTimeout + 30_000)
}

/**
 * 计算 Git HTTP 低速保护窗口（秒）：随总传输超时放宽（30s ~ 600s），
 * 避免 GitHub 服务端打包大仓库（Compressing objects）超过 30 秒无下行数据时被提前掐断。
 */
export function resolveGitHttpLowSpeedTimeSeconds(remoteTimeoutMs: number): number {
  const safeTimeout =
    Number.isFinite(remoteTimeoutMs) && remoteTimeoutMs > 0
      ? Math.trunc(remoteTimeoutMs)
      : DEFAULT_GIT_REMOTE_TIMEOUT_MS
  return Math.min(Math.max(30, Math.ceil(safeTimeout / 2_000)), 600)
}

/**
 * Outbox 动作执行期（EXECUTING）租约与一次性 ExecutionPermit 有效期：
 * 至少 5 分钟，且比远端 Git 传输超时多留 60 秒结算余量，避免慢速 push/fetch 成功前租约或许可提前过期。
 */
export function managedActionExecutionLeaseMs(
  remoteTimeoutMs: number = DEFAULT_GIT_REMOTE_TIMEOUT_MS,
): number {
  const safeTimeout =
    Number.isFinite(remoteTimeoutMs) && remoteTimeoutMs > 0
      ? Math.trunc(remoteTimeoutMs)
      : DEFAULT_GIT_REMOTE_TIMEOUT_MS
  return Math.max(300_000, safeTimeout + 60_000)
}

/**
 * 执行租约秒数 = 单次运行的最长墙钟 + 清理等待 + 60 秒余量。
 *
 * 租约必须比运行本身活得久：超时后还要中断 Harness、等它收敛，再用同一个
 * 租约把失败写回。租约先到期的话，这次失败就记不下来。阶段上限可以由部署
 * 配置调大，所以租约从实际上限派生，不能是独立的常量。
 */
export function managedExecutionLeaseSeconds(maxRunMs: number = MANAGED_STAGE_TIMEOUT_MS): number {
  return Math.ceil((maxRunMs + MANAGED_STAGE_CLEANUP_MS) / 1000) + 60
}
