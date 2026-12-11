/**
 * keel register-repo —— 按 remote_url 幂等注册 repo，可绑定本地项目目录。
 *
 * repo 是只读实体：docs/03-domain-model.md §4 里 control / execution / ingress
 * 三个角色对它都只有 SELECT，仓库注册是管理操作。所以本命令刻意以属主身份写入 ——
 * 这不是绕过 asRole 纪律，而是矩阵里没有对应角色。
 * 反面做法是给 keel_ingress 授 repo INSERT，那等于让外部输入自选目标仓库。
 *
 * 绑定语义（design.md §9.1）：
 *   - 不带 --local-path：保留已有绑定，不写库；
 *   - 带 --local-path：先完整校验（存在 / git 工作树 / origin 匹配），
 *     再在单事务内写入；校验失败时原值不变。
 *
 * Issue label 语义（08-29-ingress-poller design.md §2.2）：
 *   - 新建 repo：--issue-label ?? 'keel'；
 *   - 已存在：不带 flag 保留原值，带了且不同才 UPDATE；
 *   - 空白值在写库前拒绝 —— 不让空 label 退化成「列出全部 open issue」。
 */

import { randomUUID } from 'node:crypto'
import { open, realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import { err, makeError, ok, type Result } from '../contracts/errors.js'
import { publishHighAutonomyPolicy } from '../control/managed/autonomy-policy.js'
import { collectAutonomyReadiness } from '../control/managed/readiness-preflight.js'
import { validateRoutePackage } from '../control/managed/route-protocol.js'
import { parseTrustedSpecAuthorsFlag } from '../control/trusted-comments.js'
import { loadModelRoutingSettings, resolveElevatedReviewRoute } from '../execution/model-routing.js'
import { asOwner, asOwnerTx } from '../fact/db.js'
import { validateAttachedDir } from '../fact/project-root.js'
import { normalizeRemoteUrl } from '../fact/remote-url.js'
import { workspaceError } from '../fact/workspace-error.js'
import {
  COMMIT_POLICY_COLUMNS,
  commitPolicyFromRow,
  validateCommitPolicy,
} from '../shared/commit-policy.js'
import { parseRepoVerification } from '../shared/project-verification.js'
import {
  type AutonomyPreset,
  DEFAULT_AUTONOMY_PRESET,
  DEFAULT_DELETE_BRANCH_ON_MERGE,
  DEFAULT_ELEVATED_REVIEW_PASSES,
  DEFAULT_MAX_AUTO_MERGE_FILES,
  DEFAULT_MERGE_METHOD,
  type ElevatedReviewMode,
  type MergeMethod,
  parseAutonomyPreset,
  resolveHighAutonomySensitiveGovernance,
  validateElevatedPaths,
  validateElevatedReviewMode,
  validateElevatedReviewPasses,
  validateElevatedReviewProfile,
  validateMaxAutoMergeFiles,
  validateMergeMethod,
  validateProtectedPaths,
} from '../shared/redline-policy.js'
import { normalizedScopePaths } from '../shared/scope-paths.js'
import { parseArgs } from './argv.js'
import { resolveReviewHarnessForEnv } from './elevated-review-preflight.js'

const PG_UNIQUE_VIOLATION = '23505'

async function readVerificationContract(path: string) {
  try {
    const file = await open(path)
    try {
      const limit = 64 * 1024
      const buffer = Buffer.alloc(limit + 1)
      const { bytesRead } = await file.read(buffer)
      if (bytesRead > limit) return err(makeError('SCHEMA_VIOLATION', '项目验证配置超过 64 KiB'))
      return parseRepoVerification(JSON.parse(buffer.subarray(0, bytesRead).toString('utf8')))
    } finally {
      await file.close()
    }
  } catch {
    return err(makeError('SCHEMA_VIOLATION', '无法读取项目验证配置 JSON'))
  }
}

/**
 * `--default-branch` 的取值纪律（与 `--model` / `--wall-clock` 同一套）：
 * 省略 → `main`；空白 / 只写标志 → 拒绝，不静默回退。
 *
 * 纯数字分支名（如 `2024`）会被 argv 解析成 number，仍是合法名称 ——
 * 旧的 `typeof === 'string'` 判断会把它静默换成 `main`，那等于写错基线分支。
 */
async function readRoutePackagePath(raw: unknown): Promise<Result<string>> {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return err(makeError('SCHEMA_VIOLATION', '--route-package 需要 route 包 JSON 文件路径'))
  }
  const abs = resolve(raw.trim())
  try {
    const file = await open(abs)
    try {
      const info = await file.stat()
      if (!info.isFile()) {
        return err(makeError('SCHEMA_VIOLATION', '--route-package 必须是常规文件'))
      }
      const limit = 2 * 1024 * 1024
      if (info.size > limit) {
        return err(makeError('CONTEXT_BUDGET_EXCEEDED', 'route 包超过 2MiB'))
      }
      const text = await file.readFile({ encoding: 'utf8' })
      if (Buffer.byteLength(text, 'utf8') > limit) {
        return err(makeError('CONTEXT_BUDGET_EXCEEDED', 'route 包超过 2MiB'))
      }
      const parsed: unknown = JSON.parse(text)
      const validated = validateRoutePackage(parsed)
      if (!validated.ok) return validated
    } finally {
      await file.close()
    }
    const canonical = await realpath(abs)
    if (!canonical.startsWith('/') || canonical.length > 4096) {
      return err(makeError('SCHEMA_VIOLATION', '--route-package 路径无效或超过 4096 字符'))
    }
    return ok(canonical)
  } catch (error) {
    if (error instanceof SyntaxError) {
      return err(makeError('SCHEMA_VIOLATION', 'route 包不是合法 JSON'))
    }
    return err(makeError('SCHEMA_VIOLATION', 'route 包文件不存在或不可读取'))
  }
}

function parseDefaultScope(raw: unknown): Result<readonly string[]> {
  if ((typeof raw !== 'string' && typeof raw !== 'number') || String(raw).trim() === '') {
    return err(makeError('SCHEMA_VIOLATION', '--default-scope 需要逗号分隔的相对路径或 *'))
  }
  const items = String(raw)
    .trim()
    .split(',')
    .map((item) => item.trim())
  return normalizedScopePaths(items)
}

function parseProtectedPathsFlag(raw: unknown): Result<readonly string[]> {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return err(
      makeError('SCHEMA_VIOLATION', '--protected-paths 需要逗号分隔的相对路径 glob 或 none'),
    )
  }
  const trimmed = raw.trim()
  if (trimmed === 'none') return ok([])
  const items = trimmed.split(',').map((item) => item.trim())
  return validateProtectedPaths(items)
}

function parseElevatedPathsFlag(raw: unknown): Result<readonly string[]> {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return err(
      makeError('SCHEMA_VIOLATION', '--elevated-paths 需要逗号分隔的相对路径 glob 或 none'),
    )
  }
  const trimmed = raw.trim()
  if (trimmed === 'none') return ok([])
  const items = trimmed.split(',').map((item) => item.trim())
  return validateElevatedPaths(items)
}

function resolveDefaultBranch(raw: string | number | boolean | undefined): Result<string> {
  if (raw === undefined) return ok('main')
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    return err(
      makeError(
        'CONFIG_INVALID',
        '--default-branch 需要一个非空分支名（只写标志等同于空白，不会静默回退 main）。',
      ),
    )
  }
  const trimmed = String(raw).trim()
  if (trimmed === '') {
    return err(makeError('CONFIG_INVALID', '--default-branch 不能为空白（不会静默回退 main）。'))
  }
  return ok(trimmed)
}

export async function registerRepoMain(argv: readonly string[]): Promise<void> {
  const { positionals, flags } = parseArgs(argv)
  if (flags.help === true) {
    console.log(`用法: keel register-repo <remoteUrl> [--default-branch <name>] [--local-path <dir>]
                          [--issue-label <name>] [--issue-writeback off|comment|comment_and_close]
                          [--issue-dependency-check on|off]
                          [--ingress-engine managed] [--route-package FILE]
                          [--default-scope PATH[,PATH]|*]
                          [--merge-method squash|merge|rebase]
                          [--delete-branch-on-merge true|false]
                          [--autonomy-preset conservative|high-autonomy [--owner OWNER --confirm] [--max-cost-usd <usd>] [--max-tokens <count>]]
                          [--protected-paths GLOB[,GLOB]|none]
                          [--max-auto-merge-files <0..1000>]
                          [--elevated-review off|on]
                          [--elevated-paths GLOB[,GLOB]|none]
                          [--elevated-review-profile <name>]
                          [--elevated-review-passes <1..5>]
                          [--commit-author 'Name <email>']
                          [--commit-message-template '{type}({scope}): {summary}']
                          [--commit-types feat,fix] [--commit-scopes control,fact]
                          [--commit-message-check '<header 正则>|hook']
                          [--merge-commit-title-template '{type}({scope}): {summary} (#{issue_number})']
                          [--merge-commit-title-max-length <20..200>]
                          [--merge-commit-body-template 'Closes #{issue_number}\n\nPR #{pr_number}']
                          [--verification-contract FILE]

按 remote_url 幂等注册 repo。remoteUrl 示例:
  https://github.com/owner/repo.git

选项:
  --default-branch <name>  基线分支(默认 main;空白值拒绝)
  --local-path <dir>       绑定已存在的本地 git 工作树；不传则保持 Keel 托管模式。
                           重复执行时不传该参数会保留原有绑定。
  --issue-label <name>     poller 扫描用的 Issue label(默认 keel)。
                           重复执行时不传该参数会保留原值。
  --issue-writeback <mode> Issue 回写：off / comment / comment_and_close（默认 off）。
                           重复执行时不传该参数会保留原值。
  --issue-dependency-check on|off
                           接单前检查 GitHub 原生 blocked_by 依赖（默认 on）。
                           重复执行时不传该参数会保留原值。
  --ingress-engine managed
                           poller 接入引擎（默认且仅支持 managed，需同时绑定 --local-path）。
                           重复执行时不传该参数会保留原值。
  --route-package FILE     managed ingress 用的 jstack route 包 JSON 文件（≤ 2MiB）；
                           未设置时运行期回退全局 KEEL_JSTACK_ROUTE_PACKAGE。重复执行不传保留原值。
  --default-scope PATH[,PATH]|*
                           managed ingress 的默认 scope_paths（逗号分隔相对路径或 *）；
                           未设置时默认全仓。重复执行时不传该参数会保留原值。
  --merge-method squash|merge|rebase
                           Zero-Touch Merge 的合并方式（默认 squash）。重复执行不传保留原值。
  --delete-branch-on-merge true|false
                           合并后是否删除远端 ai/* 分支（默认 true）。重复执行不传保留原值。
  --autonomy-preset conservative|high-autonomy
                           仓库风险自治预设（默认 conservative）；设为 high-autonomy 需同时传 --owner 与 --confirm，并将自动清空默认静态路径红线（除非显式传 --protected-paths）、设文件上限为 0，以及为已配 profile 开启敏感代码加强评审并发布高自治 DelegationPolicy。
  --max-cost-usd <usd>     高自治预算硬上限（美元，>=0）；未传时不设默认美元封顶。需配合 --autonomy-preset high-autonomy。
  --max-tokens <count>     高自治预算硬上限（token 总数，>=0 整数）；未传时不设默认 token 封顶。订阅席位可仅配此项。需配合 --autonomy-preset high-autonomy。
  --protected-paths GLOB[,GLOB]|none
                           自动合并红线路径（默认系统基线，none 表示显式清空路径红线）。重复执行不传保留原值。
  --max-auto-merge-files <0..1000>
                           自动合并文件数上限（默认 30，0 表示不限）。重复执行不传保留原值。
  --elevated-review off|on
                           仓库级「加审」档开关（默认 off）。重复执行不传保留原值。
  --elevated-paths GLOB[,GLOB]|none
                           加审触发路径（none 表示清空）。开启加审时须非空。重复执行不传保留原值。
  --elevated-review-profile <name>
                           加审使用的模型 profile 名。开启加审时必填。重复执行不传保留原值。
  --elevated-review-passes <1..5>
                           同一提交上的独立加审遍数（默认 1）。重复执行不传保留原值。
  --trusted-spec-authors LOGIN[,LOGIN]|none
                           允许在 Issue 评论区补充/变更需求的受信任 GitHub 用户名名单（none 清空，默认信任 OWNER/MEMBER/COLLABORATOR）。重复执行不传保留原值。
  --merge-commit-title-max-length <20..200>
                           合并提交标题字符数上限（默认 100，支持 20–200）。重复执行不传保留原值。
  --verification-contract FILE  管理员审核的项目验证 JSON。省略时保留原值。`)
    return
  }
  const remoteUrl = positionals[0]
  if (remoteUrl === undefined) {
    console.error('register-repo: 缺少 remoteUrl')
    process.exitCode = 1
    return
  }
  const defaultBranchFlag = resolveDefaultBranch(flags['default-branch'])
  if (!defaultBranchFlag.ok) {
    console.error(`register-repo: ${defaultBranchFlag.error.detail}`)
    process.exitCode = 1
    return
  }
  const defaultBranch = defaultBranchFlag.value
  const verificationFlag = flags['verification-contract']
  let verificationJson: string | undefined
  if (verificationFlag !== undefined) {
    if (typeof verificationFlag !== 'string' || verificationFlag.trim() === '') {
      console.error('register-repo: --verification-contract 需要 JSON 文件路径')
      process.exitCode = 1
      return
    }
    const contract = await readVerificationContract(verificationFlag)
    if (!contract.ok) {
      console.error(`register-repo: ${contract.error.detail}`)
      process.exitCode = 1
      return
    }
    verificationJson = JSON.stringify(contract.value)
  }
  const issueWriteback = flags['issue-writeback']
  if (
    issueWriteback !== undefined &&
    !['off', 'comment', 'comment_and_close'].includes(String(issueWriteback))
  ) {
    console.error('register-repo: --issue-writeback 只接受 off / comment / comment_and_close')
    process.exitCode = 1
    return
  }
  const rawDependencyCheck = flags['issue-dependency-check']
  let issueDependencyCheck: 'on' | 'off' | undefined
  if (rawDependencyCheck !== undefined) {
    if (rawDependencyCheck !== 'on' && rawDependencyCheck !== 'off') {
      console.error('register-repo: --issue-dependency-check 只接受 on / off')
      process.exitCode = 1
      return
    }
    issueDependencyCheck = rawDependencyCheck
  }
  const rawIngressEngine = flags['ingress-engine']
  let ingressEngine: 'managed' | undefined
  if (rawIngressEngine !== undefined) {
    if (rawIngressEngine !== 'managed') {
      console.error('register-repo: legacy-v01 引擎已移除，--ingress-engine 只接受 managed')
      process.exitCode = 1
      return
    }
    ingressEngine = 'managed'
  }
  let routePackagePath: string | undefined
  if (flags['route-package'] !== undefined) {
    const resolved = await readRoutePackagePath(flags['route-package'])
    if (!resolved.ok) {
      console.error(`register-repo: ${resolved.error.detail}`)
      process.exitCode = 1
      return
    }
    routePackagePath = resolved.value
  }
  let defaultScopePaths: readonly string[] | undefined
  if (flags['default-scope'] !== undefined) {
    const scopes = parseDefaultScope(flags['default-scope'])
    if (!scopes.ok) {
      console.error(`register-repo: ${scopes.error.detail}`)
      process.exitCode = 1
      return
    }
    defaultScopePaths = scopes.value
  }
  const defaultScopeJson =
    defaultScopePaths === undefined ? undefined : JSON.stringify(defaultScopePaths)
  let mergeMethod: MergeMethod | undefined
  if (flags['merge-method'] !== undefined) {
    const validated = validateMergeMethod(flags['merge-method'])
    if (!validated.ok) {
      console.error(`register-repo: ${validated.error.detail}`)
      process.exitCode = 1
      return
    }
    mergeMethod = validated.value
  }
  let deleteBranchOnMerge: boolean | undefined
  if (flags['delete-branch-on-merge'] !== undefined) {
    const rawDelete = flags['delete-branch-on-merge']
    if (rawDelete !== 'true' && rawDelete !== 'false') {
      console.error('register-repo: --delete-branch-on-merge 只接受 true / false')
      process.exitCode = 1
      return
    }
    deleteBranchOnMerge = rawDelete === 'true'
  }
  let autonomyPreset: AutonomyPreset | undefined
  let autonomyOwner: string | undefined
  if (flags['autonomy-preset'] !== undefined) {
    const validated = parseAutonomyPreset(flags['autonomy-preset'])
    if (!validated.ok) {
      console.error(`register-repo: ${validated.error.detail}`)
      process.exitCode = 1
      return
    }
    autonomyPreset = validated.value
    if (autonomyPreset === 'high_autonomy') {
      const rawOwner = flags.owner
      if (typeof rawOwner !== 'string' || rawOwner.trim() === '' || rawOwner.trim().length > 200) {
        console.error(
          'register-repo: --autonomy-preset high-autonomy 需要显式指定非空 --owner OWNER（1..200 字符）',
        )
        process.exitCode = 1
        return
      }
      if (flags.confirm !== true) {
        console.error('register-repo: --autonomy-preset high-autonomy 需要显式 --confirm')
        process.exitCode = 1
        return
      }
      autonomyOwner = rawOwner.trim()
    }
  }
  let autonomyMaxCostUsd: number | undefined
  if (flags['max-cost-usd'] !== undefined) {
    const raw = flags['max-cost-usd']
    const val =
      typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && raw.trim() !== ''
          ? Number(raw.trim())
          : Number.NaN
    if (!Number.isFinite(val) || val < 0) {
      console.error('register-repo: --max-cost-usd 必须是非负有限数字')
      process.exitCode = 1
      return
    }
    autonomyMaxCostUsd = val
  }
  let autonomyMaxTokens: number | undefined
  if (flags['max-tokens'] !== undefined) {
    const raw = flags['max-tokens']
    const val =
      typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && raw.trim() !== ''
          ? Number(raw.trim())
          : Number.NaN
    if (!Number.isSafeInteger(val) || val < 0) {
      console.error('register-repo: --max-tokens 必须是非负整数')
      process.exitCode = 1
      return
    }
    autonomyMaxTokens = val
  }
  if (
    (autonomyMaxCostUsd !== undefined || autonomyMaxTokens !== undefined) &&
    autonomyPreset !== 'high_autonomy'
  ) {
    console.error(
      'register-repo: --max-cost-usd / --max-tokens 需要配合 --autonomy-preset high-autonomy 使用',
    )
    process.exitCode = 1
    return
  }
  let protectedPaths: readonly string[] | undefined
  if (flags['protected-paths'] !== undefined) {
    const validated = parseProtectedPathsFlag(flags['protected-paths'])
    if (!validated.ok) {
      console.error(`register-repo: ${validated.error.detail}`)
      process.exitCode = 1
      return
    }
    protectedPaths = validated.value
  }
  let maxAutoMergeFiles: number | undefined
  if (flags['max-auto-merge-files'] !== undefined) {
    const validated = validateMaxAutoMergeFiles(flags['max-auto-merge-files'])
    if (!validated.ok) {
      console.error(`register-repo: ${validated.error.detail}`)
      process.exitCode = 1
      return
    }
    maxAutoMergeFiles = validated.value
  }
  let elevatedReview: ElevatedReviewMode | undefined
  if (flags['elevated-review'] !== undefined) {
    const validated = validateElevatedReviewMode(flags['elevated-review'])
    if (!validated.ok) {
      console.error(`register-repo: ${validated.error.detail}`)
      process.exitCode = 1
      return
    }
    elevatedReview = validated.value
  }
  let elevatedPaths: readonly string[] | undefined
  if (flags['elevated-paths'] !== undefined) {
    const validated = parseElevatedPathsFlag(flags['elevated-paths'])
    if (!validated.ok) {
      console.error(`register-repo: ${validated.error.detail}`)
      process.exitCode = 1
      return
    }
    elevatedPaths = validated.value
  }
  let elevatedReviewProfile: string | undefined
  if (flags['elevated-review-profile'] !== undefined) {
    const rawProfile =
      typeof flags['elevated-review-profile'] === 'number'
        ? argv[argv.lastIndexOf('--elevated-review-profile') + 1]
        : flags['elevated-review-profile']
    const validated = validateElevatedReviewProfile(rawProfile)
    if (!validated.ok) {
      console.error(`register-repo: ${validated.error.detail}`)
      process.exitCode = 1
      return
    }
    elevatedReviewProfile = validated.value
  }
  let elevatedReviewPasses: number | undefined
  if (flags['elevated-review-passes'] !== undefined) {
    const validated = validateElevatedReviewPasses(flags['elevated-review-passes'])
    if (!validated.ok) {
      console.error(`register-repo: ${validated.error.detail}`)
      process.exitCode = 1
      return
    }
    elevatedReviewPasses = validated.value
  }
  let trustedSpecAuthors: readonly string[] | undefined
  if (flags['trusted-spec-authors'] !== undefined) {
    const validated = parseTrustedSpecAuthorsFlag(flags['trusted-spec-authors'])
    if (!validated.ok) {
      console.error(`register-repo: ${validated.error.detail}`)
      process.exitCode = 1
      return
    }
    trustedSpecAuthors = validated.value
  }
  const commitFlags: Record<string, unknown> = {}
  for (const column of COMMIT_POLICY_COLUMNS) {
    const flag = column.replace(/_/g, '-')
    // 通用解析器会把 001 / 1e3 等正则转成数字；文本配置必须保留原始 argv。
    const raw =
      typeof flags[flag] === 'number' ? argv[argv.lastIndexOf(`--${flag}`) + 1] : flags[flag]
    if (raw === undefined) continue
    if (column === 'merge_commit_title_max_length') {
      if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
        console.error(`register-repo: --${flag} 必须是 20–200 的整数`)
        process.exitCode = 1
        return
      }
      const parsedMax = Number(raw.trim())
      if (!Number.isInteger(parsedMax) || parsedMax < 20 || parsedMax > 200) {
        console.error(`register-repo: --${flag} 必须是 20–200 的整数`)
        process.exitCode = 1
        return
      }
      commitFlags[column] = parsedMax
      continue
    }
    if (typeof raw !== 'string' || raw.trim() === '') {
      console.error(`register-repo: --${flag} 需要非空字符串`)
      process.exitCode = 1
      return
    }
    commitFlags[column] =
      column === 'commit_types' || column === 'commit_scopes'
        ? raw.split(',').map((value) => value.trim())
        : raw
  }
  const localPathFlag = typeof flags['local-path'] === 'string' ? flags['local-path'] : undefined

  // 空白 label 会让 poller 列出该仓库全部 open issue，跨过 label 闸门。
  // 在写库前拒绝，不依赖数据库约束报错（那里的错误信息对用户不可操作）。
  let issueLabel: string | undefined
  const rawIssueLabel = flags['issue-label']
  if (rawIssueLabel !== undefined) {
    // 纯数字 label（如 2024）会被 argv 解析成 number，仍是合法名称
    if (typeof rawIssueLabel !== 'string' && typeof rawIssueLabel !== 'number') {
      console.error('register-repo: --issue-label 需要一个非空 label 名称')
      process.exitCode = 1
      return
    }
    issueLabel = String(rawIssueLabel).trim()
    if (issueLabel === '') {
      console.error('register-repo: --issue-label 不能为空白')
      process.exitCode = 1
      return
    }
  }

  // 目录校验在事务外完成；提交配置须在锁定存量值、合并参数后且写入前校验。
  let canonicalPath: string | undefined
  if (localPathFlag !== undefined) {
    const validated = await validateAttachedDir(localPathFlag, remoteUrl)
    if (!validated.ok) {
      console.error(`register-repo: ${validated.error.detail}`)
      process.exitCode = 1
      return
    }
    canonicalPath = validated.value.path
  }

  const normalized = normalizeRemoteUrl(remoteUrl)
  /** UPDATE 撞唯一索引时用它告诉用户「当前是哪个 repo 去抢的」 */
  let updatingRepoId: string | undefined

  try {
    const outcome = await asOwnerTx(async (c) => {
      const existing = await c.query<
        {
          id: string
          local_path: string | null
          issue_label: string
          issue_dependency_check: 'on' | 'off'
          ingress_engine: 'legacy' | 'managed'
          route_package_path: string | null
          default_scope_paths: readonly string[] | null
          autonomy_preset: AutonomyPreset
          merge_method: MergeMethod
          delete_branch_on_merge: boolean
          protected_paths: readonly string[] | null
          max_auto_merge_files: number
          elevated_review: ElevatedReviewMode
          elevated_paths: readonly string[] | null
          elevated_review_profile: string | null
          elevated_review_passes: number
          trusted_spec_authors: readonly string[]
        } & Record<string, unknown>
      >(
        `SELECT id, local_path, issue_label, issue_dependency_check,
           ingress_engine, route_package_path, default_scope_paths, autonomy_preset,
           merge_method, delete_branch_on_merge, protected_paths, max_auto_merge_files,
           elevated_review, elevated_paths, elevated_review_profile, elevated_review_passes,
           trusted_spec_authors, ${COMMIT_POLICY_COLUMNS.join(', ')} FROM repo
         WHERE regexp_replace(regexp_replace(remote_url, '/+$', ''), '\\.git$', '', 'i') = $1
         FOR UPDATE`,
        [normalized],
      )
      const row = existing.rows[0]
      const targetAutonomyPreset = autonomyPreset ?? row?.autonomy_preset ?? DEFAULT_AUTONOMY_PRESET
      const resolvedGovernance = resolveHighAutonomySensitiveGovernance({
        targetAutonomyPreset,
        prevProtectedPaths: row?.protected_paths ?? null,
        prevElevatedMode: row?.elevated_review ?? null,
        prevElevatedPaths: row?.elevated_paths ?? null,
        prevElevatedProfile: row?.elevated_review_profile ?? null,
        explicitProtectedPaths: protectedPaths,
        explicitElevatedMode: elevatedReview,
        explicitElevatedPaths: elevatedPaths,
        explicitElevatedProfile: elevatedReviewProfile,
        effectivePasses:
          elevatedReviewPasses ?? row?.elevated_review_passes ?? DEFAULT_ELEVATED_REVIEW_PASSES,
      })
      if (!resolvedGovernance.ok) {
        console.error(`register-repo: ${resolvedGovernance.error.detail}`)
        process.exitCode = 1
        return null
      }
      const elevatedPolicy = resolvedGovernance.value.elevatedPolicy
      const elevatedPathsJson =
        elevatedPolicy.paths === null ? null : JSON.stringify(elevatedPolicy.paths)
      const resolvedProtectedPathsJson =
        resolvedGovernance.value.protectedPaths === null
          ? null
          : JSON.stringify(resolvedGovernance.value.protectedPaths)
      const storedPolicy = commitPolicyFromRow(row ?? {})
      const commitPolicy = storedPolicy.ok
        ? validateCommitPolicy({ ...storedPolicy.value, ...commitFlags })
        : storedPolicy
      if (!commitPolicy.ok) {
        console.error(`register-repo: ${commitPolicy.error.detail}`)
        process.exitCode = 1
        return null
      }
      const commitValues = COMMIT_POLICY_COLUMNS.map((column) => commitPolicy.value[column] ?? null)

      if (row === undefined) {
        const id = randomUUID()
        const finalEngine = ingressEngine ?? 'managed'
        const trustedAuthorsJson = JSON.stringify(trustedSpecAuthors ?? [])
        const insertMaxAutoMergeFiles =
          maxAutoMergeFiles ??
          (targetAutonomyPreset === 'high_autonomy' ? 0 : DEFAULT_MAX_AUTO_MERGE_FILES)
        const insertCommitPlaceholders = COMMIT_POLICY_COLUMNS.map(
          (_, index) => `$${22 + index}`,
        ).join(', ')
        await c.query(
          `INSERT INTO repo (id, provider, remote_url, default_branch, local_path, issue_label, issue_writeback,
             issue_dependency_check, ingress_engine, route_package_path, default_scope_paths, verification_contract,
             merge_method, delete_branch_on_merge, protected_paths, max_auto_merge_files,
             elevated_review, elevated_paths, elevated_review_profile, elevated_review_passes, trusted_spec_authors,
             autonomy_preset,
             ${COMMIT_POLICY_COLUMNS.join(', ')})
           VALUES ($1, 'github', $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12, $13, $14::jsonb, $15, $16, $17::jsonb, $18, $19, $20::jsonb, $21, ${insertCommitPlaceholders})`,
          [
            id,
            remoteUrl,
            defaultBranch,
            canonicalPath ?? null,
            issueLabel ?? 'keel',
            issueWriteback ?? 'off',
            issueDependencyCheck ?? 'on',
            finalEngine,
            routePackagePath ?? null,
            defaultScopeJson ?? null,
            verificationJson ?? null,
            mergeMethod ?? DEFAULT_MERGE_METHOD,
            deleteBranchOnMerge ?? DEFAULT_DELETE_BRANCH_ON_MERGE,
            resolvedProtectedPathsJson,
            insertMaxAutoMergeFiles,
            elevatedPolicy.mode,
            elevatedPathsJson,
            elevatedPolicy.profile,
            elevatedPolicy.passes,
            trustedAuthorsJson,
            targetAutonomyPreset,
            ...commitValues,
          ],
        )
        return {
          id,
          ingressEngine: finalEngine,
          localPath: canonicalPath ?? null,
          elevatedMode: elevatedPolicy.mode,
          elevatedProfile: elevatedPolicy.profile,
          governanceWarning: resolvedGovernance.value.warning,
        }
      }

      // 每个 flag 独立判断「不传即保留 / 传了且不同才写」：
      // 只改 label 的调用不能被 local_path 的缺省值顺带覆盖，反之亦然。
      const effectiveUpdateMaxAutoMergeFiles =
        maxAutoMergeFiles ??
        (autonomyPreset === 'high_autonomy' && row.autonomy_preset !== 'high_autonomy'
          ? 0
          : undefined)
      const nextPath = canonicalPath !== undefined && row.local_path !== canonicalPath
      const nextLabel = issueLabel !== undefined && row.issue_label !== issueLabel
      const nextDependencyCheck =
        issueDependencyCheck !== undefined && row.issue_dependency_check !== issueDependencyCheck
      const autoUpgradeManagedEngine =
        ingressEngine === undefined && row.ingress_engine === 'legacy'
      const resolvedUpdateEngine =
        ingressEngine ?? (autoUpgradeManagedEngine ? 'managed' : undefined)
      const nextEngine =
        resolvedUpdateEngine !== undefined && row.ingress_engine !== resolvedUpdateEngine
      const nextRoutePackage =
        routePackagePath !== undefined && row.route_package_path !== routePackagePath
      const nextDefaultScope =
        defaultScopeJson !== undefined &&
        JSON.stringify(row.default_scope_paths) !== defaultScopeJson
      const nextAutonomyPreset =
        autonomyPreset !== undefined && row.autonomy_preset !== autonomyPreset
      const nextMergeMethod = mergeMethod !== undefined && row.merge_method !== mergeMethod
      const nextDeleteBranch =
        deleteBranchOnMerge !== undefined && row.delete_branch_on_merge !== deleteBranchOnMerge
      const nextProtectedPaths =
        JSON.stringify(row.protected_paths) !==
        JSON.stringify(resolvedGovernance.value.protectedPaths)
      const nextMaxAutoMergeFiles =
        effectiveUpdateMaxAutoMergeFiles !== undefined &&
        row.max_auto_merge_files !== effectiveUpdateMaxAutoMergeFiles
      const nextElevatedReview = row.elevated_review !== elevatedPolicy.mode
      const nextElevatedPaths =
        JSON.stringify(row.elevated_paths) !== JSON.stringify(elevatedPolicy.paths)
      const nextElevatedProfile = row.elevated_review_profile !== elevatedPolicy.profile
      const nextElevatedPasses =
        elevatedReviewPasses !== undefined && row.elevated_review_passes !== elevatedReviewPasses
      const nextTrustedSpecAuthors =
        trustedSpecAuthors !== undefined &&
        JSON.stringify(row.trusted_spec_authors ?? []) !== JSON.stringify(trustedSpecAuthors)
      const nextCommitPolicy = Object.keys(commitFlags).length > 0
      const finalEngine = resolvedUpdateEngine ?? row.ingress_engine
      const finalLocalPath = canonicalPath ?? row.local_path
      if (
        !nextPath &&
        !nextLabel &&
        !nextDependencyCheck &&
        !nextEngine &&
        !nextRoutePackage &&
        !nextDefaultScope &&
        !nextAutonomyPreset &&
        !nextMergeMethod &&
        !nextDeleteBranch &&
        !nextProtectedPaths &&
        !nextMaxAutoMergeFiles &&
        !nextElevatedReview &&
        !nextElevatedPaths &&
        !nextElevatedProfile &&
        !nextElevatedPasses &&
        !nextTrustedSpecAuthors &&
        issueWriteback === undefined &&
        !nextCommitPolicy &&
        verificationJson === undefined
      )
        return {
          id: row.id,
          ingressEngine: finalEngine,
          localPath: finalLocalPath,
          elevatedMode: elevatedPolicy.mode,
          elevatedProfile: elevatedPolicy.profile,
          autoUpgradedEngine: false,
          governanceWarning: resolvedGovernance.value.warning,
        }

      updatingRepoId = row.id
      if (nextPath) {
        await c.query(`UPDATE repo SET local_path = $1 WHERE id = $2`, [canonicalPath, row.id])
      }
      if (nextLabel) {
        await c.query(`UPDATE repo SET issue_label = $1 WHERE id = $2`, [issueLabel, row.id])
      }
      if (nextDependencyCheck) {
        await c.query('UPDATE repo SET issue_dependency_check=$1 WHERE id=$2', [
          issueDependencyCheck,
          row.id,
        ])
      }
      if (nextEngine) {
        await c.query('UPDATE repo SET ingress_engine=$1 WHERE id=$2', [
          resolvedUpdateEngine,
          row.id,
        ])
      }
      if (nextRoutePackage) {
        await c.query('UPDATE repo SET route_package_path=$1 WHERE id=$2', [
          routePackagePath,
          row.id,
        ])
      }
      if (nextDefaultScope) {
        await c.query('UPDATE repo SET default_scope_paths=$1::jsonb WHERE id=$2', [
          defaultScopeJson,
          row.id,
        ])
      }
      if (nextAutonomyPreset) {
        await c.query('UPDATE repo SET autonomy_preset=$1 WHERE id=$2', [autonomyPreset, row.id])
      }
      if (nextMergeMethod) {
        await c.query('UPDATE repo SET merge_method=$1 WHERE id=$2', [mergeMethod, row.id])
      }
      if (nextDeleteBranch) {
        await c.query('UPDATE repo SET delete_branch_on_merge=$1 WHERE id=$2', [
          deleteBranchOnMerge,
          row.id,
        ])
      }
      if (nextProtectedPaths) {
        await c.query('UPDATE repo SET protected_paths=$1::jsonb WHERE id=$2', [
          resolvedProtectedPathsJson,
          row.id,
        ])
      }
      if (nextMaxAutoMergeFiles) {
        await c.query('UPDATE repo SET max_auto_merge_files=$1 WHERE id=$2', [
          effectiveUpdateMaxAutoMergeFiles,
          row.id,
        ])
      }
      if (nextElevatedReview || nextElevatedPaths || nextElevatedProfile || nextElevatedPasses) {
        await c.query(
          `UPDATE repo
           SET elevated_review=$1,
               elevated_paths=$2::jsonb,
               elevated_review_profile=$3,
               elevated_review_passes=$4
           WHERE id=$5`,
          [
            elevatedPolicy.mode,
            elevatedPathsJson,
            elevatedPolicy.profile,
            elevatedPolicy.passes,
            row.id,
          ],
        )
      }
      if (nextTrustedSpecAuthors) {
        await c.query('UPDATE repo SET trusted_spec_authors=$1::jsonb WHERE id=$2', [
          JSON.stringify(trustedSpecAuthors),
          row.id,
        ])
      }
      if (issueWriteback !== undefined) {
        await c.query('UPDATE repo SET issue_writeback=$1 WHERE id=$2', [issueWriteback, row.id])
      }
      if (verificationJson !== undefined) {
        await c.query('UPDATE repo SET verification_contract=$1::jsonb WHERE id=$2', [
          verificationJson,
          row.id,
        ])
      }
      if (nextCommitPolicy) {
        await c.query(
          `UPDATE repo SET ${COMMIT_POLICY_COLUMNS.map((column, i) => `${column}=$${i + 1}`).join(', ')} WHERE id=$${COMMIT_POLICY_COLUMNS.length + 1}`,
          [...commitValues, row.id],
        )
      }
      return {
        id: row.id,
        ingressEngine: finalEngine,
        localPath: finalLocalPath,
        elevatedMode: elevatedPolicy.mode,
        elevatedProfile: elevatedPolicy.profile,
        autoUpgradedEngine: autoUpgradeManagedEngine,
        governanceWarning: resolvedGovernance.value.warning,
      }
    })

    if (outcome === null) return
    console.log(`repoId: ${outcome.id}`)
    if (canonicalPath !== undefined) console.log(`localPath: ${canonicalPath}`)
    if (issueLabel !== undefined) console.log(`issueLabel: ${issueLabel}`)
    if (issueDependencyCheck !== undefined) {
      console.log(`issueDependencyCheck: ${issueDependencyCheck}`)
    }
    if (
      ingressEngine !== undefined ||
      ('autoUpgradedEngine' in outcome && outcome.autoUpgradedEngine)
    ) {
      console.log(`ingressEngine: ${outcome.ingressEngine}`)
    }
    if (routePackagePath !== undefined) console.log(`routePackagePath: ${routePackagePath}`)
    if (autonomyPreset !== undefined) console.log(`autonomyPreset: ${autonomyPreset}`)
    if (defaultScopePaths !== undefined) {
      console.log(`defaultScopePaths: ${defaultScopePaths.join(',')}`)
    }
    if (autonomyPreset === 'high_autonomy' && autonomyOwner !== undefined) {
      const published = await publishHighAutonomyPolicy({
        projectId: outcome.id,
        owner: autonomyOwner,
        now: new Date().toISOString(),
        ...(autonomyMaxCostUsd === undefined ? {} : { maxCostUsd: autonomyMaxCostUsd }),
        ...(autonomyMaxTokens === undefined ? {} : { maxTokens: autonomyMaxTokens }),
      })
      if (!published.ok) {
        console.error(`register-repo: ${published.error.detail}`)
        process.exitCode = 1
        return
      }
      console.log(`autonomyPolicy: ${published.value.id} (v${published.value.version})`)
    }
    if (trustedSpecAuthors !== undefined) {
      console.log(
        `trustedSpecAuthors: ${trustedSpecAuthors.length === 0 ? 'none' : trustedSpecAuthors.join(',')}`,
      )
    }
    if (outcome.governanceWarning !== null) {
      console.warn(`register-repo: 警告：${outcome.governanceWarning}`)
    }
    if (outcome.ingressEngine === 'managed' && outcome.localPath === null) {
      console.warn(
        'register-repo: 警告：--ingress-engine managed 依赖已绑定的 --local-path，未绑定时 poller 将跳过该仓库并记录 repo_error',
      )
    }
    if (
      outcome.elevatedMode === 'on' &&
      outcome.elevatedProfile !== null &&
      process.env.KEEL_MODEL_PROFILES_FILE?.trim()
    ) {
      const routing = loadModelRoutingSettings(process.env)
      if (!routing.ok) {
        console.warn(
          `register-repo: 警告：加审模型配置校验失败（${routing.error.detail}），运行时命中加审路径将降级为 WAITING_HUMAN`,
        )
      } else {
        const reviewHarness = resolveReviewHarnessForEnv('omp', process.env)
        const resolved = resolveElevatedReviewRoute({
          harness: reviewHarness,
          profile: outcome.elevatedProfile,
          routing: routing.value,
        })
        if (!resolved.ok) {
          console.warn(
            `register-repo: 警告：elevated_review_profile=${outcome.elevatedProfile} 在当前 KEEL_MODEL_PROFILES_FILE（harness=${reviewHarness}）下不可用：${resolved.error.detail}；运行时命中加审路径将降级为 WAITING_HUMAN`,
          )
        }
      }
    }
    const readiness = await collectAutonomyReadiness({ repoId: outcome.id }).catch(() => null)
    const repoReadiness = readiness?.repos[0]
    if (repoReadiness !== undefined) {
      console.log(
        `readiness: ${repoReadiness.status} (git=${readiness?.git_capability.preferredMethod ?? 'unknown'})`,
      )
      for (const finding of repoReadiness.findings) {
        if (finding.severity === 'ready') continue
        console.log(
          `  [${finding.severity}] ${finding.code}: ${finding.fact} -> ${finding.remediation}`,
        )
      }
    }
  } catch (e) {
    if (pgCode(e) === PG_UNIQUE_VIOLATION && canonicalPath !== undefined) {
      const occupant = await findOccupant(canonicalPath)
      console.error(
        `register-repo: ${
          workspaceError('local_path_taken', {
            path: canonicalPath,
            repo: updatingRepoId ?? '(new)',
            occupied_by: occupant ?? '(unknown)',
          }).detail
        }`,
      )
      process.exitCode = 1
      return
    }
    throw e
  }
}

/** 冲突后反查占用者：唯一索引只告诉我们「撞了」，用户需要知道撞的是谁 */
async function findOccupant(localPath: string): Promise<string | undefined> {
  const rows = await asOwner((c) =>
    c.query<{ id: string }>(`SELECT id FROM repo WHERE local_path = $1`, [localPath]),
  )
  return rows.rows[0]?.id
}

function pgCode(e: unknown): string | undefined {
  return typeof e === 'object' && e !== null && 'code' in e
    ? String((e as { code: unknown }).code)
    : undefined
}
