/**
 * 执行面模型路由 —— 部署配置、阶段/角色解析与启动期校验。
 *
 * 项目本身**不预设**模型 id 和思考等级：不同部署可用的模型目录不同，
 * 把某家企业的目录写进源码会让换环境时必须改代码。这里只保留机制：
 *
 * - `KEEL_MODEL_PROFILES_FILE` 指向部署方的 JSON 配置；
 * - `KEEL_MODEL_PROFILE` 选择其中一个 profile；
 * - `--model` / `KEEL_MODEL` 是全局显式覆盖；
 * - stage / role 的具体模型与可选 thinking 由配置决定；
 * - managed 工作流阶段的墙钟上限 `timeout_s` 也由配置决定。
 *
 * 配置结构（示例中的值全部是占位符）：
 *
 * ```json
 * {
 *   "profiles": {
 *     "team-a": {
 *       "omp": {
 *         "stages": {
 *           "develop": { "model": "<model-id>" },
 *           "managed_investigate": { "model": "<model-id>" },
 *           "execute": { "model": "<model-id>", "timeout_s": 1800 }
 *         },
 *         "roles": {
 *           "Reviewer": { "model": "<model-id>" }
 *         }
 *       }
 *     }
 *   }
 * }
 * ```
 *
 * 解析优先级：`override > role > stage > 不传`。`thinking` 按 role / stage
 * 独立解析，不因 model 是否配置而改变。缺项表示不覆盖，由 harness 或用户
 * 自己的配置决定；未知字段 / 未知 stage / 未知 role / 空值都在启动期拒绝。
 *
 * `timeout_s` 不参与上面的优先级：它只按阶段取值，不受 role 与 `--model`
 * 影响，缺项时由调用方使用 managed 的缺省上限。
 */

import { readFileSync } from 'node:fs'
import { err, makeError, ok, type Result } from '../contracts/errors.js'
import { ROLES, type RoleId, STAGES, type Stage } from '../shared/ids.js'
import { PROFILE_NAME_PATTERN } from '../shared/redline-policy.js'
import { CLAUDE_EFFORT_LEVELS } from './adapters/claude-code.js'

/** 模型路由支持的四类 harness；配置键与 adapter 的 harness_id 一致。 */
export const MODEL_HARNESSES = ['omp', 'claude', 'pi', 'codex', 'opencode'] as const
export type ModelHarness = (typeof MODEL_HARNESSES)[number]

/**
 * 模型路由阶段 = legacy Stage + managed 入口阶段。
 *
 * managed ticket 的 execute/verify/land 与 legacy 的 develop/qa 是不同入口；
 * `review` 两套流程共用同一阶段键。managed 调查与天问使用
 * managed_investigate / tianwen；`plan` 对应 workflow route planner。
 */
export const MODEL_STAGES = [
  ...STAGES,
  'managed_investigate',
  'tianwen',
  'plan',
  'execute',
  'verify',
  'land',
] as const
export type ModelStage = (typeof MODEL_STAGES)[number]

/** 模型路由角色 = legacy RoleId + managed 调查/天问角色。 */
export const MODEL_ROLES = [...ROLES, 'Investigator', 'Tianwen'] as const
export type ModelRole = (typeof MODEL_ROLES)[number]

/**
 * 墙钟上限可配的 managed 工作流与天问阶段。
 *
 * 只读调查的上限是固定值，不在这里；`timeout_s` 写在这六个阶段之外的
 * 条目上会在解析期拒绝，不让配置看起来生效而实际被忽略。`review` 与 legacy
 * 共用阶段键，但 `timeout_s` 只作用于 managed review：legacy 的墙钟由
 * ADR-0009 的策略表与 `--wall-clock` 决定。
 */
export const TIMEOUT_STAGES = ['plan', 'execute', 'verify', 'review', 'land', 'tianwen'] as const
export type TimeoutStage = (typeof TIMEOUT_STAGES)[number]

/** `timeout_s` 的取值范围（秒）：下限挡住误写的分钟数，上限挡住误写的毫秒数。 */
export const STAGE_TIMEOUT_MIN_S = 60
export const STAGE_TIMEOUT_MAX_S = 14_400

export interface FallbackModelRoute {
  readonly model: string
  readonly thinking?: string
}

export type FallbackModelSpec = string | FallbackModelRoute

export interface ModelRouteEntry {
  readonly model?: string
  readonly thinking?: string
  readonly fallback_models?: readonly FallbackModelSpec[]
}

/** stage 条目在 model / thinking 之外可以带墙钟上限；role 条目不能。 */
export interface ModelStageEntry extends ModelRouteEntry {
  /** 墙钟上限（秒）。只会出现在 `TIMEOUT_STAGES` 的条目上。 */
  readonly timeout_s?: number
}

export interface ModelRouteTable {
  readonly stages?: Partial<Record<ModelStage, ModelStageEntry>>
  readonly roles?: Partial<Record<ModelRole, ModelRouteEntry>>
}

/** 一个 profile 下按 harness 分表；同一 profile 不应把 omp 的模型串给 pi。 */
export type ModelProfileDefinition = Partial<Record<ModelHarness, ModelRouteTable>>

export interface ModelProfilesConfig {
  readonly profiles: Readonly<Record<string, ModelProfileDefinition>>
}

export interface ModelRoutingSettings {
  /** 未设置 = 不做 profile 路由，只用显式 override 或 harness 自己的配置。 */
  readonly profile?: string
  readonly profiles?: ModelProfilesConfig
  readonly allowlist: readonly string[]
}

export interface ResolvedModelRoute {
  readonly model?: string
  readonly thinking?: string
  readonly fallback_models?: readonly FallbackModelSpec[]
}

/**
 * `KEEL_MODEL_PROFILE` → profile 名。未设置 = 不做 profile 路由。
 *
 * 不枚举 `default` / `enterprise`：profile 名由部署配置文件决定。拼错或
 * 夹带空白都拒绝，不能静默退回“不用 profile”。
 */
export function parseProfile(raw: string | undefined): Result<string | undefined> {
  if (raw === undefined) return ok(undefined)
  const trimmed = raw.trim()
  if (trimmed === '') {
    return err(
      makeError(
        'CONFIG_INVALID',
        'KEEL_MODEL_PROFILE 为空。省略它表示不做 profile 路由；空白值不会静默当作省略。',
      ),
    )
  }
  if (!PROFILE_NAME_PATTERN.test(trimmed)) {
    return err(
      makeError(
        'CONFIG_INVALID',
        `KEEL_MODEL_PROFILE=${trimmed} 非法：只接受字母、数字、点、下划线和短横线，` +
          '且必须以字母或数字开头。',
      ),
    )
  }
  return ok(trimmed)
}

/**
 * `KEEL_MODEL_ALLOWLIST` → 允许的模型清单。未设置 = 不校验。
 *
 * 空项拒绝：`a,,b` 多半是拼写事故；静默跳过会让清单比写的人以为的更宽松。
 */
export function parseAllowlist(raw: string | undefined): Result<readonly string[]> {
  if (raw === undefined) return ok([])
  const items = raw.split(',').map((item) => item.trim())
  const emptyAt = items.indexOf('')
  if (emptyAt >= 0) {
    return err(
      makeError(
        'CONFIG_INVALID',
        `KEEL_MODEL_ALLOWLIST 必须是逗号分隔的非空模型 id，第 ${emptyAt + 1} 项为空。` +
          '空项不会静默忽略。',
      ),
    )
  }
  return ok(items)
}

/**
 * 读取部署方提供的 profile 文件。文件内容只含模型 id 和 thinking 名，
 * 不放网关地址或密钥。
 */
export function loadModelProfilesFile(path: string): Result<ModelProfilesConfig> {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return err(
      makeError(
        'CONFIG_INVALID',
        `无法读取 KEEL_MODEL_PROFILES_FILE=${path}：` +
          `${error instanceof Error ? error.message : String(error)}`,
      ),
    )
  }

  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    return err(
      makeError(
        'CONFIG_INVALID',
        `KEEL_MODEL_PROFILES_FILE=${path} 不是合法 JSON：` +
          `${error instanceof Error ? error.message : String(error)}`,
      ),
    )
  }
  return parseModelProfilesDocument(raw, path)
}

/** 解析并校验 profile 文档；纯函数，测试不需要碰文件系统。 */
export function parseModelProfilesDocument(
  raw: unknown,
  source = 'KEEL_MODEL_PROFILES_FILE',
): Result<ModelProfilesConfig> {
  const document = asRecord(raw)
  if (document === undefined) return invalid(`${source} 顶层必须是对象`)
  const unknownKey = rejectUnknownKeys(document, ['profiles'], source)
  if (!unknownKey.ok) return unknownKey

  const profilesRaw = asRecord(document.profiles)
  if (profilesRaw === undefined || Object.keys(profilesRaw).length === 0) {
    return invalid(`${source}.profiles 必须是非空对象`)
  }

  const profiles: Record<string, ModelProfileDefinition> = {}
  for (const [name, profileRaw] of Object.entries(profilesRaw)) {
    if (!PROFILE_NAME_PATTERN.test(name)) {
      return invalid(
        `${source}.profiles[${JSON.stringify(name)}] 不是合法 profile 名：` +
          '只接受字母、数字、点、下划线和短横线，且必须以字母或数字开头。',
      )
    }
    const parsed = parseProfileDefinition(profileRaw, `${source}.profiles.${name}`)
    if (!parsed.ok) return parsed
    profiles[name] = parsed.value
  }
  return ok({ profiles })
}

/**
 * 从环境读取路由设置。`KEEL_MODEL_PROFILE` 一旦设置，配置文件与 profile
 * 必须存在；否则启动期失败，不静默退回“没有 profile”。
 */
export function loadModelRoutingSettings(
  env: NodeJS.ProcessEnv = process.env,
): Result<ModelRoutingSettings> {
  const profile = parseProfile(env.KEEL_MODEL_PROFILE)
  if (!profile.ok) return profile
  const allowlist = parseAllowlist(env.KEEL_MODEL_ALLOWLIST)
  if (!allowlist.ok) return allowlist

  if (profile.value === undefined) {
    const file = env.KEEL_MODEL_PROFILES_FILE?.trim()
    if (file !== undefined && file !== '') {
      const config = loadModelProfilesFile(file)
      if (!config.ok) return config
      return ok({ profiles: config.value, allowlist: allowlist.value })
    }
    return ok({ allowlist: allowlist.value })
  }

  const file = env.KEEL_MODEL_PROFILES_FILE?.trim()
  if (file === undefined || file === '') {
    return err(
      makeError(
        'CONFIG_INVALID',
        `KEEL_MODEL_PROFILE=${profile.value} 需要 KEEL_MODEL_PROFILES_FILE 指向部署方的 profile JSON。`,
      ),
    )
  }

  const config = loadModelProfilesFile(file)
  if (!config.ok) return config
  if (config.value.profiles[profile.value] === undefined) {
    const available = Object.keys(config.value.profiles).sort().join(', ')
    return err(
      makeError(
        'CONFIG_INVALID',
        `KEEL_MODEL_PROFILE=${profile.value} 在 ${file} 中不存在；` +
          `可用 profile：${available === '' ? '（空）' : available}。`,
      ),
    )
  }
  return ok({
    profile: profile.value,
    profiles: config.value,
    allowlist: allowlist.value,
  })
}

export interface ResolveModelRouteInput {
  readonly harness: string
  readonly stage: ModelStage
  readonly role: ModelRole
  /** 显式 `--model` / `KEEL_MODEL`；undefined = 不覆盖。 */
  readonly override?: string
  readonly routing: ModelRoutingSettings
}

/**
 * 解析一次 spawn 的最终模型与 thinking。
 *
 * - `override` 最高优先级，且压过 role / stage；
 * - role 覆盖 stage；两者都缺 = 不传模型，由 harness 自己的配置决定；
 * - `thinking` 独立按 role > stage 解析，不因 model 缺项而丢失；
 * - 不支持 thinking 的 harness（如 `omp`）或不支持的强度值直接拒绝，不静默忽略。
 */
export function resolveModelRoute(input: ResolveModelRouteInput): Result<ResolvedModelRoute> {
  const harness = asModelHarness(input.harness)
  if (!harness.ok) return harness

  const override = normalizeOverride(input.override)
  if (!override.ok) return override

  if (input.routing.profile === undefined) {
    const allowlisted = checkAllowlist(
      override.value,
      input.routing.allowlist,
      input.stage,
      input.role,
    )
    if (!allowlisted.ok) return allowlisted
    return ok(withOptionalRoute(override.value, undefined))
  }

  const table = profileTable(input.routing, harness.value, input.stage)
  if (!table.ok) return table

  const stageEntry = table.value.stages?.[input.stage]
  const roleEntry = table.value.roles?.[input.role]
  const model = override.value ?? roleEntry?.model ?? stageEntry?.model
  const thinking = roleEntry?.thinking ?? stageEntry?.thinking
  const modelSource = roleEntry?.model !== undefined ? roleEntry : stageEntry
  const fallbackModels = override.value === undefined ? modelSource?.fallback_models : undefined

  const capability = checkRouteThinking(
    harness.value,
    thinking,
    fallbackModels,
    input.stage,
    input.role,
  )
  if (!capability.ok) return capability
  const allowlisted = checkRouteAllowlist(
    model,
    fallbackModels,
    input.routing.allowlist,
    input.stage,
    input.role,
  )
  if (!allowlisted.ok) return allowlisted

  return ok(withOptionalRoute(model, thinking, fallbackModels))
}

/**
 * 按仓库显式指定的加审模型配置名（`elevated_review_profile`）解析独立加审路由。
 * 找不到 `profiles`、目标 profile 或对应 harness 表时 fail-closed 返回错误，不静默回退默认模型。
 */
export function resolveElevatedReviewRoute(input: {
  readonly harness: string
  readonly profile: string
  readonly routing: ModelRoutingSettings
}): Result<ResolvedModelRoute> {
  const harness = asModelHarness(input.harness)
  if (!harness.ok) return harness

  if (!PROFILE_NAME_PATTERN.test(input.profile)) {
    return err(makeError('CONFIG_INVALID', `elevated_review_profile=${input.profile} 格式非法`))
  }
  const definition = input.routing.profiles?.profiles[input.profile]
  if (definition === undefined) {
    return err(
      makeError(
        'CONFIG_INVALID',
        `加审模型配置 ${input.profile} 未在 KEEL_MODEL_PROFILES_FILE 中定义`,
      ),
    )
  }
  const table = definition[harness.value]
  if (table === undefined) {
    return err(
      makeError(
        'CONFIG_INVALID',
        `加审模型配置 ${input.profile} 缺少 harness=${harness.value} 的路由表`,
      ),
    )
  }
  const stageEntry = table.stages?.review
  const roleEntry = table.roles?.Reviewer
  const model = roleEntry?.model ?? stageEntry?.model
  const thinking = roleEntry?.thinking ?? stageEntry?.thinking
  const modelSource = roleEntry?.model !== undefined ? roleEntry : stageEntry
  const fallbackModels = modelSource?.fallback_models
  const capability = checkRouteThinking(
    harness.value,
    thinking,
    fallbackModels,
    'review',
    'Reviewer',
  )
  if (!capability.ok) return capability
  const allowlisted = checkRouteAllowlist(
    model,
    fallbackModels,
    input.routing.allowlist,
    'review',
    'Reviewer',
  )
  if (!allowlisted.ok) return allowlisted
  return ok(withOptionalRoute(model, thinking, fallbackModels))
}

/**
 * 按指定模型 profile 名解析天问（`tianwen` / `Tianwen`）诊断/故障转移路由（#375）。
 * 找不到 `profiles`、目标 profile 或触发 allowlist/thinking 约束时 fail-closed 返回错误。
 */
export function resolveTianwenProfileRoute(input: {
  readonly harness: string
  readonly profile: string
  readonly routing: ModelRoutingSettings
}): Result<ResolvedModelRoute> {
  const harness = asModelHarness(input.harness)
  if (!harness.ok) return harness

  if (!PROFILE_NAME_PATTERN.test(input.profile)) {
    return err(makeError('CONFIG_INVALID', `tianwen profile=${input.profile} 格式非法`))
  }
  const definition = input.routing.profiles?.profiles[input.profile]
  if (definition === undefined) {
    return err(
      makeError(
        'CONFIG_INVALID',
        `天问模型配置 ${input.profile} 未在 KEEL_MODEL_PROFILES_FILE 中定义`,
      ),
    )
  }
  const table = definition[harness.value]
  if (table === undefined) {
    return err(
      makeError(
        'CONFIG_INVALID',
        `天问模型配置 ${input.profile} 缺少 harness=${harness.value} 的路由表`,
      ),
    )
  }
  const stageEntry = table.stages?.tianwen
  const roleEntry = table.roles?.Tianwen
  const model = roleEntry?.model ?? stageEntry?.model
  const thinking = roleEntry?.thinking ?? stageEntry?.thinking
  const modelSource = roleEntry?.model !== undefined ? roleEntry : stageEntry
  const fallbackModels = modelSource?.fallback_models
  const capability = checkRouteThinking(
    harness.value,
    thinking,
    fallbackModels,
    'tianwen',
    'Tianwen',
  )
  if (!capability.ok) return capability
  const allowlisted = checkRouteAllowlist(
    model,
    fallbackModels,
    input.routing.allowlist,
    'tianwen',
    'Tianwen',
  )
  if (!allowlisted.ok) return allowlisted
  return ok(withOptionalRoute(model, thinking, fallbackModels))
}

export interface RepoElevatedReviewProfileCheckInput {
  readonly repoId: string
  readonly remoteUrl: string
  readonly profile: string | null
}

export interface ElevatedReviewProfileIssue {
  readonly repoId: string
  readonly remoteUrl: string
  readonly profile: string | null
  readonly harness: string
  readonly detail: string
}

/**
 * 校验开启了 elevated_review 的仓库所使用的加审模型配置是否在当前部署环境中可用。
 * 单一事实来源：复用 `resolveElevatedReviewRoute`。
 */
export function checkElevatedReviewProfiles(input: {
  readonly repos: readonly RepoElevatedReviewProfileCheckInput[]
  readonly reviewHarness: string
  readonly routing: ModelRoutingSettings
}): readonly ElevatedReviewProfileIssue[] {
  const issues: ElevatedReviewProfileIssue[] = []
  for (const repo of input.repos) {
    const profile = repo.profile?.trim() ?? ''
    if (profile === '') {
      issues.push({
        repoId: repo.repoId,
        remoteUrl: repo.remoteUrl,
        profile: repo.profile,
        harness: input.reviewHarness,
        detail: '已开启 elevated_review 但缺少 elevated_review_profile 配置',
      })
      continue
    }
    const resolved = resolveElevatedReviewRoute({
      harness: input.reviewHarness,
      profile,
      routing: input.routing,
    })
    if (!resolved.ok) {
      issues.push({
        repoId: repo.repoId,
        remoteUrl: repo.remoteUrl,
        profile,
        harness: input.reviewHarness,
        detail: resolved.error.detail,
      })
    }
  }
  return issues
}

/**
 * 部署配置为某个 managed 工作流阶段声明的墙钟上限（秒）。
 *
 * 未选 profile、该 harness 没有表、条目未写 `timeout_s` 都返回 undefined，
 * 由调用方落到缺省上限。选中 profile 却缺 harness 表是配置错误，但它由
 * `resolveModelRoute` / `preflightModelRouting` 报告；这里不重复裁决，
 * 同一个错误只留一个出口。
 */
export function configuredStageTimeoutS(
  routing: ModelRoutingSettings,
  harness: ModelHarness,
  stage: TimeoutStage,
): number | undefined {
  if (routing.profile === undefined) return undefined
  return routing.profiles?.profiles[routing.profile]?.[harness]?.stages?.[stage]?.timeout_s
}

export interface RoutingPreflightInput {
  readonly harness: string
  readonly routing: ModelRoutingSettings
  /** 显式 `--model` / `KEEL_MODEL`；undefined = 不覆盖。 */
  readonly override?: string
}

/**
 * 启动期预检：配置结构、thinking 能力与 allowlist 必须在认领/spawn 前通过。
 *
 * 配置里的每个 stage / role 条目都会被检查，不只检查当前可能要跑的那一条。
 */
export function preflightModelRouting(input: RoutingPreflightInput): Result<void> {
  const harness = asModelHarness(input.harness)
  if (!harness.ok) return harness
  const override = normalizeOverride(input.override)
  if (!override.ok) return override

  if (input.routing.profile === undefined) {
    const allowlisted = checkAllowlist(
      override.value,
      input.routing.allowlist,
      undefined,
      undefined,
    )
    return allowlisted.ok ? ok(undefined) : allowlisted
  }

  const table = profileTable(input.routing, harness.value, undefined)
  if (!table.ok) return table

  for (const [stage, entry] of Object.entries(table.value.stages ?? {})) {
    const checked = checkRouteEntry(
      harness.value,
      stage as ModelStage,
      entry,
      input.routing.allowlist,
    )
    if (!checked.ok) return checked
  }
  for (const [role, entry] of Object.entries(table.value.roles ?? {})) {
    const checked = checkRouteEntry(
      harness.value,
      undefined,
      entry,
      input.routing.allowlist,
      role as ModelRole,
    )
    if (!checked.ok) return checked
  }

  const allowlisted = checkAllowlist(override.value, input.routing.allowlist, undefined, undefined)
  return allowlisted.ok ? ok(undefined) : allowlisted
}

function parseProfileDefinition(raw: unknown, where: string): Result<ModelProfileDefinition> {
  const profile = asRecord(raw)
  if (profile === undefined) return invalid(`${where} 必须是对象`)
  if (Object.keys(profile).length === 0) {
    return invalid(`${where} 至少需要一个 harness 配置`)
  }

  const parsed: Partial<Record<ModelHarness, ModelRouteTable>> = {}
  for (const [harness, tableRaw] of Object.entries(profile)) {
    if (!isModelHarness(harness)) {
      return invalid(`${where}.${harness} 不是支持的 harness（${MODEL_HARNESSES.join(' | ')}）`)
    }
    const table = parseRouteTable(tableRaw, `${where}.${harness}`)
    if (!table.ok) return table
    parsed[harness] = table.value
  }
  return ok(parsed)
}

function parseRouteTable(raw: unknown, where: string): Result<ModelRouteTable> {
  const table = asRecord(raw)
  if (table === undefined) return invalid(`${where} 必须是对象`)
  const unknownKey = rejectUnknownKeys(table, ['stages', 'roles'], where)
  if (!unknownKey.ok) return unknownKey

  const stages = parseStageEntries(table.stages, `${where}.stages`)
  if (!stages.ok) return stages
  const roles = parseRoleEntries(table.roles, `${where}.roles`)
  if (!roles.ok) return roles

  if (stages.value === undefined && roles.value === undefined) {
    return invalid(`${where} 至少需要 stages 或 roles 中的一项`)
  }
  return ok({
    ...(stages.value === undefined ? {} : { stages: stages.value }),
    ...(roles.value === undefined ? {} : { roles: roles.value }),
  })
}

function parseStageEntries(
  raw: unknown,
  where: string,
): Result<Partial<Record<ModelStage, ModelStageEntry>> | undefined> {
  if (raw === undefined) return ok(undefined)
  const entries = asRecord(raw)
  if (entries === undefined) return invalid(`${where} 必须是对象`)
  if (Object.keys(entries).length === 0) return invalid(`${where} 不能为空对象`)

  const parsed: Partial<Record<ModelStage, ModelStageEntry>> = {}
  for (const [stage, entryRaw] of Object.entries(entries)) {
    if (!isModelStage(stage)) {
      return invalid(`${where}.${stage} 不是支持的阶段（${MODEL_STAGES.join(' | ')}）`)
    }
    const entry = parseRouteEntry(entryRaw, `${where}.${stage}`, isTimeoutStage(stage))
    if (!entry.ok) return entry
    parsed[stage] = entry.value
  }
  return ok(parsed)
}

function parseRoleEntries(
  raw: unknown,
  where: string,
): Result<Partial<Record<ModelRole, ModelRouteEntry>> | undefined> {
  if (raw === undefined) return ok(undefined)
  const entries = asRecord(raw)
  if (entries === undefined) return invalid(`${where} 必须是对象`)
  if (Object.keys(entries).length === 0) return invalid(`${where} 不能为空对象`)

  const parsed: Partial<Record<ModelRole, ModelRouteEntry>> = {}
  for (const [role, entryRaw] of Object.entries(entries)) {
    if (!isModelRole(role)) {
      return invalid(`${where}.${role} 不是支持的角色（${MODEL_ROLES.join(' | ')}）`)
    }
    const entry = parseRouteEntry(entryRaw, `${where}.${role}`, false)
    if (!entry.ok) return entry
    parsed[role] = entry.value
  }
  return ok(parsed)
}

/** `acceptsTimeout` 只对 `TIMEOUT_STAGES` 的 stage 条目为 true。 */
function parseRouteEntry(
  raw: unknown,
  where: string,
  acceptsTimeout: boolean,
): Result<ModelStageEntry> {
  const entry = asRecord(raw)
  if (entry === undefined) return invalid(`${where} 必须是对象`)
  if (!acceptsTimeout && 'timeout_s' in entry) {
    return invalid(
      `${where}.timeout_s 不被接受：timeout_s 只作用于 stages 下的 ` +
        `${TIMEOUT_STAGES.join(' | ')} 条目。写在这里不会生效，所以拒绝而不是静默忽略。`,
    )
  }
  const fields = acceptsTimeout
    ? ['model', 'thinking', 'fallback_models', 'timeout_s']
    : ['model', 'thinking', 'fallback_models']
  const unknownKey = rejectUnknownKeys(entry, fields, where)
  if (!unknownKey.ok) return unknownKey

  const model = optionalNonEmptyString(entry.model, `${where}.model`)
  if (!model.ok) return model
  const thinking = optionalNonEmptyString(entry.thinking, `${where}.thinking`)
  if (!thinking.ok) return thinking
  const fallbackModels = optionalFallbackModels(entry.fallback_models, model.value, where)
  if (!fallbackModels.ok) return fallbackModels
  const timeout = optionalTimeoutSeconds(entry.timeout_s, `${where}.timeout_s`)
  if (!timeout.ok) return timeout

  if (
    model.value === undefined &&
    thinking.value === undefined &&
    fallbackModels.value === undefined &&
    timeout.value === undefined
  ) {
    const need = acceptsTimeout ? 'model、thinking 或 timeout_s' : 'model 或 thinking'
    return invalid(`${where} 至少需要 ${need}，空条目不能表达任何意图`)
  }
  return ok({
    ...(model.value === undefined ? {} : { model: model.value }),
    ...(thinking.value === undefined ? {} : { thinking: thinking.value }),
    ...(fallbackModels.value === undefined ? {} : { fallback_models: fallbackModels.value }),
    ...(timeout.value === undefined ? {} : { timeout_s: timeout.value }),
  })
}

function profileTable(
  routing: ModelRoutingSettings,
  harness: ModelHarness,
  stage: ModelStage | undefined,
): Result<ModelRouteTable> {
  const profile = routing.profile
  if (profile === undefined) {
    return invalid('内部错误：profileTable 需要已选择的 profile')
  }
  const config = routing.profiles
  if (config === undefined) {
    return invalid(`profile=${profile} 缺少已加载的 profiles 配置`)
  }
  const definition = config.profiles[profile]
  if (definition === undefined) {
    return invalid(`profile=${profile} 在 profile 配置中不存在`)
  }
  const table = definition[harness]
  if (table === undefined) {
    return err(
      makeError(
        'CONFIG_INVALID',
        `profile=${profile} 没有配置 harness=${harness}` +
          `${stage === undefined ? '' : `（stage=${stage}）`}。` +
          '选中 profile 时必须为该 harness 显式提供 stages/roles，不能静默当作未配置。',
      ),
    )
  }
  return ok(table)
}

function fallbackModelId(spec: FallbackModelSpec): string {
  return typeof spec === 'string' ? spec : spec.model
}

function fallbackThinking(spec: FallbackModelSpec): string | undefined {
  return typeof spec === 'string' ? undefined : spec.thinking
}

function checkRouteEntry(
  harness: ModelHarness,
  stage: ModelStage | undefined,
  entry: ModelRouteEntry,
  allowlist: readonly string[],
  role?: ModelRole,
): Result<void> {
  const capability = checkRouteThinking(harness, entry.thinking, entry.fallback_models, stage, role)
  if (!capability.ok) return capability
  return checkRouteAllowlist(entry.model, entry.fallback_models, allowlist, stage, role)
}

function checkRouteThinking(
  harness: ModelHarness,
  thinking: string | undefined,
  fallbackModels: readonly FallbackModelSpec[] | undefined,
  stage: ModelStage | undefined,
  role?: ModelRole,
): Result<void> {
  const primary = checkThinking(harness, thinking, stage, role)
  if (!primary.ok) return primary
  for (const fallback of fallbackModels ?? []) {
    const fb = checkThinking(harness, fallbackThinking(fallback), stage, role)
    if (!fb.ok) return fb
  }
  return ok(undefined)
}

function checkRouteAllowlist(
  model: string | undefined,
  fallbackModels: readonly FallbackModelSpec[] | undefined,
  allowlist: readonly string[],
  stage: ModelStage | undefined,
  role?: ModelRole,
): Result<void> {
  const primary = checkAllowlist(model, allowlist, stage, role)
  if (!primary.ok) return primary
  for (const fallback of fallbackModels ?? []) {
    const allowed = checkAllowlist(fallbackModelId(fallback), allowlist, stage, role)
    if (!allowed.ok) return allowed
  }
  return ok(undefined)
}

function checkThinking(
  harness: ModelHarness,
  thinking: string | undefined,
  stage: ModelStage | undefined,
  role?: ModelRole,
): Result<void> {
  if (thinking === undefined || harness === 'pi' || harness === 'codex') return ok(undefined)
  if (harness === 'claude') {
    if ((CLAUDE_EFFORT_LEVELS as readonly string[]).includes(thinking)) return ok(undefined)
    return err(
      makeError(
        'CAPABILITY_UNSUPPORTED',
        `claude 不支持 thinking=${thinking}${routeLabel(stage, role)}（支持：${CLAUDE_EFFORT_LEVELS.join(' | ')}）`,
      ),
    )
  }
  return err(
    makeError(
      'CAPABILITY_UNSUPPORTED',
      `${harness} 不支持 thinking 覆盖${routeLabel(stage, role)}。` +
        '配了 thinking 就必须由支持的 harness 消费，不能静默丢弃。',
    ),
  )
}

function checkAllowlist(
  model: string | undefined,
  allowlist: readonly string[],
  stage: ModelStage | undefined,
  role?: ModelRole,
): Result<void> {
  if (model === undefined || allowlist.length === 0 || allowlist.includes(model)) {
    return ok(undefined)
  }
  return err(
    makeError(
      'CONFIG_INVALID',
      `模型 ${model}${routeLabel(stage, role)} 不在 KEEL_MODEL_ALLOWLIST 内：` +
        `${allowlist.join(', ')}。不允许静默回退到清单内其它模型。`,
    ),
  )
}

function routeLabel(stage: ModelStage | undefined, role: ModelRole | undefined): string {
  if (stage === undefined) return role === undefined ? '' : `（role=${role}）`
  return role === undefined ? `（stage=${stage}）` : `（stage=${stage}, role=${role}）`
}

function withOptionalRoute(
  model: string | undefined,
  thinking: string | undefined,
  fallbackModels?: readonly FallbackModelSpec[],
): ResolvedModelRoute {
  return {
    ...(model === undefined ? {} : { model }),
    ...(thinking === undefined ? {} : { thinking }),
    ...(fallbackModels === undefined || fallbackModels.length === 0
      ? {}
      : { fallback_models: fallbackModels }),
  }
}

function optionalFallbackModels(
  raw: unknown,
  primaryModel: string | undefined,
  where: string,
): Result<readonly FallbackModelSpec[] | undefined> {
  if (raw === undefined) return ok(undefined)
  if (!Array.isArray(raw)) return invalid(`${where}.fallback_models 必须是数组`)
  const parsed: FallbackModelSpec[] = []
  const seen = new Set<string>()
  for (let i = 0; i < raw.length; i += 1) {
    const rawItem = raw[i]
    const itemWhere = `${where}.fallback_models[${i}]`
    let model: string
    let thinking: string | undefined
    if (typeof rawItem === 'string') {
      const checked = optionalNonEmptyString(rawItem, itemWhere)
      if (!checked.ok) return checked
      if (checked.value === undefined) return invalid(`${itemWhere} 不能为空`)
      model = checked.value
    } else {
      const rec = asRecord(rawItem)
      if (rec === undefined) {
        return invalid(`${itemWhere} 必须是非空字符串或 { model, thinking? } 对象`)
      }
      const unknownKey = rejectUnknownKeys(rec, ['model', 'thinking'], itemWhere)
      if (!unknownKey.ok) return unknownKey
      const modelRes = optionalNonEmptyString(rec.model, `${itemWhere}.model`)
      if (!modelRes.ok) return modelRes
      if (modelRes.value === undefined) {
        return invalid(`${itemWhere}.model 必须是非空字符串`)
      }
      const thinkingRes = optionalNonEmptyString(rec.thinking, `${itemWhere}.thinking`)
      if (!thinkingRes.ok) return thinkingRes
      model = modelRes.value
      thinking = thinkingRes.value
    }
    if (primaryModel !== undefined && model === primaryModel) {
      return invalid(`${where}.fallback_models 不能重复主模型 ${model}`)
    }
    if (seen.has(model)) {
      return invalid(`${where}.fallback_models 不能包含重复模型 ${model}`)
    }
    seen.add(model)
    parsed.push(thinking === undefined ? model : { model, thinking })
  }
  if (parsed.length === 0) return ok(undefined)
  if (primaryModel === undefined) {
    return invalid(`${where}.fallback_models 需要同时配置主 ${where}.model`)
  }
  return ok(parsed)
}

function normalizeOverride(raw: string | undefined): Result<string | undefined> {
  if (raw === undefined) return ok(undefined)
  const trimmed = raw.trim()
  if (trimmed === '') {
    return err(
      makeError(
        'CONFIG_INVALID',
        '模型覆盖为空。空白值不会静默回退到 profile 或 harness 缺省，拒绝。',
      ),
    )
  }
  return ok(trimmed)
}

function optionalNonEmptyString(raw: unknown, where: string): Result<string | undefined> {
  if (raw === undefined) return ok(undefined)
  if (typeof raw !== 'string') return invalid(`${where} 必须是非空字符串`)
  const trimmed = raw.trim()
  if (trimmed === '') return invalid(`${where} 不能为空`)
  return ok(trimmed)
}

function optionalTimeoutSeconds(raw: unknown, where: string): Result<number | undefined> {
  if (raw === undefined) return ok(undefined)
  if (
    typeof raw !== 'number' ||
    !Number.isInteger(raw) ||
    raw < STAGE_TIMEOUT_MIN_S ||
    raw > STAGE_TIMEOUT_MAX_S
  ) {
    return invalid(
      `${where} 必须是 ${STAGE_TIMEOUT_MIN_S} 到 ${STAGE_TIMEOUT_MAX_S} 之间的整数（单位：秒），` +
        `收到 ${JSON.stringify(raw)}`,
    )
  }
  return ok(raw)
}

function asRecord(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  return raw as Record<string, unknown>
}

function rejectUnknownKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  where: string,
): Result<void> {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      return invalid(`${where}.${key} 不是支持的字段（只接受 ${allowed.join(' | ')}）`)
    }
  }
  return ok(undefined)
}

function asModelHarness(raw: string): Result<ModelHarness> {
  if (isModelHarness(raw)) return ok(raw)
  return invalid(`未知 harness：${raw}（只接受 ${MODEL_HARNESSES.join(' | ')}）`)
}

function isModelHarness(raw: string): raw is ModelHarness {
  return (MODEL_HARNESSES as readonly string[]).includes(raw)
}

function isModelStage(raw: string): raw is ModelStage {
  return (MODEL_STAGES as readonly string[]).includes(raw)
}

function isTimeoutStage(raw: ModelStage): raw is TimeoutStage {
  return (TIMEOUT_STAGES as readonly string[]).includes(raw)
}

function isModelRole(raw: string): raw is ModelRole {
  return (MODEL_ROLES as readonly string[]).includes(raw)
}

function invalid<T>(detail: string): Result<T> {
  return err(makeError('CONFIG_INVALID', detail))
}

export type { RoleId, Stage }
