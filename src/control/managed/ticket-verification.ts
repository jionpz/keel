import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeError } from '../../contracts/errors.js'
import type { ManagedTicketStageInput } from '../../contracts/managed.js'
import type {
  ProjectCheck,
  ProjectCheckResult,
  ProjectVerificationProgress,
} from '../../contracts/project-verification.js'
import { DETERMINISTIC_STAGE_ZERO_USAGE, mergeUsage, ZERO_USAGE } from '../../contracts/types.js'
import type { ToolPolicyDocument } from '../../execution/tool-policy.js'
import type { ManagedTicketStageResult } from '../../generated/managed.js'
import { sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import { coversLocalProjectChecks } from '../../shared/project-verification.js'
import { verifyProjectCommit } from '../project-verification.js'
import { LOCAL_VERIFICATION_PROGRESS_EVENT } from './liveness-policy.js'
import {
  boundedStageTelemetry,
  STAGE_TELEMETRY_BUDGET_MS,
  writeRunningStageEvent,
} from './stage-progress-event.js'
import type { ManagedTicketStageWorker } from './ticket-gates.js'
import {
  normalizeStageResultCommitRefsForCleanHead,
  stageHasShellCapability,
  validateTicketStageResult,
} from './ticket-protocol.js'
import type { ManagedTicketClaim } from './ticket-store.js'
import { createTicketRepository, inspectTicketWorktree } from './ticket-workspace.js'

interface VerifyRequest {
  readonly claim: ManagedTicketClaim
  readonly stageId: string
  readonly stageInput: ManagedTicketStageInput
  readonly stageWorker: ManagedTicketStageWorker
  readonly configuredVerification: boolean
  readonly checks: readonly ProjectCheck[]
  readonly remoteChecks: readonly string[]
  readonly toolPolicy: ToolPolicyDocument
  readonly timeoutMs: number
}

interface Report {
  readonly context_id: string
  readonly execution_id: string
  readonly output_digest: string
}

export interface VerifyExecRun {
  readonly reports?: readonly Report[]
  readonly outcome: Awaited<ReturnType<ManagedTicketStageWorker['run']>>
  readonly projectResults: readonly ProjectCheckResult[] | null
  readonly projectEnvironmentFingerprint?: string | null
  readonly stageFailureCode?: string
  readonly stageFailureDetail?: string
}

function observeLocalChecks(branch: VerifyRequest) {
  const identity = {
    stageId: branch.stageId,
    executionId: branch.stageInput.attempt_id,
    controlGeneration: String(branch.claim.task.control_generation),
  }
  let queued = Promise.resolve()
  return {
    report(progress: ProjectVerificationProgress) {
      const enqueuedAt = performance.now()
      queued = queued
        .then(async () => {
          if (performance.now() - enqueuedAt > STAGE_TELEMETRY_BUDGET_MS) return
          await writeRunningStageEvent(
            branch.claim,
            branch.stageId,
            () => {
              const payload = { ...identity, phase: progress.phase, step: progress.step }
              if (progress.phase === 'finished') return { ...payload, exitCode: progress.exitCode }
              // 每条命令使用同一批检查的原始硬期限，进展不能给下一条命令续时。
              const remainingMs = Math.floor(progress.timeoutAt - performance.now())
              return remainingMs > 0 ? { ...payload, remainingMs } : null
            },
            LOCAL_VERIFICATION_PROGRESS_EVENT,
          )
        })
        .catch(() => {})
    },
    drain: () => boundedStageTelemetry(queued, undefined),
  }
}

async function runOne(branch: VerifyRequest): Promise<VerifyExecRun> {
  const {
    configuredVerification,
    checks,
    remoteChecks,
    toolPolicy,
    timeoutMs: verifyTimeoutMs,
  } = branch
  const {
    input_commit: inputCommit,
    workspace_path: workspace,
    stage_definition: verifyDefinition,
  } = branch.stageInput
  try {
    if (configuredVerification) {
      const localChecks = checks.filter((check) => check.kind === 'local')
      if (localChecks.length > 0 && !stageHasShellCapability(verifyDefinition, toolPolicy)) {
        return {
          outcome: {
            ok: false,
            error: makeError('PERMISSION_DENIED', 'verify 工具策略没有授予命令执行能力'),
            usage: ZERO_USAGE,
          },
          projectResults: null,
          stageFailureCode: 'PERMISSION_DENIED',
          stageFailureDetail: 'verify 工具策略没有授予命令执行能力',
        }
      }
      const progress = observeLocalChecks(branch)
      const verified = await verifyProjectCommit(
        {
          workspace,
          commit: inputCommit,
          checks: localChecks,
          signal: branch.stageInput.signal ?? new AbortController().signal,
          timeoutMs: verifyTimeoutMs,
          onProgress: progress.report,
        },
        branch.stageWorker.verifyProject,
      ).finally(progress.drain)
      if (!verified.ok) {
        return {
          outcome: { ok: false, error: verified.error, usage: ZERO_USAGE },
          projectResults: null,
        }
      }
      if (!coversLocalProjectChecks(checks, verified.value.checks)) {
        return {
          outcome: {
            ok: false,
            error: makeError('PROTOCOL_ERROR', '隔离执行器结果未覆盖已绑定的全部本地检查'),
            usage: ZERO_USAGE,
          },
          projectResults: null,
          stageFailureCode: 'VERIFICATION_EVIDENCE_MISSING',
          stageFailureDetail: '隔离执行器结果未覆盖已绑定的全部本地检查',
        }
      }
      const projectOutcome: ManagedTicketStageResult = {
        schema_version: '1.0',
        stage: 'verify',
        status: 'completed',
        summary: `隔离执行器已运行 ${localChecks.length} 条本地必要检查，${remoteChecks.length} 条远端检查由 PR 网关核验。`,
        worktree_head: inputCommit,
        checks: verified.value.checks.map((check) => ({
          command: JSON.stringify(check.argv),
          exit_code: check.exit_code,
          passed: check.exit_code === 0,
          output_digest: sha256Text(check.output_excerpt),
          output_excerpt: check.output_excerpt,
        })),
      }
      return {
        outcome: {
          ok: true,
          value: { usage: DETERMINISTIC_STAGE_ZERO_USAGE, output: projectOutcome },
        },
        projectResults: verified.value.checks,
        projectEnvironmentFingerprint: verified.value.environmentFingerprint,
      }
    }

    // flow:verify 与独立 review 并发运行时使用独立临时克隆检出，杜绝构建产物污染只读评审工作树。
    const tempParent = await mkdtemp(join(tmpdir(), 'keel-verify-'))
    const isolatedVerifyPath = join(tempParent, 'repo')
    try {
      await createTicketRepository(workspace, isolatedVerifyPath, 'keel-verify', inputCommit)
      const outcome = await branch.stageWorker.run({
        ...branch.stageInput,
        workspace_path: isolatedVerifyPath,
      })
      const isolatedAfter = await inspectTicketWorktree(isolatedVerifyPath)
      if (
        outcome.ok &&
        (!isolatedAfter.ok ||
          !isolatedAfter.value.clean ||
          isolatedAfter.value.head !== inputCommit)
      ) {
        const failureDetail = !isolatedAfter.ok
          ? isolatedAfter.error.detail
          : !isolatedAfter.value.clean
            ? 'verify 隔离工作树在检查后遗留未清理改动'
            : `verify 期间隔离工作区 HEAD（${isolatedAfter.value.head}）偏离输入提交（${inputCommit}）`
        const failureStageCode = !isolatedAfter.ok
          ? isolatedAfter.error.kind
          : !isolatedAfter.value.clean
            ? 'WORKTREE_DIRTY'
            : 'STALE_EVIDENCE'
        return {
          outcome: {
            ok: false,
            error: makeError(
              !isolatedAfter.ok
                ? isolatedAfter.error.kind
                : !isolatedAfter.value.clean
                  ? 'WORKSPACE_ERROR'
                  : 'STALE_EVIDENCE',
              failureDetail,
            ),
            usage: outcome.value.usage,
          },
          projectResults: null,
          stageFailureCode: failureStageCode,
          stageFailureDetail: failureDetail,
        }
      }
      return { outcome, projectResults: null }
    } finally {
      await rm(tempParent, { recursive: true, force: true }).catch(() => undefined)
    }
  } catch (error) {
    return {
      outcome: {
        ok: false,
        error: makeError(
          'HARNESS_UNAVAILABLE',
          error instanceof Error ? error.message : 'verify worker 启动失败',
        ),
        usage: ZERO_USAGE,
      },
      projectResults: null,
    }
  }
}

/** 每份报告在同一候选上独立取证。任一报告不通过，整组不得交付。 */
export async function runVerificationReports(input: VerifyRequest): Promise<VerifyExecRun> {
  const parent = input.stageInput
  const gate = parent.package.obligations.independent_gates.find((g) => g.stage === 'verify')
  const independentCount = gate?.required_reports_by_size?.[parent.package.route.size]
  if (!independentCount) throw new Error('固定包未声明独立验证份数')
  if (input.configuredVerification && gate?.allow_deterministic_project_contract !== true) {
    throw new Error('固定包未授权项目级确定性检查替代验证报告')
  }
  // 项目契约是一组由控制面选定并隔离执行的机器检查，不是同质模型报告。
  // 同一批命令只运行一次；不生成虚构的独立上下文，明确配置的多条检查仍逐一执行。
  const count = input.configuredVerification ? 1 : independentCount
  const runs = await Promise.all(
    Array.from({ length: count }, async (_, index) => {
      const context_id = index === 0 ? parent.context.context_id : randomUUID()
      const attempt_id = index === 0 ? parent.attempt_id : randomUUID()
      const execution = parent.execution
      const execution_id =
        index === 0
          ? (execution?.execution_id ?? attempt_id)
          : sha256CanonicalJson({ parent: execution?.execution_id ?? parent.attempt_id, index })
      const run = await runOne({
        ...input,
        stageInput: {
          ...parent,
          attempt_id,
          resume_session_ref: undefined,
          context: { ...parent.context, context_id },
          ...(execution === undefined || index === 0
            ? {}
            : {
                execution: {
                  ...execution,
                  execution_id,
                  ...(execution.jstack_state_dir
                    ? { jstack_state_dir: `${execution.jstack_state_dir}-${index}` }
                    : {}),
                },
              }),
        },
      })
      return { run, context_id, execution_id }
    }),
  )
  const usage = runs.reduce(
    (sum, { run: { outcome } }) =>
      mergeUsage(sum, outcome.ok ? outcome.value.usage : outcome.usage),
    ZERO_USAGE,
  )
  const summaries: Report[] = []
  const outputs: ManagedTicketStageResult[] = []
  for (const { run, context_id, execution_id } of runs) {
    const { outcome } = run
    if (!outcome.ok) return { ...run, outcome: { ...outcome, usage } }
    const rawOutput = outcome.value.output
    const normalizedReport = normalizeStageResultCommitRefsForCleanHead(
      rawOutput,
      parent.input_commit,
    )
    const output = normalizedReport.result
    if (count > 1) {
      const parsed = validateTicketStageResult(output)
      if (!parsed.ok || output.stage !== 'verify') {
        return {
          outcome: {
            ok: false,
            error: makeError('PROTOCOL_ERROR', '独立验证报告不符合阶段协议'),
            usage,
          },
          projectResults: null,
        }
      }
      if (
        output.status === 'completed' &&
        (output.worktree_head !== parent.input_commit ||
          (!input.configuredVerification && !output.checks?.length))
      ) {
        const code = !output.checks?.length ? 'VERIFICATION_EVIDENCE_MISSING' : 'STALE_EVIDENCE'
        const detail = '独立验证报告缺少当前提交或真实命令证据'
        return {
          outcome: { ok: false, error: makeError('STALE_EVIDENCE', detail), usage },
          projectResults: null,
          stageFailureCode: code,
          stageFailureDetail: detail,
        }
      }
    }
    summaries.push({ context_id, execution_id, output_digest: sha256CanonicalJson(output) })
    outputs.push(output)
  }
  const firstEntry = runs[0]
  if (firstEntry === undefined) throw new Error('独立验证结果为空')
  const primary = firstEntry.run
  if (count === 1 || !primary.outcome.ok) return { ...primary, reports: summaries }
  const rejected = outputs.findIndex(
    (o) => o.status !== 'completed' || o.requested_action || o.decision,
  )
  const failed = outputs.findIndex((o) => o.checks?.some((c) => !c.passed || c.exit_code !== 0))
  const selectedIndex = rejected >= 0 ? rejected : failed >= 0 ? failed : 0
  const selected = (runs[selectedIndex] ?? firstEntry).run
  if (!selected.outcome.ok) return selected
  const output = selected.outcome.value.output
  // 负面验收结论不能被另一份报告的同名正面结论覆盖。
  const byId = new Map<
    string,
    NonNullable<ManagedTicketStageResult['obligation_verifications']>[number]
  >()
  for (const item of outputs.flatMap((o) => o.obligation_verifications ?? [])) {
    if (byId.get(item.obligation_id)?.status !== 'unsatisfied') byId.set(item.obligation_id, item)
  }
  const combined =
    input.configuredVerification || rejected >= 0
      ? output
      : {
          ...output,
          checks: outputs.flatMap((o) => o.checks ?? []),
          ...(byId.size ? { obligation_verifications: [...byId.values()] } : {}),
        }
  return {
    ...selected,
    reports: summaries,
    outcome: { ok: true, value: { ...selected.outcome.value, usage, output: combined } },
  }
}
