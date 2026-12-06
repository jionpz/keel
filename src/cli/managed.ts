/** managed 调查、ticket、workflow、决策与动作网关的 CLI 接线。 */

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { ok } from '../contracts/errors.js'
import {
  type ManagedActionGatewayDeps,
  reconcileAction,
  reconcileUncertainActions,
  runActionGatewayOnce,
} from '../control/managed/action-gateway.js'
import { listActions, retryAction } from '../control/managed/action-store.js'
import {
  AUTOMATION_SCOPES,
  type AutomationScope,
  createAutomationToken,
  listAutomationTokens,
  revokeAutomationToken,
} from '../control/managed/automation-token-store.js'
import {
  type ManagedCheckGatewayDeps,
  runCheckGatewayOnce,
} from '../control/managed/check-gateway.js'
import { reconcileManagedPullRequest } from '../control/managed/check-reconcile.js'
import {
  answerCheckReobservation,
  requestCheckReobservation,
} from '../control/managed/check-recovery.js'
import { listCheckEvidence } from '../control/managed/check-store.js'
import {
  answerManagedTicketDecision,
  listDelegationPolicies,
  overrideManagedTicketDecision,
  publishDelegationPolicy,
  revokeDelegationPolicy,
} from '../control/managed/decision-store.js'
import {
  createProjectMemorySummary,
  getProjectMemoryState,
  type MemoryRegressionCase,
  promoteHumanAnswerToProjectRule,
  publishProjectMemorySummary,
  rejectProjectMemorySummary,
  retrieveProjectMemory,
  rollbackProjectMemorySummary,
} from '../control/managed/memory-store.js'
import {
  type ManagedPrDecisionKind,
  resolveManagedPrDecision,
} from '../control/managed/pr-decision-control.js'
import {
  createManagedInvestigation,
  listManagedQuestions,
  tickManaged,
} from '../control/managed/runtime.js'
import { answerManagedQuestion, getManagedTask } from '../control/managed/store.js'
import {
  cancelManagedTicket,
  pauseManagedTicket,
  resumeManagedTicket,
} from '../control/managed/ticket-control.js'
import {
  createManagedTicketTask,
  getManagedTicket,
  type ManagedTicketWorker,
  tickManagedTicket,
} from '../control/managed/ticket-runtime.js'
import { listManagedTicketStages } from '../control/managed/ticket-store.js'
import { runTicketTianwen, tickPendingTicketTianwen } from '../control/managed/ticket-tianwen.js'
import { cancelManagedWorkflow } from '../control/managed/workflow-control.js'
import {
  commitManagedWorkflowPlan,
  createManagedWorkflow,
  getManagedWorkflowProjection,
  listManagedWorkflowProjections,
  type ManagedWorkflowWorker,
  retryManagedWorkflow,
  tickManagedWorkflow,
} from '../control/managed/workflow-runtime.js'
import { requireClaudeReady } from '../execution/adapters/claude-code.js'
import { requireCodexBinary } from '../execution/adapters/codex.js'
import { requirePiBinary } from '../execution/adapters/pi.js'
import {
  createIsolatedManagedInference,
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
import { asRole } from '../fact/db.js'
import { GitCliPushGateway } from '../fact/git-push.js'
import { GitHubProvider } from '../fact/github-provider.js'
import { parseRemoteUrl } from '../fact/github-remote.js'
import type { DelegationPolicyVersion } from '../generated/managed.js'
import { createStopToken, interruptibleSleep } from '../ingress/poller.js'
import { MANAGED_STAGE_TIMEOUT_MS } from '../shared/managed-limits.js'
import { parseReviewReworkConfig } from '../shared/review-config.js'
import {
  createHarnessAdapter,
  type HarnessId,
  resolveHarness,
  resolveOptionalModel,
} from './harness-options.js'
import { loadManagedHarnessRouting, type ManagedHarnessRouting } from './managed-harness-routing.js'
import {
  findManagedIssueWorkflowStatus,
  managedIngressPreflight,
  runManagedIssue,
} from './managed-ingress.js'
import { loadGithubRepos } from './poller.js'
import { githubPrGatewaysFromEnv } from './pr-gateways.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type FlagValue = string | true

/** 严格读取当前子命令的选项；拒绝位置参数、未知项、重复项和缺值。 */
function parseFlags(
  argv: readonly string[],
  allowed: readonly string[],
  booleanFlags: readonly string[] = [],
): Map<string, FlagValue> {
  const flags = new Map<string, FlagValue>()
  const known = new Set(allowed)
  const booleans = new Set(booleanFlags)
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? ''
    if (!arg.startsWith('--')) throw new Error(`不接受位置参数：${arg}`)
    const name = arg.slice(2)
    if (!known.has(name)) throw new Error(`未知选项：${arg}`)
    if (flags.has(name)) throw new Error(`选项重复：${arg}`)
    if (booleans.has(name)) {
      flags.set(name, true)
      continue
    }
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`${arg} 缺少值`)
    if (value.trim() === '') throw new Error(`${arg} 不能为空`)
    flags.set(name, value)
    i++
  }
  return flags
}

function required(flags: Map<string, FlagValue>, name: string): string {
  const value = flags.get(name)
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`缺少 --${name} 或值为空`)
  return value.trim()
}

function optional(flags: Map<string, FlagValue>, name: string): string | undefined {
  const value = flags.get(name)
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`--${name} 需要非空值`)
  return value.trim()
}

function uuid(value: string, label: string): string {
  if (!UUID.test(value)) throw new Error(`${label} 必须是 UUID：${value}`)
  return value
}

function positiveInteger(value: string, label: string): number {
  if (!/^\d+$/.test(value)) throw new Error(`${label} 必须是正整数：${value}`)
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed <= 0)
    throw new Error(`${label} 必须是安全范围内的正整数：${value}`)
  return parsed
}

function nonNegativeInteger(value: string, label: string): number {
  if (!/^\d+$/.test(value)) throw new Error(`${label} 必须是非负整数：${value}`)
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 0)
    throw new Error(`${label} 必须是安全范围内的非负整数：${value}`)
  return parsed
}

function readMemoryRegression(path: string): MemoryRegressionCase[] {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  const rawCases =
    typeof parsed === 'object' && parsed !== null && 'cases' in parsed
      ? (parsed as { cases?: unknown }).cases
      : parsed
  if (!Array.isArray(rawCases)) throw new Error('回归文件必须是数组或 {"cases": [...]}')
  return rawCases.map((value, index) => {
    if (typeof value !== 'object' || value === null)
      throw new Error(`回归用例 ${index + 1} 必须是对象`)
    const query = (value as { query?: unknown }).query
    const decisionKey = (value as { decision_key?: unknown }).decision_key
    const expected = (value as { expected_decision_ids?: unknown }).expected_decision_ids
    if (typeof query !== 'string' || query.trim() === '')
      throw new Error(`回归用例 ${index + 1} 缺少 query`)
    if (decisionKey !== undefined && typeof decisionKey !== 'string')
      throw new Error(`回归用例 ${index + 1} 的 decision_key 非法`)
    if (
      !Array.isArray(expected) ||
      !expected.every((id): id is string => typeof id === 'string' && UUID.test(id))
    )
      throw new Error(`回归用例 ${index + 1} 的 expected_decision_ids 必须是 UUID 数组`)
    return {
      query: query.trim(),
      ...(decisionKey === undefined ? {} : { decision_key: decisionKey }),
      expected_decision_ids: expected,
    }
  })
}

function readJsonFile(path: string, label: string): unknown {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    throw new Error(`${label} 不存在或不可读：${path}`)
  }
  if (Buffer.byteLength(text) > 2 * 1024 * 1024) throw new Error(`${label} 超过 2MiB`)
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new Error(`${label} 不是合法 JSON：${path}`)
  }
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2))
}

function reportFailure(error: unknown): void {
  console.error(`managed: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}

/** 处理 managed 子命令；连接池由统一 CLI dispatch 生命周期关闭。 */
export async function managedMain(argv: readonly string[]): Promise<void> {
  try {
    const [command, ...rest] = argv
    if (command === '--help' || command === '-h' || command === undefined) {
      console.log(`JT-02 jstack managed 只读调查
investigate --repo UUID --question TEXT --package FILE
status TASK_UUID
questions [--task TASK_UUID]
answer QUESTION_UUID --text TEXT（必须精确匹配请求选项）
worker [--once] [--interval MS] [--task TASK_UUID] [--harness omp|claude|pi|codex] [--model ID]
ticket-create --repo UUID --package FILE --worktree PATH [--baseline SHA]
ticket-status TASK_UUID
ticket-stages TASK_UUID
ticket-tick [--task TASK_UUID] [--harness omp|claude|pi|codex] [--model ID]
ticket-worker [--once] [--interval MS] [--task TASK_UUID] [--harness omp|claude|pi|codex] [--model ID]
ticket-answer REQUEST_UUID --revision N --option OPTION_ID
ticket-override REQUEST_UUID --revision N --option OPTION_ID --reason TEXT
ticket-pr-decide TASK_UUID --decision approve|reject|rework --head-sha SHA [--feedback TEXT] [--reason TEXT]
ticket-pause TASK_UUID --reason TEXT
ticket-cancel TASK_UUID --reason TEXT
ticket-resume TASK_UUID [--adopt-commit | --reset-worktree | --reverify] [--expand-scope PATH[,PATH...]]
ticket-tianwen REQUEST_UUID [--revision N] [--harness omp|claude|pi|codex] [--model ID]
policy-list --project UUID
policy-publish FILE --owner OWNER --confirm
policy-revoke POLICY_UUID --owner OWNER --reason TEXT --confirm
workflow-create --repo UUID --package FILE --worktree-root PATH --scope PATH[,PATH] --request TEXT [--issue REF] [--baseline SHA]
workflow-plan --workflow UUID --plan FILE [--replan]
workflow-status WORKFLOW_UUID
workflow-list
workflow-retry --workflow UUID [--node NODE_KEY]
workflow-cancel --workflow UUID --graph-version N --reason TEXT
workflow-tick [--workflow UUID] [--harness omp|claude|pi|codex] [--model ID]
workflow-worker [--once] [--interval MS] [--workflow UUID] [--harness omp|claude|pi|codex] [--model ID]
issue-redrive --issue OWNER/REPO#NUMBER
action-list [--task TASK_UUID]
action-gateway [--once] [--interval MS] [--reconcile] [--check-timeout-ms MS]
action-reconcile [--id OUTBOX_UUID] [--once] [--interval MS]
action-retry OUTBOX_UUID
action-check-gateway [--once] [--interval MS]
action-checks [--task TASK_UUID] [--id TARGET_UUID]
action-check-reconcile TARGET_UUID
action-check-reobserve TARGET_UUID [--request UUID --revision N --option OPTION]
memory-status PROJECT_UUID
memory-summary PROJECT_UUID --generated-by TEXT [--model-version TEXT]
memory-publish SUMMARY_UUID --project UUID --epoch N [--regression FILE]
memory-reject SUMMARY_UUID --project UUID [--reason TEXT]
memory-rollback SUMMARY_UUID --project UUID --epoch N --reason TEXT
memory-retrieve PROJECT_UUID --query TEXT [--key DECISION_KEY] [--request UUID] [--budget-entries N] [--budget-tokens N]
memory-promote REQUEST_UUID --revision N --key DECISION_KEY [--statement TEXT] [--valid-from TIME] [--valid-until TIME] [--supersedes UUID]
调查模式的天问只在 E3 明确决定或 E1 可逆默认范围内自动答复。
policy-* 是本机 owner 的显式授权入口；天问和执行 worker 没有调用路径。
KEEL_MANAGED_HARNESS_ROUTING_FILE 可指定阶段 Harness；--harness 显式覆盖。
workflow 模式由 jstack 规划 XS/S/M/L/XL 依赖图，每个节点仍按固定包完成
execute→verify→review→land；阶段执行器不 push，
受控 action gateway 创建 PR，check gateway 在准确 SHA 的必需检查通过后推进 pr_ready。`)
      return
    }
    switch (command) {
      case 'investigate': {
        const flags = parseFlags(rest, ['repo', 'question', 'package'])
        const repoId = uuid(required(flags, 'repo'), '--repo')
        const question = required(flags, 'question')
        const packagePath = required(flags, 'package')
        const result = await createManagedInvestigation(repoId, question, packagePath)
        if (!result.ok) throw new Error(result.error.detail)
        console.log(result.value)
        return
      }
      case 'status': {
        if (rest.length !== 1) throw new Error('用法：managed status <task UUID>')
        const task = await getManagedTask(uuid(rest[0] ?? '', 'task ID'))
        if (task === null) throw new Error('找不到 managed task')
        printJson(task)
        return
      }
      case 'questions': {
        const flags = parseFlags(rest, ['task'])
        const taskId = optional(flags, 'task')
        printJson(
          await listManagedQuestions(taskId === undefined ? undefined : uuid(taskId, '--task')),
        )
        return
      }
      case 'answer': {
        if (rest[0]?.startsWith('--'))
          throw new Error('用法：managed answer <question UUID> --text <text>')
        const questionId = uuid(rest[0] ?? '', 'question ID')
        const flags = parseFlags(rest.slice(1), ['text'])
        const result = await answerManagedQuestion(questionId, required(flags, 'text'))
        if (!result.ok) throw new Error(result.error.detail)
        console.log(result.value)
        return
      }
      case 'worker':
        await runWorker(rest)
        return
      case 'ticket-create': {
        const flags = parseFlags(rest, ['repo', 'package', 'worktree', 'baseline'])
        const repoId = uuid(required(flags, 'repo'), '--repo')
        const packagePath = required(flags, 'package')
        const worktreePath = required(flags, 'worktree')
        const baseline = optional(flags, 'baseline')
        const result = await createManagedTicketTask(repoId, packagePath, worktreePath, {
          ...(baseline === undefined ? {} : { baselineCommit: baseline }),
        })
        if (!result.ok) throw new Error(result.error.detail)
        console.log(result.value)
        return
      }
      case 'ticket-status': {
        if (rest.length !== 1) throw new Error('用法：managed ticket-status <task UUID>')
        const task = await getManagedTicket(uuid(rest[0] ?? '', 'task ID'))
        if (!task.ok) throw new Error(task.error.detail)
        printJson(task.value)
        return
      }
      case 'ticket-stages': {
        if (rest.length !== 1) throw new Error('用法：managed ticket-stages <task UUID>')
        printJson(await listManagedTicketStages(uuid(rest[0] ?? '', 'task ID')))
        return
      }
      case 'ticket-tick':
        await runTicketTick(rest)
        return
      case 'ticket-worker':
        await runTicketWorker(rest)
        return
      case 'ticket-tianwen': {
        if (rest[0]?.startsWith('--'))
          throw new Error('用法：managed ticket-tianwen <request UUID> [--revision N]')
        const requestId = uuid(rest[0] ?? '', 'request ID')
        const flags = parseFlags(rest.slice(1), ['revision', 'harness', 'model'])
        const revisionRaw = optional(flags, 'revision')
        const worker = await createTicketWorker(flags)
        if (worker.decide === undefined) throw new Error('当前 harness 没有天问 runner')
        const task = await asRole('keel_control', (c) =>
          c.query<{ pending_decision_revision: number }>(
            `SELECT pending_decision_revision FROM managed_ticket_task
             WHERE pending_decision_id=$1`,
            [requestId],
          ),
        )
        const revision =
          revisionRaw === undefined
            ? task.rows[0]?.pending_decision_revision
            : positiveInteger(revisionRaw, '--revision')
        if (revision === undefined) throw new Error('找不到该请求对应的 ticket task')
        const result = await runTicketTianwen(worker.decide, requestId, revision)
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'ticket-answer': {
        if (rest[0]?.startsWith('--'))
          throw new Error('用法：managed ticket-answer <request UUID> --revision N --option OPTION')
        const requestId = uuid(rest[0] ?? '', 'request ID')
        const flags = parseFlags(rest.slice(1), ['revision', 'option'])
        const revision = positiveInteger(required(flags, 'revision'), '--revision')
        const optionId = required(flags, 'option')
        const result = await answerManagedTicketDecision(
          requestId,
          revision,
          optionId,
          new Date().toISOString(),
        )
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'ticket-override': {
        if (rest[0]?.startsWith('--'))
          throw new Error(
            '用法：managed ticket-override <request UUID> --revision N --option OPTION --reason TEXT',
          )
        const requestId = uuid(rest[0] ?? '', 'request ID')
        const flags = parseFlags(rest.slice(1), ['revision', 'option', 'reason'])
        const result = await overrideManagedTicketDecision(
          requestId,
          positiveInteger(required(flags, 'revision'), '--revision'),
          required(flags, 'option'),
          required(flags, 'reason'),
          new Date().toISOString(),
        )
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'ticket-pause': {
        if (rest[0]?.startsWith('--'))
          throw new Error('用法：managed ticket-pause <task UUID> --reason TEXT')
        const taskId = uuid(rest[0] ?? '', 'task ID')
        const flags = parseFlags(rest.slice(1), ['reason'])
        const result = await pauseManagedTicket(
          taskId,
          required(flags, 'reason'),
          new Date().toISOString(),
        )
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'ticket-cancel': {
        if (rest[0]?.startsWith('--'))
          throw new Error('用法：managed ticket-cancel <task UUID> --reason TEXT')
        const taskId = uuid(rest[0] ?? '', 'task ID')
        const flags = parseFlags(rest.slice(1), ['reason'])
        const result = await cancelManagedTicket(
          taskId,
          required(flags, 'reason'),
          new Date().toISOString(),
        )
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'ticket-resume': {
        if (rest.length === 0 || rest[0]?.startsWith('--'))
          throw new Error(
            '用法：managed ticket-resume <task UUID> [--adopt-commit | --reset-worktree | --reverify] [--expand-scope PATH[,PATH...]]',
          )
        const taskId = uuid(rest[0] ?? '', 'task ID')
        const flags = parseFlags(
          rest.slice(1),
          ['adopt-commit', 'reset-worktree', 'reverify', 'expand-scope'],
          ['adopt-commit', 'reset-worktree', 'reverify'],
        )
        const adoptCommit = flags.has('adopt-commit')
        const resetWorktree = flags.has('reset-worktree')
        const reverify = flags.has('reverify')
        if ([adoptCommit, resetWorktree, reverify].filter(Boolean).length > 1) {
          throw new Error('--adopt-commit、--reset-worktree 与 --reverify 不能同时使用')
        }
        const expandRaw = optional(flags, 'expand-scope')
        const expandScope =
          expandRaw === undefined
            ? undefined
            : expandRaw
                .split(',')
                .map((entry) => entry.trim())
                .filter((entry) => entry.length > 0)
        if (expandScope !== undefined && expandScope.length === 0) {
          throw new Error('--expand-scope 至少需要指定一个相对路径')
        }
        const mode = adoptCommit
          ? 'adopt-commit'
          : resetWorktree
            ? 'reset-worktree'
            : reverify
              ? 'reverify'
              : 'default'
        const result = await resumeManagedTicket(taskId, new Date().toISOString(), {
          mode,
          ...(expandScope === undefined ? {} : { expandScope }),
        })
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'ticket-pr-decide': {
        if (rest[0]?.startsWith('--'))
          throw new Error(
            '用法：managed ticket-pr-decide <task UUID> --decision approve|reject|rework --head-sha SHA [--feedback TEXT] [--reason TEXT]',
          )
        const taskId = uuid(rest[0] ?? '', 'task ID')
        const flags = parseFlags(rest.slice(1), ['decision', 'head-sha', 'feedback', 'reason'])
        const rawDecision = required(flags, 'decision')
        if (rawDecision !== 'approve' && rawDecision !== 'reject' && rawDecision !== 'rework') {
          throw new Error('--decision 必须是 approve | reject | rework')
        }
        const headSha = required(flags, 'head-sha')
        const feedback = optional(flags, 'feedback')
        const reason = optional(flags, 'reason')
        const reviewRework = parseReviewReworkConfig(process.env)
        if (!reviewRework.ok) throw new Error(reviewRework.error.detail)
        const result = await resolveManagedPrDecision({
          taskId,
          decision: rawDecision as ManagedPrDecisionKind,
          headSha,
          ...(feedback === undefined ? {} : { feedback }),
          ...(reason === undefined ? {} : { reason }),
          maxPrReworkRounds: reviewRework.value.maxRounds,
          ...githubPrGatewaysFromEnv(),
          now: new Date().toISOString(),
        })
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'policy-list': {
        const flags = parseFlags(rest, ['project'])
        printJson(await listDelegationPolicies(uuid(required(flags, 'project'), '--project')))
        return
      }
      case 'policy-publish': {
        if (rest[0]?.startsWith('--'))
          throw new Error('用法：managed policy-publish <policy JSON> --owner OWNER --confirm')
        const flags = parseFlags(rest.slice(1), ['owner', 'confirm'], ['confirm'])
        if (!flags.has('confirm')) throw new Error('policy-publish 需要显式 --confirm')
        const body = readJsonFile(rest[0] ?? '', 'delegation policy')
        if (typeof body !== 'object' || body === null || Array.isArray(body))
          throw new Error('delegation policy 必须是 JSON 对象')
        const result = await publishDelegationPolicy(
          body as DelegationPolicyVersion,
          required(flags, 'owner'),
          new Date().toISOString(),
        )
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'policy-revoke': {
        if (rest[0]?.startsWith('--'))
          throw new Error(
            '用法：managed policy-revoke <policy UUID> --owner OWNER --reason TEXT --confirm',
          )
        const policyId = uuid(rest[0] ?? '', 'policy ID')
        const flags = parseFlags(rest.slice(1), ['owner', 'reason', 'confirm'], ['confirm'])
        if (!flags.has('confirm')) throw new Error('policy-revoke 需要显式 --confirm')
        const result = await revokeDelegationPolicy(
          policyId,
          required(flags, 'owner'),
          required(flags, 'reason'),
          new Date().toISOString(),
        )
        if (!result.ok) throw new Error(result.error.detail)
        printJson({ revoked: policyId })
        return
      }
      case 'workflow-create': {
        const flags = parseFlags(
          rest,
          ['repo', 'package', 'worktree-root', 'scope', 'request', 'issue', 'baseline'],
          [],
        )
        const scopePaths = required(flags, 'scope')
          .split(',')
          .map((entry) => entry.trim())
          .filter((entry) => entry !== '')
        if (scopePaths.length === 0) throw new Error('--scope 至少需要一个路径')
        const baseline = optional(flags, 'baseline')
        const issue = optional(flags, 'issue')
        const result = await createManagedWorkflow(
          uuid(required(flags, 'repo'), '--repo'),
          required(flags, 'package'),
          required(flags, 'request'),
          {
            scopePaths,
            worktreeRoot: required(flags, 'worktree-root'),
            ...(baseline === undefined ? {} : { baselineCommit: baseline }),
            ...(issue === undefined ? {} : { externalIssue: issue }),
          },
        )
        if (!result.ok) throw new Error(result.error.detail)
        console.log(result.value)
        return
      }
      case 'workflow-plan': {
        const flags = parseFlags(rest, ['workflow', 'plan', 'replan'], ['replan'])
        const result = await commitManagedWorkflowPlan(
          uuid(required(flags, 'workflow'), '--workflow'),
          readJsonFile(required(flags, 'plan'), 'route plan'),
          flags.has('replan'),
        )
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'workflow-status': {
        if (rest.length !== 1) throw new Error('用法：managed workflow-status <workflow UUID>')
        const result = await getManagedWorkflowProjection(uuid(rest[0] ?? '', 'workflow ID'))
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'workflow-list':
        printJson(await listManagedWorkflowProjections())
        return
      case 'workflow-cancel': {
        const flags = parseFlags(rest, ['workflow', 'graph-version', 'reason'])
        const version = required(flags, 'graph-version')
        if (!/^(0|[1-9]\d*)$/.test(version)) throw new Error('graph-version 必须是非负整数')
        const result = await cancelManagedWorkflow(
          uuid(required(flags, 'workflow'), 'workflow ID'),
          Number(version),
          required(flags, 'reason'),
          new Date().toISOString(),
        )
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'workflow-retry': {
        const flags = parseFlags(rest, ['workflow', 'node'])
        const nodeKey = optional(flags, 'node')
        const result = await retryManagedWorkflow(
          uuid(required(flags, 'workflow'), '--workflow'),
          nodeKey,
        )
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'workflow-tick':
        await runWorkflowTick(rest)
        return
      case 'workflow-worker':
        await runWorkflowWorker(rest)
        return
      case 'issue-redrive': {
        const flags = parseFlags(rest, ['issue'])
        const ref = required(flags, 'issue')
        const matched = /^([^/#]+\/[^/#]+)#([1-9][0-9]*)$/.exec(ref)
        if (matched === null) {
          throw new Error('--issue 必须为 OWNER/REPO#NUMBER 格式')
        }
        const slug = matched[1] ?? ''
        const issueNumber = Number(matched[2])
        const repos = await loadGithubRepos()
        const repo = repos.find((candidate) => {
          const parsed = parseRemoteUrl(candidate.remote_url)
          return (
            parsed.ok &&
            `${parsed.value.owner}/${parsed.value.repo}`.toLowerCase() === slug.toLowerCase()
          )
        })
        if (repo === undefined) {
          throw new Error(`找不到已注册的 managed GitHub 仓库：${slug}`)
        }
        const existingStatus = await findManagedIssueWorkflowStatus(repo.id, ref)
        if (existingStatus !== undefined && existingStatus !== 'CANCELLED') {
          throw new Error(
            `issue ${ref} 当前存在 ${existingStatus} 工作流；请先使用 workflow-retry 或 workflow-cancel`,
          )
        }
        const preflight = await managedIngressPreflight(repo, process.env)
        if (!preflight.ok) throw new Error(preflight.error.detail)
        const provider = new GitHubProvider()
        const driven = await runManagedIssue(
          {
            issueUrl: `https://github.com/${slug}/issues/${issueNumber}`,
            repoId: repo.id,
            label: repo.issue_label,
            managed: {
              externalRef: ref,
              issueNumber,
              remoteUrl: repo.remote_url,
              routePackagePath: preflight.value.routePackagePath,
              scopePaths: preflight.value.scopePaths,
              ...(preflight.value.worktreeRoot === undefined
                ? {}
                : { worktreeRoot: preflight.value.worktreeRoot }),
            },
          },
          {
            getIssue: (remoteUrl, num) => provider.getIssue(remoteUrl, num),
            listIssueComments: (remoteUrl, num) => provider.listIssueComments(remoteUrl, num),
          },
        )
        if (!driven.ok) throw new Error(driven.error.detail)
        printJson({ issue: ref, ...driven.value })
        return
      }
      case 'action-list': {
        const flags = parseFlags(rest, ['task'])
        const taskId = optional(flags, 'task')
        printJson(await listActions(taskId === undefined ? undefined : uuid(taskId, '--task')))
        return
      }
      case 'action-checks': {
        const flags = parseFlags(rest, ['task', 'id'])
        const taskRaw = optional(flags, 'task')
        const targetRaw = optional(flags, 'id')
        printJson(
          await listCheckEvidence({
            ...(taskRaw === undefined ? {} : { taskId: uuid(taskRaw, '--task') }),
            ...(targetRaw === undefined ? {} : { targetId: uuid(targetRaw, '--id') }),
          }),
        )
        return
      }
      case 'action-check-reconcile': {
        if (rest.length !== 1) throw new Error('用法：managed action-check-reconcile <target UUID>')
        const result = await reconcileManagedPullRequest(
          uuid(rest[0] ?? '', 'target ID'),
          new GitHubProvider(),
        )
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'action-check-reobserve': {
        const targetId = uuid(rest[0] ?? '', 'target ID')
        const flags = parseFlags(rest.slice(1), ['request', 'revision', 'option'])
        if (flags.size === 0) {
          const result = await requestCheckReobservation(targetId, new Date().toISOString())
          if (!result.ok) throw new Error(result.error.detail)
          printJson(result.value)
          return
        }
        const optionId = required(flags, 'option')
        if (optionId !== 'option-1' && optionId !== 'option-2')
          throw new Error('--option 必须是 option-1 或 option-2')
        const result = await answerCheckReobservation(
          {
            targetId,
            requestId: uuid(required(flags, 'request'), '--request'),
            revision: positiveInteger(required(flags, 'revision'), '--revision'),
            optionId,
          },
          new GitHubProvider(),
        )
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'action-gateway':
        await runActionGateway(rest)
        return
      case 'action-check-gateway':
        await runActionCheckGateway(rest)
        return
      case 'action-reconcile':
        await runActionReconcile(rest)
        return
      case 'action-retry': {
        if (rest.length !== 1) throw new Error('用法：managed action-retry <outbox UUID>')
        const result = await retryAction(uuid(rest[0] ?? '', 'outbox ID'), new Date().toISOString())
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'memory-status': {
        if (rest.length !== 1) throw new Error('用法：managed memory-status <project UUID>')
        const result = await getProjectMemoryState(uuid(rest[0] ?? '', 'project ID'))
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'memory-summary': {
        if (rest[0]?.startsWith('--'))
          throw new Error('用法：managed memory-summary <project UUID> --generated-by TEXT')
        const projectId = uuid(rest[0] ?? '', 'project ID')
        const flags = parseFlags(rest.slice(1), ['generated-by', 'model-version'])
        const result = await createProjectMemorySummary({
          project_id: projectId,
          generated_by: required(flags, 'generated-by'),
          ...(optional(flags, 'model-version') === undefined
            ? {}
            : { model_version: optional(flags, 'model-version') as string }),
          now: new Date().toISOString(),
        })
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'memory-publish': {
        if (rest[0]?.startsWith('--'))
          throw new Error('用法：managed memory-publish <summary UUID> --project UUID --epoch N')
        const summaryId = uuid(rest[0] ?? '', 'summary ID')
        const flags = parseFlags(rest.slice(1), ['project', 'epoch', 'regression'])
        const regressionRaw = optional(flags, 'regression')
        const regression =
          regressionRaw === undefined ? undefined : readMemoryRegression(regressionRaw)
        const result = await publishProjectMemorySummary({
          project_id: uuid(required(flags, 'project'), '--project'),
          summary_id: summaryId,
          expected_epoch: nonNegativeInteger(required(flags, 'epoch'), '--epoch'),
          actor: 'local-operator',
          now: new Date().toISOString(),
          ...(regression === undefined ? {} : { regression_cases: regression }),
        })
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'memory-reject': {
        if (rest[0]?.startsWith('--'))
          throw new Error('用法：managed memory-reject <summary UUID> --project UUID')
        const summaryId = uuid(rest[0] ?? '', 'summary ID')
        const flags = parseFlags(rest.slice(1), ['project', 'reason'])
        const result = await rejectProjectMemorySummary({
          project_id: uuid(required(flags, 'project'), '--project'),
          summary_id: summaryId,
          actor: 'local-operator',
          ...(optional(flags, 'reason') === undefined
            ? {}
            : { reason: optional(flags, 'reason') as string }),
          now: new Date().toISOString(),
        })
        if (!result.ok) throw new Error(result.error.detail)
        printJson({ rejected: summaryId })
        return
      }
      case 'memory-rollback': {
        if (rest[0]?.startsWith('--'))
          throw new Error(
            '用法：managed memory-rollback <summary UUID> --project UUID --epoch N --reason TEXT',
          )
        const summaryId = uuid(rest[0] ?? '', 'summary ID')
        const flags = parseFlags(rest.slice(1), ['project', 'epoch', 'reason'])
        const result = await rollbackProjectMemorySummary({
          project_id: uuid(required(flags, 'project'), '--project'),
          summary_id: summaryId,
          expected_epoch: nonNegativeInteger(required(flags, 'epoch'), '--epoch'),
          actor: 'local-operator',
          reason: required(flags, 'reason'),
          now: new Date().toISOString(),
        })
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'memory-retrieve': {
        if (rest[0]?.startsWith('--'))
          throw new Error('用法：managed memory-retrieve <project UUID> --query TEXT')
        const projectId = uuid(rest[0] ?? '', 'project ID')
        const flags = parseFlags(rest.slice(1), [
          'query',
          'key',
          'request',
          'budget-entries',
          'budget-tokens',
        ])
        const entriesRaw = optional(flags, 'budget-entries')
        const tokensRaw = optional(flags, 'budget-tokens')
        const result = await retrieveProjectMemory({
          project_id: projectId,
          query: required(flags, 'query'),
          ...(optional(flags, 'key') === undefined
            ? {}
            : { decision_key: optional(flags, 'key') as string }),
          ...(optional(flags, 'request') === undefined
            ? {}
            : { request_id: uuid(optional(flags, 'request') as string, '--request') }),
          ...(entriesRaw === undefined
            ? {}
            : { budget_entries: positiveInteger(entriesRaw, '--budget-entries') }),
          ...(tokensRaw === undefined
            ? {}
            : { budget_tokens: positiveInteger(tokensRaw, '--budget-tokens') }),
        })
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'memory-promote': {
        if (rest[0]?.startsWith('--'))
          throw new Error(
            '用法：managed memory-promote <request UUID> --revision N --key DECISION_KEY',
          )
        const requestId = uuid(rest[0] ?? '', 'request ID')
        const flags = parseFlags(rest.slice(1), [
          'revision',
          'key',
          'statement',
          'valid-from',
          'valid-until',
          'supersedes',
        ])
        const result = await promoteHumanAnswerToProjectRule({
          request_id: requestId,
          revision: positiveInteger(required(flags, 'revision'), '--revision'),
          decision_key: required(flags, 'key'),
          actor: 'local-operator',
          now: new Date().toISOString(),
          ...(optional(flags, 'statement') === undefined
            ? {}
            : { statement: optional(flags, 'statement') as string }),
          ...(optional(flags, 'valid-from') === undefined
            ? {}
            : { valid_from: optional(flags, 'valid-from') as string }),
          ...(optional(flags, 'valid-until') === undefined
            ? {}
            : { valid_until: optional(flags, 'valid-until') as string }),
          ...(optional(flags, 'supersedes') === undefined
            ? {}
            : { supersedes_id: uuid(optional(flags, 'supersedes') as string, '--supersedes') }),
        })
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'token-create': {
        const flags = parseFlags(rest, ['repo', 'name', 'scopes', 'expires-in-hours', 'actor'])
        const repoId = uuid(required(flags, 'repo'), '--repo')
        const name = required(flags, 'name')
        const scopesRaw = required(flags, 'scopes')
        const scopes = scopesRaw
          .split(',')
          .map((item) => item.trim())
          .filter((item) => item !== '')
        for (const s of scopes) {
          if (!(AUTOMATION_SCOPES as readonly string[]).includes(s)) {
            throw new Error(`未知作用域 ${s}；允许值：${AUTOMATION_SCOPES.join(', ')}`)
          }
        }
        const nowMs = Date.now()
        const expiresRaw = optional(flags, 'expires-in-hours')
        const expiresAt =
          expiresRaw === undefined
            ? null
            : new Date(
                nowMs + positiveInteger(expiresRaw, '--expires-in-hours') * 3600 * 1000,
              ).toISOString()
        const createdBy = optional(flags, 'actor') ?? 'local-operator'
        const result = await createAutomationToken({
          repoId,
          name,
          scopes: scopes as AutomationScope[],
          createdBy,
          expiresAt,
          now: new Date(nowMs).toISOString(),
        })
        if (!result.ok) throw new Error(result.error.detail)
        console.error('提示：请立即保存 raw_token，后续查询不会再返回明文。')
        printJson({
          token: result.value.token,
          raw_token: result.value.rawToken,
        })
        return
      }
      case 'token-list': {
        const flags = parseFlags(rest, ['repo'])
        const repoId = uuid(required(flags, 'repo'), '--repo')
        const result = await listAutomationTokens(repoId)
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'token-revoke': {
        if (rest[0]?.startsWith('--')) {
          throw new Error('用法：managed token-revoke <token UUID> --reason TEXT')
        }
        const tokenId = uuid(rest[0] ?? '', 'token ID')
        const flags = parseFlags(rest.slice(1), ['reason'])
        const result = await revokeAutomationToken(
          tokenId,
          required(flags, 'reason'),
          new Date().toISOString(),
        )
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      default:
        throw new Error(
          '用法：managed investigate|status|questions|answer|worker|ticket-create|ticket-status|ticket-stages|ticket-tick|ticket-worker|ticket-answer|ticket-override|ticket-pr-decide|token-create|token-list|token-revoke|workflow-create|workflow-plan|workflow-status|workflow-list|workflow-retry|workflow-tick|workflow-worker|issue-redrive|action-list|action-gateway|action-reconcile|action-retry|action-check-gateway|action-checks|action-check-reconcile|action-check-reobserve|memory-status|memory-summary|memory-publish|memory-reject|memory-rollback|memory-retrieve|memory-promote',
        )
    }
  } catch (error) {
    reportFailure(error)
  }
}

async function runWorker(argv: readonly string[]): Promise<void> {
  const flags = parseFlags(argv, ['once', 'interval', 'task', 'harness', 'model'], ['once'])
  const once = flags.has('once')
  const intervalRaw = optional(flags, 'interval')
  const intervalMs = intervalRaw === undefined ? 1000 : positiveInteger(intervalRaw, '--interval')
  const taskRaw = optional(flags, 'task')
  const taskId = taskRaw === undefined ? undefined : uuid(taskRaw, '--task')
  const harnessRaw = optional(flags, 'harness')
  const modelRaw = optional(flags, 'model')

  const harness = resolveHarness(harnessRaw, process.env.KEEL_HARNESS)
  if (!harness.ok) throw new Error(harness.error.detail)
  const model = resolveOptionalModel(modelRaw, process.env.KEEL_MODEL)
  if (!model.ok) throw new Error(model.error.detail)
  const routing = loadModelRoutingSettings(process.env)
  if (!routing.ok) throw new Error(routing.error.detail)
  const preflight = preflightModelRouting({
    harness: harness.value,
    routing: routing.value,
    ...(model.value === undefined ? {} : { override: model.value }),
  })
  if (!preflight.ok) throw new Error(preflight.error.detail)

  // 启动预检在 tick/认领之前完成；探测输出丢弃，凭据不读取或打印。
  if (harness.value === 'claude') {
    const ready = requireClaudeReady()
    if (!ready.ok) throw new Error(ready.error.detail)
  } else if (harness.value === 'pi') {
    const ready = requirePiBinary()
    if (!ready.ok) throw new Error(ready.error.detail)
  } else if (harness.value === 'codex') {
    const ready = requireCodexBinary()
    if (!ready.ok) throw new Error(ready.error.detail)
  } else {
    try {
      execFileSync('omp', ['--version'], { stdio: 'ignore' })
    } catch {
      throw new Error('找不到可用的 omp CLI；worker 未认领任务')
    }
  }

  const infer = createIsolatedManagedInference(harness.value, {
    ...(model.value === undefined ? {} : { model: model.value }),
    routing: routing.value,
  })
  if (once) {
    const result = await tickManaged(infer, taskId)
    if (!result.ok) throw new Error(result.error.detail)
    printJson(result.value)
    return
  }

  const stop = createStopToken()
  const onSignal = (): void => stop.request()
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  try {
    while (!stop.requested) {
      const result = await tickManaged(infer, taskId)
      if (!result.ok) throw new Error(result.error.detail)
      if (result.value !== null) printJson(result.value)
      else await interruptibleSleep(intervalMs, stop)
    }
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }
}

export interface ManagedWorkerSelection {
  readonly harness?: string
  readonly harnessRouting?: ManagedHarnessRouting
  readonly model?: string
  readonly modelRouting?: ModelRoutingSettings
}

function requireTicketHarness(harness: HarnessId): void {
  if (harness === 'claude') {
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

/** 构造 managed 执行器；供 managed CLI 与统一 serve 共用同一启动预检。 */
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
      }),
    )
  }
  const workerFor = (harness: HarnessId) => {
    const worker = workers.get(harness)
    if (worker === undefined) throw new Error(`managed worker 未初始化 harness=${harness}`)
    return worker
  }
  const worker = { ...workerFor(defaultHarness), pullRequests: new GitHubProvider() }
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

async function createTicketWorker(flags: Map<string, FlagValue>): Promise<ManagedWorkflowWorker> {
  const harness = optional(flags, 'harness')
  const model = optional(flags, 'model')
  return createManagedTicketWorker({
    ...(harness === undefined ? {} : { harness }),
    ...(model === undefined ? {} : { model }),
  })
}

async function runTicketTick(argv: readonly string[]): Promise<void> {
  const flags = parseFlags(argv, ['task', 'harness', 'model'])
  const taskRaw = optional(flags, 'task')
  const taskId = taskRaw === undefined ? undefined : uuid(taskRaw, '--task')
  const worker = await createTicketWorker(flags)
  if (await drainPendingDecision(worker, taskId)) return
  const result = await tickManagedTicket(worker, taskId)
  if (!result.ok) throw new Error(result.error.detail)
  printJson(result.value)
}

async function runWorkflowTick(argv: readonly string[]): Promise<void> {
  const flags = parseFlags(argv, ['workflow', 'harness', 'model'])
  const workflowRaw = optional(flags, 'workflow')
  const workflowId = workflowRaw === undefined ? undefined : uuid(workflowRaw, '--workflow')
  const worker = await createTicketWorker(flags)
  if (await drainPendingDecision(worker)) return
  const result = await tickManagedWorkflow(worker, workflowId)
  if (!result.ok) throw new Error(result.error.detail)
  printJson(result.value)
}

async function runWorkflowWorker(argv: readonly string[]): Promise<void> {
  const flags = parseFlags(argv, ['once', 'interval', 'workflow', 'harness', 'model'], ['once'])
  const once = flags.has('once')
  const intervalRaw = optional(flags, 'interval')
  const intervalMs = intervalRaw === undefined ? 1000 : positiveInteger(intervalRaw, '--interval')
  const workflowRaw = optional(flags, 'workflow')
  const workflowId = workflowRaw === undefined ? undefined : uuid(workflowRaw, '--workflow')
  const worker = await createTicketWorker(flags)
  if (once) {
    if (await drainPendingDecision(worker)) return
    const result = await tickManagedWorkflow(worker, workflowId)
    if (!result.ok) throw new Error(result.error.detail)
    printJson(result.value)
    return
  }

  const stop = createStopToken()
  const onSignal = (): void => stop.request()
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  try {
    while (!stop.requested) {
      if (await drainPendingDecision(worker)) continue
      const result = await tickManagedWorkflow(worker, workflowId)
      if (!result.ok) throw new Error(result.error.detail)
      if (result.value !== null) printJson(result.value)
      else await interruptibleSleep(intervalMs, stop)
    }
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }
}

async function drainPendingDecision(
  worker: ManagedTicketWorker,
  taskId?: string,
): Promise<boolean> {
  if (worker.decide === undefined) return false
  const pending = await tickPendingTicketTianwen(worker.decide, taskId)
  if (!pending.ok) throw new Error(pending.error.detail)
  if (pending.value === null) return false
  printJson(pending.value)
  return true
}

async function runTicketWorker(argv: readonly string[]): Promise<void> {
  const flags = parseFlags(argv, ['once', 'interval', 'task', 'harness', 'model'], ['once'])
  const once = flags.has('once')
  const intervalRaw = optional(flags, 'interval')
  const intervalMs = intervalRaw === undefined ? 1000 : positiveInteger(intervalRaw, '--interval')
  const taskRaw = optional(flags, 'task')
  const taskId = taskRaw === undefined ? undefined : uuid(taskRaw, '--task')
  const worker = await createTicketWorker(flags)
  if (once) {
    if (await drainPendingDecision(worker, taskId)) return
    const result = await tickManagedTicket(worker, taskId)
    if (!result.ok) throw new Error(result.error.detail)
    printJson(result.value)
    return
  }
  const stop = createStopToken()
  const onSignal = (): void => stop.request()
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  try {
    while (!stop.requested) {
      if (await drainPendingDecision(worker, taskId)) continue
      const result = await tickManagedTicket(worker, taskId)
      if (!result.ok) throw new Error(result.error.detail)
      if (result.value !== null) printJson(result.value)
      else await interruptibleSleep(intervalMs, stop)
    }
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }
}

function actionGatewayDeps(checkTimeoutMs?: number): ManagedActionGatewayDeps {
  return {
    push: new GitCliPushGateway(),
    pullRequests: new GitHubProvider(),
    ...(checkTimeoutMs === undefined ? {} : { checkTimeoutMs }),
  }
}

async function runActionGateway(argv: readonly string[]): Promise<void> {
  const flags = parseFlags(
    argv,
    ['once', 'interval', 'reconcile', 'check-timeout-ms'],
    ['once', 'reconcile'],
  )
  const once = flags.has('once')
  const reconcile = flags.has('reconcile')
  const intervalRaw = optional(flags, 'interval')
  const intervalMs = intervalRaw === undefined ? 2000 : positiveInteger(intervalRaw, '--interval')
  const timeoutRaw = optional(flags, 'check-timeout-ms')
  const checkTimeoutMs =
    timeoutRaw === undefined ? undefined : positiveInteger(timeoutRaw, '--check-timeout-ms')
  const deps = actionGatewayDeps(checkTimeoutMs)

  const step = async (): Promise<boolean> => {
    if (reconcile) {
      const reconciled = await reconcileUncertainActions(deps)
      if (!reconciled.ok) throw new Error(reconciled.error.detail)
      if (reconciled.value.length > 0) printJson(reconciled.value)
    }
    const result = await runActionGatewayOnce(deps)
    if (!result.ok) throw new Error(result.error.detail)
    if (result.value !== null) printJson(result.value)
    return result.value !== null
  }

  if (once) {
    await step()
    return
  }
  const stop = createStopToken()
  const onSignal = (): void => stop.request()
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  try {
    while (!stop.requested) {
      const worked = await step()
      if (!worked) await interruptibleSleep(intervalMs, stop)
    }
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }
}

function checkGatewayDeps(intervalMs: number): ManagedCheckGatewayDeps {
  return {
    checks: new GitHubProvider(),
    pollIntervalMs: intervalMs,
  }
}

async function runActionCheckGateway(argv: readonly string[]): Promise<void> {
  const flags = parseFlags(argv, ['once', 'interval'], ['once'])
  const once = flags.has('once')
  const intervalRaw = optional(flags, 'interval')
  const intervalMs = intervalRaw === undefined ? 10_000 : positiveInteger(intervalRaw, '--interval')
  const deps = checkGatewayDeps(intervalMs)
  const step = async (): Promise<boolean> => {
    const result = await runCheckGatewayOnce(deps)
    if (!result.ok) throw new Error(result.error.detail)
    if (result.value !== null) printJson(result.value)
    return result.value !== null
  }
  if (once) {
    await step()
    return
  }
  const stop = createStopToken()
  const onSignal = (): void => stop.request()
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  try {
    while (!stop.requested) {
      const worked = await step()
      if (!worked) await interruptibleSleep(intervalMs, stop)
    }
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }
}

async function runActionReconcile(argv: readonly string[]): Promise<void> {
  const flags = parseFlags(argv, ['id', 'once', 'interval'], ['once'])
  const outboxRaw = optional(flags, 'id')
  const outboxId = outboxRaw === undefined ? undefined : uuid(outboxRaw, '--id')
  const once = flags.has('once') || outboxId !== undefined
  const intervalRaw = optional(flags, 'interval')
  const intervalMs = intervalRaw === undefined ? 5000 : positiveInteger(intervalRaw, '--interval')
  const deps = actionGatewayDeps()

  const step = async (): Promise<boolean> => {
    if (outboxId !== undefined) {
      const result = await reconcileAction(outboxId, deps)
      if (!result.ok) throw new Error(result.error.detail)
      printJson(result.value)
      return true
    }
    const result = await reconcileUncertainActions(deps)
    if (!result.ok) throw new Error(result.error.detail)
    if (result.value.length > 0) printJson(result.value)
    return result.value.length > 0
  }

  if (once) {
    await step()
    return
  }
  const stop = createStopToken()
  const onSignal = (): void => stop.request()
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  try {
    while (!stop.requested) {
      const worked = await step()
      if (!worked) await interruptibleSleep(intervalMs, stop)
    }
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }
}
