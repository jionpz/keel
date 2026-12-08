/**
 * 天问监督器与决策器统一运行时配置解析（#375 / #376）。
 *
 * 供 `keel serve`、`keel managed supervise-once` 与 Console 手动触发共同使用，
 * 确保常驻服务、重启接管与手动 CLI/Console 入口统一透传已授权 `allowedProfiles`、
 * `runtimeVersion`、组件版本指纹 `componentVersions`、所有者配置的系统修复路由映射
 * `systemicHealing` 与遵循同套路由策略的 `decide` 执行器。
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ManagedTicketDecisionRunner } from '../contracts/managed.js'
import {
  type ComponentVersionSnapshot,
  parseSystemicTargetReposJson,
  type SystemicHealingConfig,
} from '../control/managed/systemic-healing-policy.js'
import { loadModelRoutingSettings, type ModelRoutingSettings } from '../execution/model-routing.js'
import {
  type RuntimeManifestStatus,
  readRuntimeIdentity,
  readRuntimeVersion,
} from '../shared/runtime-version.js'
import { resolveHarness } from './harness-options.js'
import { createManagedTicketWorker } from './managed-worker.js'

export interface SystemicRuntimeSettings {
  readonly componentVersions: ComponentVersionSnapshot
  readonly systemicHealing?: SystemicHealingConfig
}

export interface SupervisorRuntimeConfig extends SystemicRuntimeSettings {
  readonly allowedProfiles: readonly string[]
  readonly runtimeVersion: string
  readonly sourceCommit?: string | null
  readonly runtimeDigest?: string | null
  readonly manifestStatus?: RuntimeManifestStatus
  readonly modelRouting: ModelRoutingSettings
  readonly decide?: ManagedTicketDecisionRunner
}

function readJstackVersionFromLock(cwd: string): string | null {
  try {
    const raw = readFileSync(resolve(cwd, '.jstack', 'lock.json'), 'utf8')
    const parsed = JSON.parse(raw) as { jstack?: { version?: unknown } | null }
    const v = parsed.jstack?.version
    return typeof v === 'string' && v.trim() !== '' ? v.trim() : null
  } catch {
    return null
  }
}

/** 解析当前运行时各组件版本快照与所有者显式配置的跨仓系统修复路由（fail-closed）。 */
export function loadSystemicRuntimeSettings(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): SystemicRuntimeSettings {
  const runtimeVersion = readRuntimeVersion()
  const jstackEnv = env.KEEL_JSTACK_VERSION?.trim()
  const jstackVersion =
    jstackEnv !== undefined && jstackEnv !== '' ? jstackEnv : readJstackVersionFromLock(cwd)
  const jspaceEnv = env.KEEL_JSPACE_VERSION?.trim()
  const jspaceVersion = jspaceEnv !== undefined && jspaceEnv !== '' ? jspaceEnv : null

  const componentVersions: ComponentVersionSnapshot = {
    keel: runtimeVersion,
    jstack: jstackVersion,
    jspace: jspaceVersion,
  }

  const filePath = env.KEEL_SYSTEMIC_TARGET_REPOS_FILE?.trim()
  const rawJson = env.KEEL_SYSTEMIC_TARGET_REPOS_JSON?.trim()
  let targetReposRaw: string | undefined
  if (filePath !== undefined && filePath !== '') {
    try {
      targetReposRaw = readFileSync(filePath, 'utf8')
    } catch (error) {
      throw new Error(
        `无法读取 KEEL_SYSTEMIC_TARGET_REPOS_FILE (${filePath})：${error instanceof Error ? error.message : String(error)}`,
      )
    }
  } else if (rawJson !== undefined && rawJson !== '') {
    targetReposRaw = rawJson
  }

  if (targetReposRaw === undefined) {
    return { componentVersions }
  }

  const parsed = parseSystemicTargetReposJson(targetReposRaw)
  if (!parsed.ok) {
    throw new Error(parsed.error.detail)
  }

  return {
    componentVersions,
    systemicHealing: {
      targetRepos: parsed.value,
    },
  }
}

export async function resolveSupervisorRuntimeConfig(
  options: {
    readonly harness?: string
    readonly env?: NodeJS.ProcessEnv
    readonly requireDecide?: boolean
    /** 若为 true，且未显式要求 requireDecide 时，Harness 二进制/凭据缺失允许降级为仅确定性恢复。 */
    readonly allowMissingHarness?: boolean
  } = {},
): Promise<SupervisorRuntimeConfig> {
  const env = options.env ?? process.env
  const routing = loadModelRoutingSettings(env)
  if (!routing.ok) throw new Error(routing.error.detail)

  const modelRouting = routing.value
  const allowedProfiles = Object.keys(modelRouting.profiles?.profiles ?? {})
  const runtimeIdentity = readRuntimeIdentity()
  const runtimeVersion = runtimeIdentity.version
  const systemic = loadSystemicRuntimeSettings(env)

  let decide: ManagedTicketDecisionRunner | undefined
  const explicitHarness = options.harness?.trim()
  const envHarness = env.KEEL_HARNESS?.trim()
  const shouldBuildWorker =
    options.requireDecide === true ||
    (explicitHarness !== undefined && explicitHarness !== '') ||
    (envHarness !== undefined && envHarness !== '')

  if (shouldBuildWorker) {
    const resolved = resolveHarness(options.harness, env.KEEL_HARNESS)
    if (!resolved.ok) {
      if (options.allowMissingHarness !== true || options.requireDecide === true) {
        throw new Error(resolved.error.detail)
      }
    } else {
      try {
        const worker = await createManagedTicketWorker({
          harness: resolved.value,
          modelRouting,
        })
        decide = worker.decide
      } catch (error) {
        if (options.allowMissingHarness !== true || options.requireDecide === true) {
          throw error
        }
      }
    }
  }

  return {
    allowedProfiles,
    runtimeVersion,
    sourceCommit: runtimeIdentity.sourceCommit,
    runtimeDigest: runtimeIdentity.runtimeDigest,
    manifestStatus: runtimeIdentity.manifestStatus,
    componentVersions: systemic.componentVersions,
    ...(systemic.systemicHealing === undefined
      ? {}
      : { systemicHealing: systemic.systemicHealing }),
    modelRouting,
    ...(decide === undefined ? {} : { decide }),
  }
}
