/**
 * 天问监督器与决策器统一运行时配置解析（#375）。
 *
 * 供 `keel serve`、`keel managed supervise-once` 与 Console 手动触发共同使用，
 * 确保常驻服务、重启接管与手动 CLI/Console 入口统一透传已授权 `allowedProfiles`、
 * `runtimeVersion` 与遵循同套路由策略的 `decide` 执行器。
 */

import type { ManagedTicketDecisionRunner } from '../contracts/managed.js'
import { loadModelRoutingSettings, type ModelRoutingSettings } from '../execution/model-routing.js'
import { type RuntimeManifestStatus, readRuntimeIdentity } from '../shared/runtime-version.js'
import { resolveHarness } from './harness-options.js'
import { createManagedTicketWorker } from './managed-worker.js'

export interface SupervisorRuntimeConfig {
  readonly allowedProfiles: readonly string[]
  readonly runtimeVersion: string
  readonly sourceCommit?: string | null
  readonly runtimeDigest?: string | null
  readonly manifestStatus?: RuntimeManifestStatus
  readonly modelRouting: ModelRoutingSettings
  readonly decide?: ManagedTicketDecisionRunner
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
  const runtimeIdentity = readRuntimeIdentity({ bypassCache: true })
  const runtimeVersion = runtimeIdentity.version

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
    modelRouting,
    ...(decide === undefined ? {} : { decide }),
  }
}
