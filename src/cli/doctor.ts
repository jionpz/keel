/**
 * JT-07 readiness / support matrix.
 *
 * 只做本地探测：不调用模型、不访问 GitHub、不认领队列。把“二进制存在”、
 * “凭据可能可用”、“真实生产验收已完成”分开报告，避免把单测或兼容烟测
 * 冒充 Harness 生产支持。
 */

import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  type AutonomyReadinessReport,
  collectAutonomyReadiness,
  probeHostGitCapability,
} from '../control/managed/readiness-preflight.js'
import { CLAUDE_CAPABILITIES } from '../execution/adapters/claude-code.js'
import { CODEX_CAPABILITIES } from '../execution/adapters/codex.js'
import { OMP_CAPABILITIES } from '../execution/adapters/omp.js'
import { OPENCODE_CAPABILITIES, supportedOpenCodeVersion } from '../execution/adapters/opencode.js'
import { PI_CAPABILITIES } from '../execution/adapters/pi.js'
import { HARNESS_GATE_SUPPORT_MATRIX, tierOf } from '../execution/adapters/tier.js'
import {
  checkElevatedReviewProfiles,
  loadModelRoutingSettings,
  type RepoElevatedReviewProfileCheckInput,
} from '../execution/model-routing.js'
import { asRole } from '../fact/db.js'
import type { GitMergeProofCapability } from '../fact/git-merge-proof.js'
import { resolveGitHubToken } from '../fact/github-auth.js'
import { parseRemoteUrl } from '../fact/github-remote.js'
import type { CapabilityId, HarnessTier } from '../shared/ids.js'
import { redactError, redactSecretsInText } from '../shared/redact.js'
import { type RuntimeManifestStatus, readRuntimeIdentity } from '../shared/runtime-version.js'
import { parseArgs } from './argv.js'
import {
  loadEnabledElevatedReviewRepos,
  resolveReviewHarnessForEnv,
} from './elevated-review-preflight.js'
import { HARNESS_IDS, type HarnessId, resolveHarness } from './harness-options.js'

type CommandOutcome = {
  readonly ok: boolean
  readonly output: string
  readonly errorCode?: string
  readonly stderr?: string
}
type CredentialStatus = 'ready' | 'missing' | 'unknown'
type Verification = 'native-live' | 'compat-live' | 'deterministic-only'
export type DoctorScope = 'full' | 'ticket'

export interface HarnessConfigSummary {
  readonly config_present: boolean
  readonly config_path: string | null
  readonly skills_count: number
  readonly mcp_count: number
  readonly hooks_configured: boolean
  readonly extensions_count: number
  readonly hints: readonly string[]
}

export interface HarnessReadiness {
  readonly id: HarnessId
  readonly binary: string
  readonly available: boolean
  readonly version: string | null
  readonly tier: HarnessTier
  readonly capabilities: readonly CapabilityId[]
  readonly credentials: {
    readonly status: CredentialStatus
    readonly method: string
  }
  readonly config: HarnessConfigSummary
  readonly verification: Verification
  readonly evidence: string
  readonly limits: readonly string[]
}

export interface DoctorDatabase {
  readonly status: 'ready' | 'partial' | 'unavailable'
  readonly worker_health_ready: boolean
  readonly detail: string | null
}

export interface DoctorReport {
  readonly format: 'keel-doctor/v1'
  readonly observed_at: string
  readonly scope: DoctorScope
  readonly environment: {
    readonly platform: NodeJS.Platform
    readonly arch: string
    readonly node: string
    readonly git: boolean
    readonly pg_dump: boolean
  }
  readonly runtime?: {
    readonly version: string
    readonly tag: string | null
    readonly source_commit: string | null
    readonly runtime_digest: string | null
    readonly manifest_status: RuntimeManifestStatus
  }
  readonly selected_harness: HarnessId
  readonly ok: boolean
  readonly blockers: readonly string[]
  readonly warnings: readonly string[]
  readonly database: DoctorDatabase
  readonly github: {
    readonly host: string
    readonly credential: 'available' | 'missing'
    readonly hosts?: readonly {
      readonly host: string
      readonly credential: 'available' | 'missing'
    }[]
  }
  readonly managed_read: {
    readonly supported: boolean
    readonly detail: string
  }
  readonly managed_write: {
    readonly supported: boolean
    readonly backend: 'host' | null
    readonly isolation_level?: 'trusted_host_same_uid' | 'unsupported'
    readonly detail: string
  }
  readonly git_capability?: GitMergeProofCapability
  readonly autonomy_readiness?: AutonomyReadinessReport
  readonly harnesses: readonly HarnessReadiness[]
}

export interface DoctorDeps {
  readonly run?: (bin: string, args: readonly string[]) => CommandOutcome
  readonly database?: () => Promise<DoctorDatabase>
  readonly githubToken?: (host: string) => Promise<string | undefined>
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly nodeVersion?: string
  readonly env?: NodeJS.ProcessEnv
  readonly homeDir?: string
  readonly now?: () => string
  readonly piModels?: () => unknown
  readonly elevatedReviewRepos?: () => Promise<readonly RepoElevatedReviewProfileCheckInput[]>
  readonly githubRepos?: () => Promise<readonly { readonly remote_url: string }[]>
  readonly gitCapability?: () => Promise<GitMergeProofCapability>
  readonly readinessReport?: () => Promise<AutonomyReadinessReport>
  readonly budgetPolicyRepos?: () => Promise<
    readonly {
      readonly remote_url: string
      readonly max_cost_usd: number | null
      readonly max_tokens: number | null
    }[]
  >
}

interface HarnessSpec {
  readonly id: HarnessId
  readonly bin: string
  readonly capabilities: readonly CapabilityId[]
  readonly verification: Verification
  readonly evidence: string
  readonly limits: readonly string[]
}

const SPECS: readonly HarnessSpec[] = [
  {
    id: 'omp',
    bin: 'omp',
    capabilities: OMP_CAPABILITIES,
    verification: 'native-live',
    evidence: '原生 OMP 真实模型烟测、SIGKILL 恢复与工具负例；宿主直连保留用户 ~/.omp 配置。',
    limits: [
      'managed 受控读取基于 Git 对象快照；调查绑定源必须是本地 Git 仓库。',
      '模型凭据只能由适配器能力与本地配置间接判断，doctor 不读取 token。',
    ],
  },
  {
    id: 'pi',
    bin: 'pi',
    capabilities: PI_CAPABILITIES,
    verification: 'compat-live',
    evidence: 'Pi 兼容 runner 真实烟测已通过；宿主直连保留用户 ~/.pi/agent 扩展、skills 与 MCP。',
    limits: [
      '不声明 CAP-RESUME 与 CAP-STRUCTURED_OUTPUT。',
      'headless 没有逐次审批通道；manual 模式明确拒绝。',
    ],
  },
  {
    id: 'claude',
    bin: 'claude',
    capabilities: CLAUDE_CAPABILITIES,
    verification: 'deterministic-only',
    evidence:
      'Claude Code adapter 的契约、事件解析与 spawn 门禁有确定性测试；原生 managed 真实 E2E 尚未完成。',
    limits: [
      '未声明 CAP-STRUCTURED_OUTPUT；输出走 post_validate。',
      '宿主直连保留 ~/.claude settings、MCP、hooks 与登录态；仅剔除父会话嵌套变量。',
    ],
  },
  {
    id: 'codex',
    bin: 'codex',
    capabilities: CODEX_CAPABILITIES,
    verification: 'deterministic-only',
    evidence:
      'CodexAdapter 契约、事件解析（codex exec --json / resume --json）与 spawn 门禁已通过确定性测试；原生 managed 真实 E2E 尚未完成。',
    limits: [
      '未声明 CAP-COST 与 CAP-STRUCTURED_OUTPUT；用量仅统计 token，输出走 post_validate。',
      'headless 没有逐次审批通道；manual 模式明确拒绝。',
    ],
  },
  {
    id: 'opencode',
    bin: 'opencode',
    capabilities: OPENCODE_CAPABILITIES,
    verification: 'deterministic-only',
    evidence: '官方 CLI 在隔离回环服务上实际加载阶段工具过滤器；未验证真实供应商账号或计费。',
    limits: ['仅支持稳定 2.5+ 的 2.x。无原生恢复、成本或逐次人工审批。'],
  },
]

const HARNESS_LABEL: Readonly<Record<HarnessId, string>> = {
  omp: 'OMP',
  pi: 'Pi',
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode 2',
}

function defaultRun(bin: string, args: readonly string[]): CommandOutcome {
  try {
    const output = execFileSync(bin, [...args], {
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 2 * 1024 * 1024,
    })
    return { ok: true, output: String(output) }
  } catch (error) {
    const obj =
      typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : {}
    const output = typeof obj.stdout === 'string' ? obj.stdout : ''
    const stderr = typeof obj.stderr === 'string' ? obj.stderr : ''
    const errorCode = typeof obj.code === 'string' ? obj.code : undefined
    return {
      ok: false,
      output,
      ...(stderr === '' ? {} : { stderr }),
      ...(errorCode === undefined ? {} : { errorCode }),
    }
  }
}

function cleanVersion(raw: string): string | null {
  const line = raw
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find((value) => value !== '')
  return line === undefined ? null : line.slice(0, 160)
}

function credentialFromEnv(env: NodeJS.ProcessEnv): CredentialStatus {
  return [env.ANTHROPIC_API_KEY, env.ANTHROPIC_AUTH_TOKEN].some(
    (value) => value !== undefined && value.trim() !== '',
  )
    ? 'ready'
    : 'unknown'
}

/** 去除 OMP 模型串末尾的思考强度后缀（如 `:high` / `:max`）。 */
function ompModelIdWithoutEffort(model: string): string {
  return model.replace(/:(minimal|low|medium|high|xhigh|max)$/i, '')
}

/** 在宿主 Pi `models.json` 中定位匹配模型的 provider（支持本地与外网 provider）。 */
function selectHostPiModel(raw: unknown, model: string): { readonly name: string } {
  const providers =
    typeof raw === 'object' &&
    raw !== null &&
    !Array.isArray(raw) &&
    typeof (raw as { providers?: unknown }).providers === 'object' &&
    (raw as { providers?: unknown }).providers !== null
      ? ((raw as { providers: Record<string, unknown> }).providers ?? {})
      : null
  if (providers === null) throw new Error('Pi models.json 缺少 providers 对象')
  for (const [name, cfg] of Object.entries(providers)) {
    if (
      typeof cfg !== 'object' ||
      cfg === null ||
      !Array.isArray((cfg as { models?: unknown }).models)
    ) {
      continue
    }
    const models = (cfg as { models: unknown[] }).models
    for (const entry of models) {
      if (typeof entry !== 'object' || entry === null) continue
      const id = (entry as { id?: unknown }).id
      if (typeof id === 'string' && (id === model || `${name}/${id}` === model)) {
        return { name }
      }
    }
  }
  throw new Error(`Pi models.json 中未注册模型 ${model}`)
}

function claudeCredentials(
  deps: DoctorDeps,
  run: (bin: string, args: readonly string[]) => CommandOutcome,
): HarnessReadiness['credentials'] {
  const envStatus = credentialFromEnv(deps.env ?? process.env)
  if (envStatus === 'ready')
    return { status: 'ready', method: 'ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN' }
  const result = run('claude', ['auth', 'status', '--json'])
  if (!result.ok) return { status: 'unknown', method: 'claude auth status 不可判定' }
  try {
    const parsed = JSON.parse(result.output) as { loggedIn?: unknown }
    return parsed.loggedIn === true
      ? { status: 'ready', method: 'claude auth status' }
      : { status: 'missing', method: 'claude auth status' }
  } catch {
    return { status: 'unknown', method: 'claude auth status 输出不可解析' }
  }
}

function codexCredentials(
  deps: DoctorDeps,
  run: (bin: string, args: readonly string[]) => CommandOutcome,
): HarnessReadiness['credentials'] {
  const env = deps.env ?? process.env
  if (
    [env.OPENAI_API_KEY, env.CODEX_API_KEY].some(
      (value) => value !== undefined && value.trim() !== '',
    )
  ) {
    return { status: 'ready', method: 'OPENAI_API_KEY / CODEX_API_KEY' }
  }
  const result = run('codex', ['login', 'status'])
  const text = `${result.output}\n${result.stderr ?? ''}`.trim()
  if (result.ok && /logged in/i.test(text)) {
    return { status: 'ready', method: 'codex login status' }
  }
  if (/not logged in|logged out/i.test(text) || (!result.ok && result.errorCode === undefined)) {
    return { status: 'missing', method: 'codex login status' }
  }
  return { status: 'unknown', method: 'codex login status 不可判定' }
}

function piCredentials(
  run: (bin: string, args: readonly string[]) => CommandOutcome,
  model: string | undefined,
  deps: DoctorDeps,
  home: string,
): HarnessReadiness['credentials'] {
  if (model === undefined) {
    return { status: 'unknown', method: '未指定 KEEL_MODEL；将沿用用户 ~/.pi/agent 默认模型配置' }
  }
  let provider: string
  try {
    const models =
      deps.piModels?.() ??
      JSON.parse(readFileSync(join(home, '.pi', 'agent', 'models.json'), 'utf8'))
    provider = selectHostPiModel(models, model).name
  } catch {
    return { status: 'missing', method: 'Pi 模型配置不可用或未注册该模型；未探测凭据' }
  }
  const result = run('pi', [
    'auth',
    'check',
    '--provider',
    provider,
    '--model',
    model,
    '--json',
    '--no-refresh',
  ])
  try {
    const parsed = JSON.parse(result.output) as { status?: unknown }
    if (parsed.status === 'ready') return { status: 'ready', method: `pi auth check ${provider}` }
    if (parsed.status === 'not_ready' || parsed.status === 'invalid')
      return { status: 'missing', method: `pi auth check ${provider}` }
  } catch {
    // fall through
  }
  return { status: 'unknown', method: `pi auth check ${provider} 不可判定` }
}

function ompCredentials(
  run: (bin: string, args: readonly string[]) => CommandOutcome,
  model: string | undefined,
): HarnessReadiness['credentials'] {
  if (model === undefined) {
    return { status: 'unknown', method: '未指定 KEEL_MODEL；将沿用用户 ~/.omp/agent 默认模型配置' }
  }
  const result = run('omp', ['models', '--json'])
  if (!result.ok) return { status: 'unknown', method: 'OMP 模型目录不可读取' }
  try {
    const parsed = JSON.parse(result.output) as { models?: readonly { selector?: unknown }[] }
    const modelId = ompModelIdWithoutEffort(model)
    const found = parsed.models?.some(
      (entry) => entry.selector === model || entry.selector === modelId,
    )
    return {
      status: found ? 'unknown' : 'missing',
      method: found
        ? `OMP 模型目录含 ${model}；凭据未读取`
        : `OMP 模型目录不含 ${model}；未读取凭据`,
    }
  } catch {
    return { status: 'unknown', method: 'OMP 模型目录输出不可解析' }
  }
}

function countDirEntries(dir: string): number {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((entry) => !entry.name.startsWith('.'))
      .length
  } catch {
    return 0
  }
}

function isUnregisteredLegacyJstackV5Plugin(pluginName: string, receiptsDir: string): boolean {
  return (
    (pluginName === 'flow' || pluginName === 'spec') &&
    !existsSync(join(receiptsDir, `${pluginName}.json`))
  )
}

function isClaudeOrphanedVersionDir(versionDir: string): boolean {
  try {
    const dirStat = lstatSync(versionDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false
    const markerPath = join(versionDir, '.orphaned_at')
    const markerStat = lstatSync(markerPath)
    if (markerStat.isSymbolicLink() || !markerStat.isFile()) return false
    return /^\d{10,16}$/.test(readFileSync(markerPath, 'utf8').trim())
  } catch {
    return false
  }
}

function countClaudePlugins(home: string): number {
  const pluginsRoot = join(home, '.claude', 'plugins')
  const receiptsDir = join(pluginsRoot, '.jstack-receipts')
  const cacheRoot = join(pluginsRoot, 'cache')
  let count = 0
  try {
    for (const marketplace of readdirSync(cacheRoot, { withFileTypes: true })) {
      if (marketplace.name.startsWith('.') || !marketplace.isDirectory()) continue
      const mpDir = join(cacheRoot, marketplace.name)
      for (const plugin of readdirSync(mpDir, { withFileTypes: true })) {
        if (plugin.name.startsWith('.') || !plugin.isDirectory()) continue
        if (
          marketplace.name === 'jstack' &&
          isUnregisteredLegacyJstackV5Plugin(plugin.name, receiptsDir)
        ) {
          continue
        }
        const pluginDir = join(mpDir, plugin.name)
        const hasActiveVersion = readdirSync(pluginDir, { withFileTypes: true }).some((ver) => {
          if (ver.name.startsWith('.')) return false
          if (!ver.isDirectory() && !ver.isSymbolicLink()) return false
          return !isClaudeOrphanedVersionDir(join(pluginDir, ver.name))
        })
        if (hasActiveVersion) count += 1
      }
    }
  } catch {
    // 忽略不存在或不可读的缓存目录
  }
  try {
    for (const entry of readdirSync(pluginsRoot, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || !entry.isDirectory()) continue
      if (entry.name === 'cache' || entry.name === 'marketplaces') continue
      count += 1
    }
  } catch {
    // 忽略不存在或不可读的插件目录
  }
  return count
}

function countOmpCachedPlugins(home: string): number {
  const pluginsRoot = join(home, '.omp', 'plugins')
  const receiptsDir = join(pluginsRoot, '.jstack-receipts')
  const cacheDir = join(pluginsRoot, 'cache', 'plugins')
  let count = 0
  try {
    for (const entry of readdirSync(cacheDir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const legacyMatch = /^jstack___(flow|spec)___/.exec(entry.name)
      if (legacyMatch?.[1] && isUnregisteredLegacyJstackV5Plugin(legacyMatch[1], receiptsDir)) {
        continue
      }
      count += 1
    }
  } catch {
    return 0
  }
  return count
}

function countCodexCachedPlugins(home: string): number {
  const pluginsRoot = join(home, '.codex', 'plugins')
  const receiptsDir = join(pluginsRoot, '.jstack-receipts')
  const cacheDir = join(pluginsRoot, 'cache')
  let count = 0
  try {
    for (const marketplace of readdirSync(cacheDir, { withFileTypes: true })) {
      if (marketplace.name.startsWith('.') || !marketplace.isDirectory()) continue
      const mpDir = join(cacheDir, marketplace.name)
      for (const plugin of readdirSync(mpDir, { withFileTypes: true })) {
        if (plugin.name.startsWith('.')) continue
        if (
          marketplace.name === 'jstack' &&
          isUnregisteredLegacyJstackV5Plugin(plugin.name, receiptsDir)
        ) {
          continue
        }
        count += 1
      }
    }
  } catch {
    return 0
  }
  return count
}

function readJsonRecord(filePath: string): Record<string, unknown> | null {
  try {
    if (!existsSync(filePath)) return null
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function objectKeysCount(value: unknown): number {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.keys(value).length
    : 0
}

function inspectCodexToml(filePath: string): {
  readonly mcpCount: number
  readonly deprecatedKeys: boolean
} {
  try {
    const content = readFileSync(filePath, 'utf8')
    const mcpServers = new Set<string>()
    let section = ''
    let deprecatedKeys = false
    for (const raw of content.split(/\r?\n/)) {
      const line = raw.replace(/#.*$/, '').trim()
      if (line === '') continue
      const header = line.match(/^\[([^\]]+)\]$/)
      if (header !== null) {
        section = header[1]?.trim() ?? ''
        const mcpMatch = section.match(/^mcp_servers\.([^\s.]+)/)
        if (mcpMatch?.[1] !== undefined) mcpServers.add(mcpMatch[1])
        continue
      }
      if (section === '' && /^approval_mode\s*=/.test(line)) {
        deprecatedKeys = true
      } else if (section === 'features' && /^web_search_request\s*=/.test(line)) {
        deprecatedKeys = true
      }
    }
    return { mcpCount: mcpServers.size, deprecatedKeys }
  } catch {
    return { mcpCount: 0, deprecatedKeys: false }
  }
}

function collectLiveSkillNames(dir: string): Set<string> {
  const names = new Set<string>()
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      if (existsSync(join(dir, entry.name))) names.add(entry.name)
    }
  } catch {
    // 忽略不存在或不可读的技能目录
  }
  return names
}

function countUniqueLiveSkills(...dirs: readonly string[]): number {
  const unique = new Set<string>()
  for (const dir of dirs) {
    for (const name of collectLiveSkillNames(dir)) unique.add(name)
  }
  return unique.size
}

function collectDanglingSkillLinks(dir: string): string[] {
  const dangling: string[] = []
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const full = join(dir, entry.name)
      try {
        if (lstatSync(full).isSymbolicLink() && !existsSync(full)) {
          dangling.push(entry.name)
        }
      } catch {
        // 忽略竞态删除或不可读条目
      }
    }
  } catch {
    // 忽略不存在或不可读的技能目录
  }
  return dangling
}

function inspectJstackHereMd(herePath: string): {
  readonly present: boolean
  readonly missingTargets: readonly string[]
} {
  if (!existsSync(herePath)) return { present: false, missingTargets: [] }
  const found = new Map<string, string>()
  try {
    const content = readFileSync(herePath, 'utf8')
    for (const rawLine of content.split(/\r?\n/)) {
      const match = /`<(pstack|matt)>`\s*[：:]\s*(.+)$/.exec(rawLine.trim())
      if (match?.[1] && match[2]) found.set(match[1], match[2].trim())
    }
  } catch {
    return { present: true, missingTargets: ['pstack', 'matt'] }
  }
  const missingTargets: string[] = []
  for (const key of ['pstack', 'matt'] as const) {
    const target = found.get(key)
    if (!target || !existsSync(target)) missingTargets.push(key)
  }
  return { present: true, missingTargets }
}

function collectJstackHarnessHints(id: HarnessId, home: string): string[] {
  const hints: string[] = []
  const agentsSkillsDir = join(home, '.agents', 'skills')
  const agentsHerePath = join(home, '.agents', 'jstack', 'route', 'here.md')
  const codexHerePath = join(
    home,
    '.codex',
    'plugins',
    '.jstack-marketplace',
    'jstack',
    'skills',
    'route',
    'here.md',
  )
  const herePathsByHarness: Record<HarnessId, readonly string[]> = {
    claude: [
      join(
        home,
        '.claude',
        'plugins',
        '.jstack-marketplace',
        'jstack',
        'skills',
        'route',
        'here.md',
      ),
    ],
    opencode: [join(home, '.config', 'opencode', 'skills', 'route', 'here.md'), agentsHerePath],
    omp: [
      join(home, '.omp', 'plugins', '.jstack-marketplace', 'jstack', 'skills', 'route', 'here.md'),
      agentsHerePath,
    ],
    pi: [
      join(home, '.pi', 'agent', 'jstack', 'jstack', 'skills', 'route', 'here.md'),
      agentsHerePath,
    ],
    codex: [codexHerePath, agentsHerePath],
  }

  const hasBrokenHere = herePathsByHarness[id].some((herePath) => {
    const inspected = inspectJstackHereMd(herePath)
    return inspected.present && inspected.missingTargets.length > 0
  })
  if (hasBrokenHere) {
    hints.push(
      '检测到 JStack route/here.md 指向的上游技能目录缺失，建议在 JStack 仓库运行 `./jstack update` 或 `./jstack doctor` 修复。',
    )
  }

  if (id !== 'claude' && collectDanglingSkillLinks(agentsSkillsDir).length > 0) {
    hints.push(
      '检测到 ~/.agents/skills 存在失效符号链接，建议运行 `./jstack doctor --harness agents` 或清理断链。',
    )
  }

  if (id === 'codex') {
    const hasCodexPersonalJstack =
      existsSync(codexHerePath) ||
      existsSync(join(home, '.codex', 'plugins', '.jstack-receipts', 'jstack.json'))
    const hasAgentsPersonalJstack =
      existsSync(join(agentsSkillsDir, 'route')) || existsSync(agentsHerePath)
    if (hasCodexPersonalJstack && hasAgentsPersonalJstack) {
      hints.push(
        '检测到个人端同时启用了 JStack `--harness codex` 与 `--harness agents`（~/.agents/skills），Codex 会按真实路径重复加载技能；建议执行 `./jstack uninstall --harness codex` 仅保留其一。',
      )
    }
  }

  return hints
}

function inspectHarnessConfig(
  id: HarnessId,
  home: string,
  available: boolean,
  credentials: HarnessReadiness['credentials'],
): HarnessConfigSummary {
  const hints: string[] = []
  const agentsSkillsDir = join(home, '.agents', 'skills')

  if (id === 'opencode') {
    const dir = join(home, '.config', 'opencode')
    const file =
      ['opencode.json', 'opencode.jsonc'].map((n) => join(dir, n)).find(existsSync) ?? null
    return {
      config_present: file !== null,
      config_path: file,
      skills_count: countUniqueLiveSkills(join(dir, 'skills'), agentsSkillsDir),
      mcp_count: 0,
      hooks_configured: false,
      extensions_count:
        countDirEntries(join(dir, 'plugins')) + countDirEntries(join(dir, 'jstack')),
      hints: [
        '只探测默认目录和 CLI 版本；不读取供应商凭据。托管时不加载项目级插件/配置。',
        ...collectJstackHarnessHints(id, home),
      ],
    }
  }
  if (id === 'omp') {
    const candidates = [
      join(home, '.omp', 'agent', 'config.yml'),
      join(home, '.omp', 'agent', 'config.yaml'),
      join(home, '.omp', 'agent', 'settings.json'),
    ]
    const configPath = candidates.find((p) => existsSync(p)) ?? null
    const settings = readJsonRecord(join(home, '.omp', 'agent', 'settings.json'))
    const mcpDoc = readJsonRecord(join(home, '.omp', 'agent', 'mcp.json'))
    const skillsCount = countUniqueLiveSkills(
      join(home, '.omp', 'agent', 'skills'),
      agentsSkillsDir,
    )
    const extensionsCount =
      countDirEntries(join(home, '.omp', 'agent', 'extensions')) +
      countDirEntries(join(home, '.omp', 'extensions')) +
      countOmpCachedPlugins(home)
    const mcpCount = objectKeysCount(mcpDoc?.mcpServers) + objectKeysCount(settings?.mcpServers)
    const hooksConfigured =
      existsSync(join(home, '.omp', 'agent', 'hooks.json')) || objectKeysCount(settings?.hooks) > 0
    if (!available) hints.push('请安装 omp CLI 并确认其位于 PATH 中。')
    if (configPath === null)
      hints.push('未检测到 ~/.omp/agent 配置文件，可先在宿主初始化 OMP 配置与模型。')
    if (credentials.status === 'missing') hints.push('请检查 OMP 模型目录与 provider 凭据配置。')
    hints.push(...collectJstackHarnessHints(id, home))
    return {
      config_present: configPath !== null,
      config_path: configPath,
      skills_count: skillsCount,
      mcp_count: mcpCount,
      hooks_configured: hooksConfigured,
      extensions_count: extensionsCount,
      hints,
    }
  }

  if (id === 'pi') {
    const candidates = [
      join(home, '.pi', 'agent', 'settings.json'),
      join(home, '.pi', 'agent', 'models.json'),
    ]
    const configPath = candidates.find((p) => existsSync(p)) ?? null
    const settings = readJsonRecord(join(home, '.pi', 'agent', 'settings.json'))
    const mcpDoc = readJsonRecord(join(home, '.pi', 'agent', 'mcp.json'))
    const skillsCount = countUniqueLiveSkills(join(home, '.pi', 'agent', 'skills'), agentsSkillsDir)
    const extensionsCount =
      countDirEntries(join(home, '.pi', 'agent', 'extensions')) +
      countDirEntries(join(home, '.pi', 'agent', 'jstack'))
    const mcpCount = objectKeysCount(mcpDoc?.mcpServers) + objectKeysCount(settings?.mcpServers)
    const hooksConfigured = objectKeysCount(settings?.hooks) > 0
    if (!available) hints.push('请安装 Pi coding agent（pi）并确认其位于 PATH 中。')
    if (configPath === null)
      hints.push('未检测到 ~/.pi/agent/settings.json 或 models.json，建议先完善宿主配置。')
    if (credentials.status === 'missing')
      hints.push('请运行 `pi auth login` 或检查 ~/.pi/agent/models.json。')
    hints.push(...collectJstackHarnessHints(id, home))
    return {
      config_present: configPath !== null,
      config_path: configPath,
      skills_count: skillsCount,
      mcp_count: mcpCount,
      hooks_configured: hooksConfigured,
      extensions_count: extensionsCount,
      hints,
    }
  }

  if (id === 'claude') {
    const settingsPath = join(home, '.claude', 'settings.json')
    const configPresent = existsSync(settingsPath)
    const settings = readJsonRecord(settingsPath)
    const claudeJson = readJsonRecord(join(home, '.claude.json'))
    const skillsCount = countUniqueLiveSkills(join(home, '.claude', 'skills'))
    const extensionsCount = countClaudePlugins(home)
    const mcpCount = objectKeysCount(settings?.mcpServers) + objectKeysCount(claudeJson?.mcpServers)
    const hooksConfigured = objectKeysCount(settings?.hooks) > 0
    if (!available) hints.push('请安装 Claude Code CLI（claude）并确认其位于 PATH 中。')
    if (!configPresent)
      hints.push('未检测到 ~/.claude/settings.json，当前将按 Claude 默认配置运行。')
    if (credentials.status === 'missing')
      hints.push('请运行 `claude auth login` 或设置 ANTHROPIC_API_KEY。')
    hints.push(...collectJstackHarnessHints(id, home))
    return {
      config_present: configPresent,
      config_path: configPresent ? settingsPath : null,
      skills_count: skillsCount,
      mcp_count: mcpCount,
      hooks_configured: hooksConfigured,
      extensions_count: extensionsCount,
      hints,
    }
  }

  const codexConfigPath = join(home, '.codex', 'config.toml')
  const codexPresent = existsSync(codexConfigPath)
  const parsedToml = codexPresent
    ? inspectCodexToml(codexConfigPath)
    : { mcpCount: 0, deprecatedKeys: false }
  const skillsCount = countUniqueLiveSkills(join(home, '.codex', 'skills'), agentsSkillsDir)
  const codexPluginsCount = countCodexCachedPlugins(home)
  const hooksConfigured = existsSync(join(home, '.codex', 'hooks.json'))
  if (!available) hints.push('请安装 Codex CLI（codex）并确认其位于 PATH 中。')
  if (!codexPresent) hints.push('未检测到 ~/.codex/config.toml，可先在宿主初始化 Codex 配置。')
  if (parsedToml.deprecatedKeys) {
    hints.push(
      '~/.codex/config.toml 含旧版配置键（如 approval_mode 或 features.web_search_request），建议清理以避免启动告警。',
    )
  }
  if (credentials.status === 'missing') hints.push('请运行 `codex login` 或设置 OPENAI_API_KEY。')
  hints.push(...collectJstackHarnessHints(id, home))
  return {
    config_present: codexPresent,
    config_path: codexPresent ? codexConfigPath : null,
    skills_count: skillsCount,
    mcp_count: parsedToml.mcpCount,
    hooks_configured: hooksConfigured,
    extensions_count: codexPluginsCount,
    hints,
  }
}

function probeHarness(
  spec: HarnessSpec,
  deps: DoctorDeps,
  model: string | undefined,
  home: string,
): HarnessReadiness {
  const run = deps.run ?? defaultRun
  const versionResult = run(spec.bin, ['--version'])
  const version = versionResult.ok ? cleanVersion(versionResult.output) : null
  const available =
    versionResult.ok &&
    version !== null &&
    (spec.id !== 'opencode' || supportedOpenCodeVersion(version))
  const credentials = !available
    ? { status: 'unknown' as const, method: '二进制不可用，未探测凭据' }
    : spec.id === 'opencode'
      ? { status: 'unknown' as const, method: '不读取 OpenCode 凭据或调用供应商验证' }
      : spec.id === 'claude'
        ? claudeCredentials(deps, run)
        : spec.id === 'codex'
          ? codexCredentials(deps, run)
          : spec.id === 'pi'
            ? piCredentials(run, model, deps, home)
            : ompCredentials(run, model)
  return {
    id: spec.id,
    binary: spec.bin,
    available,
    version,
    tier: tierOf(spec.capabilities),
    capabilities: spec.capabilities,
    credentials,
    config: inspectHarnessConfig(spec.id, home, available, credentials),
    verification: spec.verification,
    evidence: spec.evidence,
    limits: spec.limits,
  }
}

function safeDetail(error: unknown): string {
  return redactError(error, [], 1000)
}

function managedWriteReadiness(
  platform: NodeJS.Platform,
  gitAvailable: boolean,
): DoctorReport['managed_write'] {
  if (platform !== 'darwin' && platform !== 'linux') {
    return {
      supported: false,
      backend: null,
      isolation_level: 'unsupported',
      detail: `managed 写执行当前仅支持 macOS 与 Linux 宿主环境；当前 ${platform} 不支持`,
    }
  }
  if (!gitAvailable) {
    return {
      supported: false,
      backend: null,
      isolation_level: 'unsupported',
      detail: '缺少 git，无法创建独立私有工作树进行宿主直连写执行',
    }
  }
  return {
    supported: true,
    backend: 'host',
    isolation_level: 'trusted_host_same_uid',
    detail:
      '可信宿主同 UID 逻辑分权（非 OS 级沙箱；独立私有 Git 克隆 + 控制面环境脱敏 + 进程组与后代回收）',
  }
}

async function defaultDatabase(): Promise<DoctorDatabase> {
  try {
    return await asRole('keel_control', async (c) => {
      await c.query(
        `SELECT status,reason_code,detail,checkpoint,instance_id,pid,started_at,last_success_at
         FROM worker_health LIMIT 0`,
      )
      return {
        status: 'ready',
        worker_health_ready: true,
        detail: null,
      } as const
    })
  } catch (error) {
    return {
      status: 'unavailable',
      worker_health_ready: false,
      detail: safeDetail(error),
    }
  }
}

async function loadRegisteredGithubRepoRemotes(): Promise<
  readonly { readonly remote_url: string }[]
> {
  try {
    return await asRole('keel_control', async (client) => {
      const result = await client.query<{ remote_url: string }>(
        `SELECT remote_url
         FROM repo
         WHERE provider = 'github'
         ORDER BY created_at ASC, id ASC`,
      )
      return result.rows
    })
  } catch {
    return []
  }
}

function syntheticGitCapabilityFromCommand(
  gitOutcome: CommandOutcome,
  probedAt: string,
): GitMergeProofCapability {
  const versionText = gitOutcome.ok ? gitOutcome.output.trim() || null : null
  const matched = versionText === null ? null : /(\d+)\.(\d+)(?:\.(\d+))?/.exec(versionText)
  const parsed =
    matched === null
      ? null
      : {
          raw: matched[0],
          major: Number(matched[1]),
          minor: Number(matched[2]),
          patch: Number(matched[3] ?? '0'),
        }
  const mergeTreeWriteTreeSupported =
    parsed !== null && (parsed.major > 2 || (parsed.major === 2 && parsed.minor >= 38))
  const isolatedOrtSupported =
    parsed !== null && (parsed.major > 2 || (parsed.major === 2 && parsed.minor >= 34))
  const ready = gitOutcome.ok && (mergeTreeWriteTreeSupported || isolatedOrtSupported)
  const preferredMethod = mergeTreeWriteTreeSupported
    ? ('merge_tree_write_tree' as const)
    : isolatedOrtSupported
      ? ('isolated_ort_worktree' as const)
      : null
  return {
    ready,
    gitBin: 'git',
    resolvedPath: gitOutcome.ok ? 'git' : null,
    versionText,
    version: parsed,
    mergeTreeWriteTreeSupported,
    isolatedOrtSupported,
    preferredMethod,
    minimumRequiredVersion: '2.34.1',
    fingerprint: `${versionText ?? 'missing'}:${preferredMethod ?? 'none'}`,
    probedAt,
    detail: !gitOutcome.ok
      ? '缺少可执行 git 二进制'
      : ready
        ? `Git 机械合并证明就绪（method=${preferredMethod}）`
        : `当前 Git 版本过低（${versionText ?? '未知'}），至少需要 Git 2.34.1（支持 merge -s ort）`,
  }
}

export async function collectDoctorReport(
  selectedHarness: HarnessId,
  deps: DoctorDeps = {},
  scope: DoctorScope = 'full',
): Promise<DoctorReport> {
  const run = deps.run ?? defaultRun
  const now = deps.now ?? (() => new Date().toISOString())
  const observedAt = now()
  const env = deps.env ?? process.env
  const home = deps.homeDir ?? homedir()
  const requestedModel = env.KEEL_MODEL?.trim()
  const model = requestedModel === '' ? undefined : requestedModel
  const harnesses = SPECS.map((spec) => probeHarness(spec, deps, model, home))
  const selected = harnesses.find((harness) => harness.id === selectedHarness)
  if (selected === undefined) throw new Error(`未知 harness：${selectedHarness}`)
  const databaseRaw = await (deps.database ?? defaultDatabase)()
  const database: DoctorDatabase = {
    ...databaseRaw,
    detail: databaseRaw.detail === null ? null : safeDetail(databaseRaw.detail),
  }
  const registeredRemotes =
    deps.githubRepos !== undefined
      ? await deps.githubRepos()
      : database.status === 'ready' && deps.database === undefined
        ? await loadRegisteredGithubRepoRemotes()
        : []
  const registeredHosts = new Set<string>()
  const unparseableRemotes: string[] = []
  for (const row of registeredRemotes) {
    const parsed = parseRemoteUrl(
      row.remote_url,
      env.KEEL_GITHUB_ENTERPRISE_HOSTS === undefined
        ? {}
        : { enterpriseHosts: env.KEEL_GITHUB_ENTERPRISE_HOSTS },
    )
    if (parsed.ok) {
      const tokenHost =
        parsed.value.port !== undefined && parsed.value.authority !== undefined
          ? parsed.value.authority
          : parsed.value.host
      registeredHosts.add(tokenHost)
    } else {
      unparseableRemotes.push(row.remote_url)
    }
  }
  const probeHosts = registeredHosts.size > 0 ? [...registeredHosts] : ['github.com']
  const resolveToken = deps.githubToken ?? ((host: string) => resolveGitHubToken(host, { env }))
  const probedGithubHosts = await Promise.all(
    probeHosts.map(async (host) => {
      const token = await resolveToken(host)
      return {
        host,
        credential:
          token === undefined || token.trim() === ''
            ? ('missing' as const)
            : ('available' as const),
      }
    }),
  )
  const missingGithubHosts = probedGithubHosts.filter((entry) => entry.credential === 'missing')
  const primaryGithubHost = probedGithubHosts[0]?.host ?? 'github.com'
  const githubCredentialReady = missingGithubHosts.length === 0
  const platform = deps.platform ?? process.platform
  const gitVersionOut = run('git', ['--version'])
  const git = gitVersionOut.ok
  const gitCap =
    deps.gitCapability !== undefined
      ? await deps.gitCapability()
      : deps.run !== undefined
        ? syntheticGitCapabilityFromCommand(gitVersionOut, observedAt)
        : await probeHostGitCapability({ env })
  const managedRead =
    git && gitCap.ready
      ? { supported: true, detail: gitCap.detail }
      : {
          supported: false,
          detail: git ? gitCap.detail : '缺少 git，无法进行受控快照读取与机械合并证明',
        }
  const managedWrite = managedWriteReadiness(platform, git)
  const blockers: string[] = []
  const warnings: string[] = []

  if (database.status !== 'ready')
    blockers.push(
      `数据库 schema 未就绪：${database.detail ?? database.status}（请先设置显式 KEEL_DATABASE_URL，初始化：createdb keel_dev && KEEL_DATABASE_URL=postgres://localhost/keel_dev keel db-migrate up --allow-empty-init，安装包亦可运行 keel-migrate up --allow-empty-init）`,
    )
  if (!selected.available) {
    const installedOthers = harnesses
      .filter((h) => h.available && h.id !== selected.id)
      .map((h) => h.id)
    const switchHint =
      installedOthers.length > 0
        ? `（检测到本机已安装 ${installedOthers.join(' / ')}，可改用 --harness ${installedOthers[0]}）`
        : ''
    blockers.push(
      `选定 Harness（${HARNESS_LABEL[selected.id]}）不可用：${selected.binary}${switchHint}`,
    )
  }
  const gateSpec = HARNESS_GATE_SUPPORT_MATRIX[selected.id]
  if (gateSpec === undefined || !gateSpec.supportsUntrustedWorkspace) {
    blockers.push(
      `选定 Harness（${HARNESS_LABEL[selected.id]}）未通过阶段门禁支持矩阵校验，拒绝不可验证交付`,
    )
  }
  if (selected.credentials.status === 'missing')
    blockers.push(
      `选定 Harness（${HARNESS_LABEL[selected.id]}）模型或凭据不可用：${selected.credentials.method}`,
    )
  if (selected.verification === 'deterministic-only')
    warnings.push(
      `选定 Harness（${HARNESS_LABEL[selected.id]}）当前只有确定性契约测试证据，尚未完成原生 live 验收。`,
    )
  if (scope === 'full' && !managedRead.supported)
    blockers.push(`managed_read：${managedRead.detail}`)
  if (!managedWrite.supported) blockers.push(`managed_write：${managedWrite.detail}`)
  if (platform !== 'darwin' && platform !== 'linux')
    warnings.push(
      'managed 写执行目前仅支持 macOS 与 Linux 宿主环境；当前平台无法执行 managed 写阶段。',
    )
  for (const remote of unparseableRemotes) {
    blockers.push(
      `已注册 GitHub 仓库 remote 无法识别：${redactSecretsInText(remote)}（自定义 GHES 域名请配置 KEEL_GITHUB_ENTERPRISE_HOSTS）`,
    )
  }
  if (!githubCredentialReady) {
    if (registeredHosts.size === 0) {
      blockers.push('GitHub 凭据不可用，ingress 与 PR 网关会阻断')
    } else {
      for (const entry of missingGithubHosts) {
        blockers.push(
          `GitHub 凭据不可用（host: ${entry.host}），该 host 下仓库的 ingress 与 PR 网关会阻断`,
        )
      }
    }
  }
  if (selected.credentials.status === 'unknown')
    warnings.push(`选定 Harness 凭据未验证：${selected.credentials.method}`)
  if (selected.id === 'opencode' || selected.id === 'codex' || selected.id === 'pi') {
    const budgetRepos =
      deps.budgetPolicyRepos !== undefined
        ? await deps.budgetPolicyRepos()
        : database.status === 'ready' && deps.database === undefined
          ? await asRole('keel_control', async (client) => {
              const res = await client.query<{
                remote_url: string
                max_cost_usd: number | null
                max_tokens: number | null
              }>(
                `SELECT r.remote_url,
                        MIN((rule->'budget_limits'->>'max_cost_usd')::double precision) AS max_cost_usd,
                        MIN((rule->'budget_limits'->>'max_tokens')::bigint) AS max_tokens
                 FROM repo r
                 LEFT JOIN managed_delegation_policy p
                   ON p.project_id = r.id
                  AND p.revoked_at IS NULL
                  AND p.superseded_by IS NULL
                 LEFT JOIN LATERAL jsonb_array_elements(COALESCE(p.rules, '[]'::jsonb)) AS rule ON true
                 WHERE rule IS NULL OR rule->>'mode' = 'delegated'
                 GROUP BY r.id, r.remote_url`,
              )
              return res.rows.map((row) => ({
                remote_url: row.remote_url,
                max_cost_usd: row.max_cost_usd === null ? null : Number(row.max_cost_usd),
                max_tokens: row.max_tokens === null ? null : Number(row.max_tokens),
              }))
            }).catch(() => [])
          : []
    const missingTokenCapRepos = budgetRepos.filter((r) => r.max_tokens === null)
    if (budgetRepos.length === 0 || missingTokenCapRepos.length > 0) {
      warnings.push(
        `[budget-observability] 当前 Harness（${HARNESS_LABEL[selected.id]}）默认不上报账单美元成本，且未配置 max_tokens，成本与预算封顶均无法按美元/token 执行（报表将显示“成本未知”）；如需总预算封顶请在 register-repo 或 policy-publish 中显式配置 --max-tokens。`,
      )
    }
  }
  if (selected.id === 'pi') warnings.push('Pi 兼容烟测不等同原生 Pi managed 写执行验收。')
  if (run('pg_dump', ['--version']).ok === false) blockers.push('缺少 pg_dump，无法执行一致性备份')
  if (!git) blockers.push('缺少 git，无法执行工作树与 PR 流程')
  else if (!gitCap.ready) blockers.push(`git_capability：${gitCap.detail}`)

  let autonomyReadiness: AutonomyReadinessReport | undefined
  if (deps.readinessReport !== undefined) {
    autonomyReadiness = await deps.readinessReport()
  } else if (database.status === 'ready' && deps.database === undefined) {
    autonomyReadiness = await collectAutonomyReadiness({
      env,
      now,
      selectedHarness: selected.id,
      reviewHarness: resolveReviewHarnessForEnv(selectedHarness, env),
      gitCapability: gitCap,
      resolveToken,
    }).catch(() => undefined)
  }

  const routing = loadModelRoutingSettings(env)
  if (!routing.ok) {
    blockers.push(`模型路由配置无效：${routing.error.detail}`)
  } else if (database.status === 'ready') {
    const elevatedRepos = await (deps.elevatedReviewRepos ?? loadEnabledElevatedReviewRepos)()
    const reviewHarness = resolveReviewHarnessForEnv(selectedHarness, env)
    const profileIssues = checkElevatedReviewProfiles({
      repos: elevatedRepos,
      reviewHarness,
      routing: routing.value,
    })
    for (const issue of profileIssues) {
      blockers.push(
        `仓库 ${issue.remoteUrl} 开启了 elevated_review，但加审模型配置 ${issue.profile ?? '(未配置)'} 不可用（harness=${issue.harness}）：${issue.detail}`,
      )
    }
  }
  const runtimeIdentity = readRuntimeIdentity()
  if (runtimeIdentity.manifestStatus === 'tampered') {
    blockers.push(
      `RELEASE_MANIFEST 完整性校验失败：${runtimeIdentity.manifestError ?? 'runtime_digest 不匹配'}`,
    )
  }

  return {
    format: 'keel-doctor/v1',
    observed_at: observedAt,
    scope,
    environment: {
      platform,
      arch: deps.arch ?? process.arch,
      node: deps.nodeVersion ?? process.version,
      git,
      pg_dump: run('pg_dump', ['--version']).ok,
    },
    runtime: {
      version: runtimeIdentity.version,
      tag: runtimeIdentity.tag,
      source_commit: runtimeIdentity.sourceCommit,
      runtime_digest: runtimeIdentity.runtimeDigest,
      manifest_status: runtimeIdentity.manifestStatus,
    },
    selected_harness: selected.id,
    ok: blockers.length === 0,
    blockers,
    warnings,
    database,
    github: {
      host: primaryGithubHost,
      credential: githubCredentialReady ? 'available' : 'missing',
      hosts: probedGithubHosts,
    },
    managed_read: managedRead,
    managed_write: managedWrite,
    git_capability: gitCap,
    ...(autonomyReadiness === undefined ? {} : { autonomy_readiness: autonomyReadiness }),
    harnesses,
  }
}

function printHuman(report: DoctorReport): void {
  console.log(
    `keel doctor: ${report.ok ? 'READY' : 'BLOCKED'} harness=${report.selected_harness} ` +
      `scope=${report.scope} platform=${report.environment.platform}/${report.environment.arch} ` +
      `database=${report.database.status} managed_read=${report.managed_read.supported} ` +
      `managed_write=${report.managed_write.supported}(${report.managed_write.backend ?? 'none'})`,
  )
  if (report.git_capability !== undefined) {
    const g = report.git_capability
    console.log(
      `- git: ${g.ready ? 'READY' : 'BLOCKED'} version=${g.version?.raw ?? g.versionText ?? 'missing'} ` +
        `method=${g.preferredMethod ?? 'none'} ort=${g.isolatedOrtSupported} write_tree=${g.mergeTreeWriteTreeSupported}`,
    )
  }
  if (report.autonomy_readiness !== undefined) {
    for (const repo of report.autonomy_readiness.repos) {
      const unverified = repo.findings.some((f) => f.severity === 'unverified')
        ? ' · 有运行项未核验'
        : ''
      console.log(
        `- repo ${repo.remote_url} (${repo.host ?? 'unknown'}): status=${repo.status} preset=${repo.autonomy_preset}${unverified}`,
      )
      for (const f of repo.findings) {
        console.log(`  [${f.severity}] ${f.code}: ${f.fact} | fix: ${f.remediation}`)
      }
    }
  }
  for (const harness of report.harnesses) {
    console.log(
      `- ${harness.id}: ${harness.available ? (harness.version ?? 'available') : 'missing'} ` +
        `tier=${harness.tier} credentials=${harness.credentials.status} ` +
        `verification=${harness.verification} ` +
        `config=${harness.config.config_present ? 'present' : 'absent'} ` +
        `skills=${harness.config.skills_count} mcp=${harness.config.mcp_count} ` +
        `hooks=${harness.config.hooks_configured ? 'yes' : 'no'} ext=${harness.config.extensions_count}`,
    )
    for (const hint of harness.config.hints) {
      console.log(`  hint (${harness.id}): ${hint}`)
    }
  }
  for (const blocker of report.blockers) console.log(`blocker: ${blocker}`)
  for (const warning of report.warnings) console.log(`warning: ${warning}`)
}

export async function doctorMain(argv: readonly string[], deps: DoctorDeps = {}): Promise<void> {
  const harnessList = HARNESS_IDS.join('|')
  try {
    const { positionals, flags } = parseArgs(argv, { booleanFlags: ['json'] })
    if (positionals.length > 0) throw new Error(`不接受位置参数：${positionals.join(' ')}`)
    if (flags.help === true) {
      console.log(`用法: keel doctor [--harness ${harnessList}] [--scope full|ticket] [--json]

只读探测数据库 schema、五类宿主 Harness（${harnessList}）二进制/凭据与用户配置（skills/MCP/hooks/extensions）、
GitHub 凭据、备份工具与 managed 宿主执行能力。--scope full（默认）同时要求调查读取与
ticket 写执行；--scope ticket 只要求写执行。不会调用模型、访问 GitHub、认领队列或输出任何秘钥。`)
      return
    }
    for (const key of Object.keys(flags)) {
      if (!['harness', 'scope', 'json'].includes(key)) throw new Error(`未知选项：--${key}`)
    }
    const harnessRaw = flags.harness
    if (harnessRaw !== undefined && typeof harnessRaw !== 'string')
      throw new Error(`--harness 需要 ${harnessList}`)
    const selected = resolveHarness(harnessRaw, (deps.env ?? process.env).KEEL_HARNESS)
    if (!selected.ok) throw new Error(selected.error.detail)
    const scopeRaw = flags.scope
    if (scopeRaw !== undefined && scopeRaw !== 'full' && scopeRaw !== 'ticket')
      throw new Error('--scope 需要 full|ticket')
    const report = await collectDoctorReport(selected.value, deps, scopeRaw ?? 'full')
    if (flags.json === true) console.log(JSON.stringify(report, null, 2))
    else printHuman(report)
    if (!report.ok) process.exitCode = 1
  } catch (error) {
    console.error(`doctor: ${redactError(error)}`)
    process.exitCode = 1
  }
}
