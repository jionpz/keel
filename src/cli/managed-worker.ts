/** 构造隔离的 managed ticket/workflow 执行器（供统一 serve 与测试复用）。 */

import { execFileSync } from 'node:child_process'
import { ok } from '../contracts/errors.js'
import type { ManagedWorkflowWorker } from '../control/managed/workflow-runtime.js'
import { requireClaudeReady } from '../execution/adapters/claude-code.js'
import { requireCodexBinary } from '../execution/adapters/codex.js'
import { requireOpenCode2 } from '../execution/adapters/opencode.js'
import { requirePiBinary } from '../execution/adapters/pi.js'
import {
  createIsolatedTicketWorker,
  stageTimeoutsFor,
} from '../execution/isolated-ticket-worker.js'
import {
  loadModelRoutingSettings,
  type ModelRoutingSettings,
  preflightModelRouting,
  TIMEOUT_STAGES,
  type TimeoutStage,
} from '../execution/model-routing.js'
import { StageRouteCooldownTracker } from '../execution/route-cooldown.js'
import { GitHubProvider } from '../fact/github-provider.js'
import { MANAGED_STAGE_TIMEOUT_MS } from '../shared/managed-limits.js'
import { createHarnessAdapter, type HarnessId, resolveOptionalModel } from './harness-options.js'
import { loadManagedHarnessRouting, type ManagedHarnessRouting } from './managed-harness-routing.js'

export interface ManagedWorkerSelection {
  readonly harness?: string
  readonly harnessRouting?: ManagedHarnessRouting
  readonly model?: string
  readonly modelRouting?: ModelRoutingSettings
  readonly routeCooldown?: StageRouteCooldownTracker
}

function requireTicketHarness(harness: HarnessId): void {
  if (harness === 'opencode') {
    const ready = requireOpenCode2()
    if (!ready.ok) throw new Error(ready.error.detail)
  } else if (harness === 'claude') {
    const ready = requireClaudeReady()
    if (!ready.ok) throw new Error(ready.error.detail)
  } else if (harness === 'pi') {
    const ready = requirePiBinary()
    if (!ready.ok) throw new Error(ready.error.detail)
  } else if (harness === 'codex') {
    const ready = requireCodexBinary()
    if (!ready.ok) throw new Error(ready.error.detail)
  } else {
    try {
      execFileSync('omp', ['--version'], { stdio: 'ignore' })
    } catch {
      throw new Error('找不到可用的 omp CLI；ticket worker 未认领任务')
    }
  }
}

/** 构造 managed 执行器；供统一 serve 与模型路由测试共用同一启动预检。 */
export async function createManagedTicketWorker(
  selection: ManagedWorkerSelection = {},
): Promise<ManagedWorkflowWorker> {
  const harnessRouting =
    selection.harnessRouting ?? loadManagedHarnessRouting(selection.harness, process.env)
  const model = resolveOptionalModel(selection.model, process.env.KEEL_MODEL)
  if (!model.ok) throw new Error(model.error.detail)
  const routing =
    selection.modelRouting === undefined
      ? loadModelRoutingSettings(process.env)
      : ok(selection.modelRouting)
  if (!routing.ok) throw new Error(routing.error.detail)
  const modelRouting = routing.value
  const override = model.value
  const { defaultHarness, stages } = harnessRouting
  const harnessFor = (stage: TimeoutStage) => stages[stage] ?? defaultHarness
  const harnesses = new Set([defaultHarness, ...TIMEOUT_STAGES.map(harnessFor)])
  for (const harness of harnesses) {
    const preflight = preflightModelRouting({
      harness,
      routing: modelRouting,
      ...(override === undefined ? {} : { override }),
    })
    if (!preflight.ok) throw new Error(preflight.error.detail)
  }
  const routeCooldown = selection.routeCooldown ?? new StageRouteCooldownTracker()
  const workers = new Map<HarnessId, ReturnType<typeof createIsolatedTicketWorker>>()
  for (const harness of harnesses) {
    requireTicketHarness(harness)
    workers.set(
      harness,
      createIsolatedTicketWorker({
        harness,
        ...(override === undefined ? {} : { model: override }),
        routing: modelRouting,
        descriptor: createHarnessAdapter(harness, undefined).describe(),
        routeCooldown,
      }),
    )
  }
  const workerFor = (harness: HarnessId) => {
    const worker = workers.get(harness)
    if (worker === undefined) throw new Error(`managed worker 未初始化 harness=${harness}`)
    return worker
  }
  const allowedProfiles = Object.keys(modelRouting.profiles?.profiles ?? {})
  const worker = {
    ...workerFor(defaultHarness),
    allowedProfiles,
    pullRequests: new GitHubProvider(),
  }
  if (harnesses.size === 1) return worker
  return {
    ...worker,
    plan: workerFor(harnessFor('plan')).plan,
    selectStage: (stage) => workerFor(harnessFor(stage)),
    maxRunMs: Math.max(
      MANAGED_STAGE_TIMEOUT_MS,
      ...TIMEOUT_STAGES.map((stage) => stageTimeoutsFor(modelRouting, harnessFor(stage))(stage)),
    ),
  }
}
