/**
 * keel register-repo —— 按 remote_url 幂等注册 repo，可绑定本地项目目录。
 *
 * repo 是只读实体：`keel_control` 与 `keel_execution` 对它均无写权限，
 * 仓库注册属于管理员操作。所以本命令刻意以属主身份写入 ——
 * 这不是绕过 asRole 纪律，而是矩阵里没有对应运行角色。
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

import { execFileSync } from 'node:child_process'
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
import {
  MAX_CHECK_TIMEOUT_MS,
  MAX_GIT_REMOTE_TIMEOUT_MS,
  MIN_CHECK_TIMEOUT_MS,
  MIN_GIT_REMOTE_TIMEOUT_MS,
} from '../shared/managed-limits.js'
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

const REGISTER_REPO_ALLOWED_FLAGS = new Set([
  'help',
  'default-branch',
  'local-path',
  'issue-label',
  'issue-writeback',
  'issue-dependency-check',
  'deliverable-path-gate',
  'route-package',
  'clear-route-package',
  'default-scope',
  'merge-method',
  'delete-branch-on-merge',
  'autonomy-preset',
  'owner',
  'confirm',
  'max-cost-usd',
  'max-tokens',
  'protected-paths',
  'max-auto-merge-files',
  'check-timeout-ms',
  'check-timeout-minutes',
  'clear-check-timeout',
  'git-timeout-ms',
  'git-timeout-seconds',
  'git-timeout-minutes',
  'clear-git-timeout',
  'elevated-review',
  'elevated-paths',
  'elevated-review-profile',
  'elevated-review-passes',
  'trusted-spec-authors',
  'verification-contract',
  ...COMMIT_POLICY_COLUMNS.map((c) => c.replace(/_/g, '-')),
])

export interface RegisterRepoDeps {
  readonly detectLocalGitRepo?: (dir?: string) => {
    readonly remoteUrl: string
    readonly localPath: string
    readonly defaultBranch: string | null
  } | null
}

const SENSITIVE_URL_PARAM_RE = /(?:token|pass|password|secret|auth|key|credential)/i

/** 拒绝含 HTTP(S) 内嵌用户名/密码或凭据查询参数的远端地址，防止凭据落库并暴露给控制台。 */
export function validateRemoteUrlNoCredentials(remoteUrl: string): Result<string> {
  const trimmed = remoteUrl.trim()
  if (!/^https?:\/\//i.test(trimmed)) return ok(trimmed)
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return err(makeError('CONFIG_INVALID', 'remoteUrl 不是合法的 HTTP(S) URL，请检查仓库地址格式'))
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return err(
      makeError(
        'CONFIG_INVALID',
        'remoteUrl 不能包含内嵌用户名、密码或个人访问令牌（请改用 gh auth / Git 凭据管理器或 SSH 地址）',
      ),
    )
  }
  for (const [k] of parsed.searchParams.entries()) {
    if (SENSITIVE_URL_PARAM_RE.test(k)) {
      return err(
        makeError(
          'CONFIG_INVALID',
          'remoteUrl 查询参数不能携带凭据或令牌（请改用 gh auth / Git 凭据管理器）',
        ),
      )
    }
  }
  if (parsed.hash && SENSITIVE_URL_PARAM_RE.test(parsed.hash)) {
    return err(
      makeError('CONFIG_INVALID', 'remoteUrl 不能包含凭据片段（请使用不含凭据的仓库地址）'),
    )
  }
  return ok(trimmed)
}

function defaultDetectLocalGitRepo(targetDir?: string): {
  readonly remoteUrl: string
  readonly localPath: string
  readonly defaultBranch: string | null
} | null {
  try {
    const dirArgs = targetDir ? ['-C', targetDir] : []
    const localPath = execFileSync('git', [...dirArgs, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (!localPath) return null
    const remoteUrl = execFileSync('git', ['-C', localPath, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (!remoteUrl) return null
    let defaultBranch: string | null = null
    try {
      const ref = execFileSync(
        'git',
        ['-C', localPath, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
      ).trim()
      if (ref.startsWith('origin/')) defaultBranch = ref.slice('origin/'.length)
    } catch {
      // 未配置 origin/HEAD 时回退 main
    }
    return { remoteUrl, localPath, defaultBranch }
  } catch {
    return null
  }
}

function resolveDefaultBranch(
  raw: string | number | boolean | undefined,
  fallback = 'main',
): Result<string> {
  if (raw === undefined) return ok(fallback)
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

export async function registerRepoMain(
  argv: readonly string[],
  deps: RegisterRepoDeps = {},
): Promise<void> {
  let parsedArgs: ReturnType<typeof parseArgs>
  try {
    parsedArgs = parseArgs(argv, {
      booleanFlags: ['confirm', 'clear-route-package', 'clear-check-timeout', 'clear-git-timeout'],
    })
  } catch (error) {
    console.error(`register-repo: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
    return
  }
  const { positionals, flags, rawFlags } = parsedArgs
  if (flags.help === true) {
    console.log(`用法: keel register-repo [<remoteUrl>] [--default-branch <name>] [--local-path <dir>]
                          [--issue-label <name>] [--issue-writeback off|comment|comment_and_close]
                          [--issue-dependency-check on|off]
                          [--deliverable-path-gate strict|escalate_human|off]
                          [--route-package FILE | --clear-route-package]
                          [--default-scope PATH[,PATH]|*]
                          [--merge-method squash|merge|rebase]
                          [--delete-branch-on-merge true|false]
                          [--autonomy-preset conservative|high-autonomy [--owner OWNER --confirm] [--max-cost-usd <usd>] [--max-tokens <count>]]
                          [--protected-paths GLOB[,GLOB]|none]
                          [--max-auto-merge-files <0..1000>]
                          [--check-timeout-ms <60000..21600000>|--check-timeout-minutes <1..360>|--clear-check-timeout]
                          [--git-timeout-ms <10000..3600000>|--git-timeout-seconds <10..3600>|--git-timeout-minutes <1..60>|--clear-git-timeout]
                          [--elevated-review off|on]
                          [--elevated-paths GLOB[,GLOB]|none]
                          [--elevated-review-profile <name>]
                          [--elevated-review-passes <1..5>]
                          [--trusted-spec-authors LOGIN[,LOGIN]|none]
                          [--commit-author 'Name <email>']
                          [--commit-message-template '{type}({scope}): {summary}']
                          [--commit-types feat,fix] [--commit-scopes control,fact]
                          [--commit-message-check '<header 正则>|hook']
                          [--merge-commit-title-template '{type}({scope}): {summary} (#{issue_number})']
                          [--merge-commit-title-max-length <20..200>]
                          [--merge-commit-body-template 'Closes #{issue_number}\n\nPR #{pr_number}']
                          [--verification-contract FILE]

按 remote_url 幂等注册或更新仓库配置。在本地 Git 仓库目录内可直接运行 keel register-repo，
系统会自动推断 origin 远端地址、本地目录与默认分支。

基础选项:
  --default-branch <name>  基线分支（默认自动推断 origin/HEAD，否则 main；重复执行传值会更新）
  --local-path <dir>       绑定已存在的本地 Git 目录（managed 接单必需；重复执行不传保留原值）
  --issue-label <name>     自动接单扫描用的 Issue label（默认 keel；重复执行不传保留原值）
  --issue-writeback <mode> Issue 进度回写：off / comment / comment_and_close（默认 off）
  --issue-dependency-check on|off
                           接单前检查 GitHub 原生 blocked_by 依赖（默认 on）
  --deliverable-path-gate strict|escalate_human|off
                           根验收缺失交付文件门禁（默认 strict；escalate_human 直接转人工；off 关闭；始终禁止提交 .gitignore 新增文件）
  --route-package FILE     外部路线包 JSON 文件（≤ 2MiB，protocol_version 2.x）；未设置时优先使用 KEEL_JSTACK_ROUTE_PACKAGE，再回退内置默认包（pr_ready）
  --clear-route-package    清空仓库级 route_package_path，恢复回退至环境变量或内置默认包
  --default-scope PATH[,PATH]|*
                           默认允许修改路径（逗号分隔相对路径或 *，未设置时默认全仓）
  --verification-contract FILE  管理员审核的项目验证 JSON（省略保留原值）

合并与安全策略（进阶）:
  --merge-method squash|merge|rebase
                           自动合并方式（默认 squash）
  --delete-branch-on-merge true|false
                           合并后是否删除远端 ai/* 分支（默认 true）
  --autonomy-preset conservative|high-autonomy
                           仓库风险自治预设（默认 conservative）；high-autonomy 需同时传 --owner 与 --confirm，
                           会自动发布高自治委托策略、清空默认静态红线路径（除非显式传 --protected-paths）、
                           将自动合并文件上限放宽为 0（不限），并为已配加审 profile 开启敏感代码加强评审
  --max-cost-usd <usd>     高自治单任务美元上限（>=0，需配合 high-autonomy）
  --max-tokens <count>     高自治单任务 token 上限（>=0 整数，需配合 high-autonomy）
  --protected-paths GLOB[,GLOB]|none
                           命中后需人工拍板的受保护路径（none 表示清空路径红线）
  --max-auto-merge-files <0..1000>
                           自动合并文件数上限（保守模式默认 30，高自治模式默认 0 即不限）
  --check-timeout-ms <60000..21600000>
                           仓库级必需检查等待时限（毫秒，范围 1 分钟..6 小时）
  --check-timeout-minutes <1..360>
                           仓库级必需检查等待时限（分钟，范围 1..360）
  --clear-check-timeout    清空仓库级 check_timeout_ms，恢复默认 30 分钟（或 KEEL_CHECK_TIMEOUT_MS）
  --git-timeout-ms <10000..3600000>
                           仓库级远端 Git 传输（clone/fetch/push/ls-remote）超时时限（毫秒，范围 10 秒..60 分钟）
  --git-timeout-seconds <10..3600>
                           仓库级远端 Git 传输超时时限（秒，范围 10..3600）
  --git-timeout-minutes <1..60>
                           仓库级远端 Git 传输超时时限（分钟，范围 1..60）
  --clear-git-timeout      清空仓库级 git_remote_timeout_ms，恢复默认 10 分钟（或 KEEL_GIT_REMOTE_TIMEOUT_MS）
  --elevated-review off|on 高危路径加强评审开关（默认 off）
  --elevated-paths GLOB[,GLOB]|none
                           触发加强评审的路径规则（开启加审时须非空）
  --elevated-review-profile <name>
                           加强评审使用的模型配置名（开启加审时必填）
  --elevated-review-passes <1..5>
                           同一提交的独立加审轮数（默认 1）
  --trusted-spec-authors LOGIN[,LOGIN]|none
                           允许在 Issue 评论区补充需求的受信任用户名单（none 清空）

提交规范与合并模板（进阶）:
  --commit-author 'Name <email>'              提交作者身份
  --commit-message-template <template>        提交标题模板
  --commit-types <list> / --commit-scopes <list>  允许的提交类型 / 作用域（逗号分隔）
  --commit-message-check '<regex>|hook'       提交标题正则校验或 hook
  --merge-commit-title-template <template>    合并提交标题模板
  --merge-commit-title-max-length <20..200>   合并提交标题字符数上限（默认 100）
  --merge-commit-body-template <template>     合并提交正文模板`)
    return
  }
  for (const key of Object.keys(flags)) {
    if (!REGISTER_REPO_ALLOWED_FLAGS.has(key)) {
      console.error(`register-repo: 未知选项 --${key}；运行 keel register-repo --help 查看可用选项`)
      process.exitCode = 1
      return
    }
  }
  const explicitLocalPathPassed = flags['local-path'] !== undefined
  const explicitLocalPath =
    typeof rawFlags['local-path'] === 'string' ? rawFlags['local-path'] : undefined
  const detectRepo = deps.detectLocalGitRepo ?? defaultDetectLocalGitRepo
  const detectedLocal =
    positionals[0] === undefined
      ? detectRepo(explicitLocalPath)
      : explicitLocalPath !== undefined && rawFlags['default-branch'] === undefined
        ? detectRepo(explicitLocalPath)
        : null
  const rawRemoteUrl = positionals[0] ?? detectedLocal?.remoteUrl
  if (rawRemoteUrl === undefined) {
    console.error(
      'register-repo: 缺少 remoteUrl（目标目录不是带 origin 的 Git 仓库，请传入仓库地址或在仓库目录内运行）',
    )
    process.exitCode = 1
    return
  }
  const safeRemote = validateRemoteUrlNoCredentials(rawRemoteUrl)
  if (!safeRemote.ok) {
    console.error(`register-repo: ${safeRemote.error.detail}`)
    process.exitCode = 1
    return
  }
  const remoteUrl = safeRemote.value
  const explicitDefaultBranch = rawFlags['default-branch'] !== undefined
  const defaultBranchFlag = resolveDefaultBranch(
    rawFlags['default-branch'],
    detectedLocal?.defaultBranch ?? 'main',
  )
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
  const rawDeliverableGate = flags['deliverable-path-gate']
  let deliverablePathGate: 'strict' | 'escalate_human' | 'off' | undefined
  if (rawDeliverableGate !== undefined) {
    if (
      rawDeliverableGate !== 'strict' &&
      rawDeliverableGate !== 'escalate_human' &&
      rawDeliverableGate !== 'off'
    ) {
      console.error('register-repo: --deliverable-path-gate 只接受 strict / escalate_human / off')
      process.exitCode = 1
      return
    }
    deliverablePathGate = rawDeliverableGate
  }
  let routePackagePath: string | null | undefined
  if (flags['clear-route-package'] !== undefined) {
    if (flags['clear-route-package'] !== true) {
      console.error('register-repo: --clear-route-package 不接受参数值')
      process.exitCode = 1
      return
    }
    if (flags['route-package'] !== undefined) {
      console.error('register-repo: --route-package 与 --clear-route-package 不能同时指定')
      process.exitCode = 1
      return
    }
    routePackagePath = null
  } else if (flags['route-package'] !== undefined) {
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
  let checkTimeoutMs: number | null | undefined
  if (flags['clear-check-timeout'] === true) {
    checkTimeoutMs = null
  } else if (flags['check-timeout-ms'] !== undefined) {
    const raw = String(flags['check-timeout-ms']).trim()
    const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN
    if (
      !Number.isSafeInteger(parsed) ||
      parsed < MIN_CHECK_TIMEOUT_MS ||
      parsed > MAX_CHECK_TIMEOUT_MS
    ) {
      console.error(
        `register-repo: --check-timeout-ms 必须是 ${MIN_CHECK_TIMEOUT_MS}..${MAX_CHECK_TIMEOUT_MS} 之间的整数毫秒`,
      )
      process.exitCode = 1
      return
    }
    checkTimeoutMs = parsed
  } else if (flags['check-timeout-minutes'] !== undefined) {
    const raw = String(flags['check-timeout-minutes']).trim()
    const parsedMin = /^\d+$/.test(raw) ? Number(raw) : Number.NaN
    const parsedMs = parsedMin * 60_000
    if (
      !Number.isSafeInteger(parsedMs) ||
      parsedMs < MIN_CHECK_TIMEOUT_MS ||
      parsedMs > MAX_CHECK_TIMEOUT_MS
    ) {
      console.error('register-repo: --check-timeout-minutes 必须是 1..360 之间的整数分钟')
      process.exitCode = 1
      return
    }
    checkTimeoutMs = parsedMs
  }
  const passedGitTimeoutFlags = [
    flags['clear-git-timeout'] === true ? '--clear-git-timeout' : null,
    flags['git-timeout-ms'] !== undefined ? '--git-timeout-ms' : null,
    flags['git-timeout-seconds'] !== undefined ? '--git-timeout-seconds' : null,
    flags['git-timeout-minutes'] !== undefined ? '--git-timeout-minutes' : null,
  ].filter((item): item is string => item !== null)
  if (passedGitTimeoutFlags.length > 1) {
    console.error(`register-repo: ${passedGitTimeoutFlags.join(' 与 ')} 不能同时指定`)
    process.exitCode = 1
    return
  }
  let gitRemoteTimeoutMs: number | null | undefined
  if (flags['clear-git-timeout'] === true) {
    gitRemoteTimeoutMs = null
  } else if (flags['git-timeout-ms'] !== undefined) {
    const raw = String(flags['git-timeout-ms']).trim()
    const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN
    if (
      !Number.isSafeInteger(parsed) ||
      parsed < MIN_GIT_REMOTE_TIMEOUT_MS ||
      parsed > MAX_GIT_REMOTE_TIMEOUT_MS
    ) {
      console.error(
        `register-repo: --git-timeout-ms 必须是 ${MIN_GIT_REMOTE_TIMEOUT_MS}..${MAX_GIT_REMOTE_TIMEOUT_MS} 之间的整数毫秒`,
      )
      process.exitCode = 1
      return
    }
    gitRemoteTimeoutMs = parsed
  } else if (flags['git-timeout-seconds'] !== undefined) {
    const raw = String(flags['git-timeout-seconds']).trim()
    const parsedSec = /^\d+$/.test(raw) ? Number(raw) : Number.NaN
    const parsedMs = parsedSec * 1_000
    if (
      !Number.isSafeInteger(parsedMs) ||
      parsedMs < MIN_GIT_REMOTE_TIMEOUT_MS ||
      parsedMs > MAX_GIT_REMOTE_TIMEOUT_MS
    ) {
      console.error('register-repo: --git-timeout-seconds 必须是 10..3600 之间的整数秒')
      process.exitCode = 1
      return
    }
    gitRemoteTimeoutMs = parsedMs
  } else if (flags['git-timeout-minutes'] !== undefined) {
    const raw = String(flags['git-timeout-minutes']).trim()
    const parsedMin = /^\d+$/.test(raw) ? Number(raw) : Number.NaN
    const parsedMs = parsedMin * 60_000
    if (
      !Number.isSafeInteger(parsedMs) ||
      parsedMs < MIN_GIT_REMOTE_TIMEOUT_MS ||
      parsedMs > MAX_GIT_REMOTE_TIMEOUT_MS
    ) {
      console.error('register-repo: --git-timeout-minutes 必须是 1..60 之间的整数分钟')
      process.exitCode = 1
      return
    }
    gitRemoteTimeoutMs = parsedMs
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
  if (rawFlags['elevated-review-profile'] !== undefined) {
    const validated = validateElevatedReviewProfile(rawFlags['elevated-review-profile'])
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
  if (rawFlags['trusted-spec-authors'] !== undefined) {
    const validated = parseTrustedSpecAuthorsFlag(rawFlags['trusted-spec-authors'])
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
    const raw = rawFlags[flag]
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
  const localPathFlag = explicitLocalPathPassed
    ? explicitLocalPath
    : positionals[0] === undefined
      ? detectedLocal?.localPath
      : undefined

  // 空白 label 会让 poller 列出该仓库全部 open issue，跨过 label 闸门。
  // 在写库前拒绝，不依赖数据库约束报错（那里的错误信息对用户不可操作）。
  let issueLabel: string | undefined
  const rawIssueLabel = rawFlags['issue-label']
  if (rawIssueLabel !== undefined) {
    if (typeof rawIssueLabel !== 'string') {
      console.error('register-repo: --issue-label 需要一个非空 label 名称')
      process.exitCode = 1
      return
    }
    issueLabel = rawIssueLabel.trim()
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
          default_branch: string
          local_path: string | null
          issue_label: string
          issue_dependency_check: 'on' | 'off'
          deliverable_path_gate: 'strict' | 'escalate_human' | 'off'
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
          git_remote_timeout_ms: number | null
        } & Record<string, unknown>
      >(
        `SELECT id, default_branch, local_path, issue_label, issue_dependency_check, deliverable_path_gate,
           route_package_path, default_scope_paths, autonomy_preset,
           merge_method, delete_branch_on_merge, protected_paths, max_auto_merge_files,
           elevated_review, elevated_paths, elevated_review_profile, elevated_review_passes,
           trusted_spec_authors, git_remote_timeout_ms, ${COMMIT_POLICY_COLUMNS.join(', ')} FROM repo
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
        const trustedAuthorsJson = JSON.stringify(trustedSpecAuthors ?? [])
        const insertMaxAutoMergeFiles =
          maxAutoMergeFiles ??
          (targetAutonomyPreset === 'high_autonomy' ? 0 : DEFAULT_MAX_AUTO_MERGE_FILES)
        const insertCommitPlaceholders = COMMIT_POLICY_COLUMNS.map(
          (_, index) => `$${24 + index}`,
        ).join(', ')
        await c.query(
          `INSERT INTO repo (id, provider, remote_url, default_branch, local_path, issue_label, issue_writeback,
             issue_dependency_check, route_package_path, default_scope_paths, verification_contract,
             merge_method, delete_branch_on_merge, protected_paths, max_auto_merge_files,
             elevated_review, elevated_paths, elevated_review_profile, elevated_review_passes, trusted_spec_authors,
             autonomy_preset, check_timeout_ms, deliverable_path_gate, git_remote_timeout_ms,
             ${COMMIT_POLICY_COLUMNS.join(', ')})
           VALUES ($1, 'github', $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12, $13::jsonb, $14, $15, $16::jsonb, $17, $18, $19::jsonb, $20, $21, $22, $23, ${insertCommitPlaceholders})`,
          [
            id,
            remoteUrl,
            defaultBranch,
            canonicalPath ?? null,
            issueLabel ?? 'keel',
            issueWriteback ?? 'off',
            issueDependencyCheck ?? 'on',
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
            checkTimeoutMs ?? null,
            deliverablePathGate ?? 'strict',
            gitRemoteTimeoutMs ?? null,
            ...commitValues,
          ],
        )
        return {
          id,
          changeStatus: 'created' as const,
          defaultBranch,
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
      const nextDefaultBranch = explicitDefaultBranch && row.default_branch !== defaultBranch
      // 更新已有仓库时，仅在用户显式传 --local-path 时更新本地绑定，避免在第二份 clone 里误覆盖原有绑定
      const nextPath =
        explicitLocalPathPassed && canonicalPath !== undefined && row.local_path !== canonicalPath
      const nextLabel = issueLabel !== undefined && row.issue_label !== issueLabel
      const nextDependencyCheck =
        issueDependencyCheck !== undefined && row.issue_dependency_check !== issueDependencyCheck
      const nextDeliverablePathGate =
        deliverablePathGate !== undefined && row.deliverable_path_gate !== deliverablePathGate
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
      const nextGitRemoteTimeout =
        gitRemoteTimeoutMs !== undefined && row.git_remote_timeout_ms !== gitRemoteTimeoutMs
      const nextCommitPolicy = Object.keys(commitFlags).length > 0
      const finalLocalPath = explicitLocalPathPassed
        ? (canonicalPath ?? row.local_path)
        : row.local_path
      if (
        !nextDefaultBranch &&
        !nextPath &&
        !nextLabel &&
        !nextDependencyCheck &&
        !nextDeliverablePathGate &&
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
        verificationJson === undefined &&
        checkTimeoutMs === undefined &&
        !nextGitRemoteTimeout
      )
        return {
          id: row.id,
          changeStatus: 'unchanged' as const,
          defaultBranch: row.default_branch,
          localPath: finalLocalPath,
          elevatedMode: elevatedPolicy.mode,
          elevatedProfile: elevatedPolicy.profile,
          governanceWarning: resolvedGovernance.value.warning,
        }

      updatingRepoId = row.id
      if (nextDefaultBranch) {
        await c.query(`UPDATE repo SET default_branch = $1 WHERE id = $2`, [defaultBranch, row.id])
      }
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
      if (nextDeliverablePathGate) {
        await c.query('UPDATE repo SET deliverable_path_gate=$1 WHERE id=$2', [
          deliverablePathGate,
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
      if (checkTimeoutMs !== undefined) {
        await c.query('UPDATE repo SET check_timeout_ms=$1 WHERE id=$2', [checkTimeoutMs, row.id])
      }
      if (nextGitRemoteTimeout) {
        await c.query('UPDATE repo SET git_remote_timeout_ms=$1 WHERE id=$2', [
          gitRemoteTimeoutMs,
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
        changeStatus: 'updated' as const,
        defaultBranch: nextDefaultBranch ? defaultBranch : row.default_branch,
        localPath: finalLocalPath,
        elevatedMode: elevatedPolicy.mode,
        elevatedProfile: elevatedPolicy.profile,
        governanceWarning: resolvedGovernance.value.warning,
      }
    })

    if (outcome === null) return
    console.log(`repoId: ${outcome.id}`)
    console.log(`status: ${outcome.changeStatus}`)
    console.log(`defaultBranch: ${outcome.defaultBranch}`)
    if (canonicalPath !== undefined) console.log(`localPath: ${canonicalPath}`)
    if (issueLabel !== undefined) console.log(`issueLabel: ${issueLabel}`)
    if (issueDependencyCheck !== undefined) {
      console.log(`issueDependencyCheck: ${issueDependencyCheck}`)
    }
    if (deliverablePathGate !== undefined) {
      console.log(`deliverablePathGate: ${deliverablePathGate}`)
    }
    if (routePackagePath !== undefined) {
      console.log(`routePackagePath: ${routePackagePath === null ? 'default' : routePackagePath}`)
    }
    if (checkTimeoutMs !== undefined) {
      console.log(`checkTimeoutMs: ${checkTimeoutMs === null ? 'default' : checkTimeoutMs}`)
    }
    if (gitRemoteTimeoutMs !== undefined) {
      console.log(
        `gitRemoteTimeoutMs: ${gitRemoteTimeoutMs === null ? 'default' : gitRemoteTimeoutMs}`,
      )
    }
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
    if (outcome.localPath === null) {
      console.warn(
        'register-repo: 警告：managed 接入依赖已绑定的 --local-path，未绑定时 poller 将跳过该仓库并记录 repo_error',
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
