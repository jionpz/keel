/** managed 控制面人工排障、授权与运维 CLI。 */

import { readFileSync } from 'node:fs'
import {
  type ManagedActionGatewayDeps,
  reconcileAction,
  reconcileUncertainActions,
} from '../control/managed/action-gateway.js'
import { listActions, retryAction } from '../control/managed/action-store.js'
import {
  evaluateAutonomyMetrics,
  formatAutonomyMetricsMarkdown,
  formatAutonomyMetricsText,
} from '../control/managed/autonomy-metrics.js'
import { publishHighAutonomyPolicy } from '../control/managed/autonomy-policy.js'
import {
  answerCheckReobservation,
  requestCheckReobservation,
} from '../control/managed/check-recovery.js'
import { listCheckEvidence, pruneTerminalOpenCheckTargets } from '../control/managed/check-store.js'
import {
  type AnswerDecisionScopeOptions,
  answerManagedTicketDecision,
  type DecisionAnswerScopeMode,
  listDelegationPolicies,
  overrideManagedTicketDecision,
  publishDelegationPolicy,
  revokeDelegationPolicy,
  revokeProjectDecision,
} from '../control/managed/decision-store.js'
import {
  formatOriginalIssueManifestMarkdown,
  formatOriginalIssueManifestText,
  type OriginalIssueManifestEntry,
  type OriginalIssueManifestInput,
  reconcileOriginalIssueManifest,
} from '../control/managed/original-issue-metrics.js'
import {
  type ManagedPrDecisionKind,
  resolveManagedPrDecision,
} from '../control/managed/pr-decision-control.js'
import {
  findLiveOpenOrMergedPrsForExternalIssue,
  reconcileManagedTicketPrReality,
  reconcileManagedWorkflowReality,
} from '../control/managed/pr-reality-reconciler.js'
import {
  promoteHumanAnswerToProjectRule,
  queryProjectDecisionDetails,
} from '../control/managed/project-decision-query.js'
import {
  applyManagedRecovery,
  diagnoseManagedRecovery,
} from '../control/managed/recovery-diagnosis.js'
import {
  type ObligationAssignmentMode,
  reassignManagedWorkflowObligations,
} from '../control/managed/requirement-obligations.js'
import { tickTianwenSupervisor } from '../control/managed/tianwen-supervisor.js'
import {
  cancelManagedTicket,
  pauseManagedTicket,
  resumeManagedTicket,
} from '../control/managed/ticket-control.js'
import { tickManagedTicket } from '../control/managed/ticket-runtime.js'
import { cancelManagedWorkflow } from '../control/managed/workflow-control.js'
import {
  listManagedWorkflowProjections,
  retryManagedWorkflow,
} from '../control/managed/workflow-runtime.js'
import {
  DEFAULT_TERMINAL_WORKTREE_RETENTION_MS,
  MAX_TERMINAL_WORKTREE_RETENTION_HOURS,
  pruneTerminalWorkflowWorktrees,
  resolveWorktreeRetentionMs,
} from '../control/managed/worktree-gc.js'
import { asRole } from '../fact/db.js'
import { GitCliPushGateway } from '../fact/git-push.js'
import { GitHubProvider, issueUrlFor, parseIssueUrl } from '../fact/github-provider.js'
import {
  normalizeAuthority,
  normalizeHostName,
  type ParsedRemote,
  parseRemoteUrl,
} from '../fact/github-remote.js'
import type { DelegationPolicyVersion } from '../generated/managed.js'
import { createStopToken, interruptibleSleep, type RepoRow } from '../ingress/poller.js'
import { redactError } from '../shared/redact.js'
import { parseReviewReworkConfig } from '../shared/review-config.js'
import { readRuntimeIdentity } from '../shared/runtime-version.js'
import {
  findManagedIssueWorkflowStatus,
  loadGithubRepos,
  managedIngressPreflight,
  runManagedIssue,
} from './managed-ingress.js'
import { createManagedTicketWorker } from './managed-worker.js'
import { githubPrGatewaysFromEnv, resolveGitHubPrGateways } from './pr-gateways.js'
import { resolveSupervisorRuntimeConfig } from './supervisor-runtime.js'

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
    const body = arg.slice(2)
    const eq = body.indexOf('=')
    const name = eq > 0 ? body.slice(0, eq) : body
    if (!known.has(name)) throw new Error(`未知选项：--${name}`)
    if (flags.has(name)) throw new Error(`选项重复：--${name}`)
    if (booleans.has(name)) {
      if (eq > 0) throw new Error(`--${name} 不接受值`)
      flags.set(name, true)
      continue
    }
    const value = eq > 0 ? body.slice(eq + 1) : argv[i + 1]
    if (value === undefined || (eq <= 0 && value.startsWith('--')))
      throw new Error(`--${name} 缺少值`)
    if (value.trim() === '') throw new Error(`--${name} 不能为空`)
    flags.set(name, value)
    if (eq <= 0) i++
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
  console.error(`managed: ${redactError(error)}`)
  process.exitCode = 1
}

/** 从已注册 GitHub 仓库解析 `issue-redrive` 目标，拒绝同名仓库歧义并保持真实 host/URL。 */
export function resolveIssueRedriveTarget<T extends Pick<RepoRow, 'id' | 'remote_url'>>(
  ref: string,
  repos: readonly T[],
  opts: {
    readonly host?: string
    readonly repoId?: string
  } = {},
): {
  readonly repo: T
  readonly parsed: ParsedRemote
  readonly externalRef: string
  readonly issueNumber: number
  readonly issueUrl: string
} {
  if (opts.repoId !== undefined && !UUID.test(opts.repoId)) {
    throw new Error('--repo-id 必须是合法 UUID')
  }
  let hostFilter = opts.host === undefined ? undefined : normalizeAuthority(opts.host)
  let slug: string
  let issueNumber: number

  if (/^https?:\/\//i.test(ref)) {
    const parsedUrl = parseIssueUrl(ref)
    if (!parsedUrl.ok) throw new Error(parsedUrl.error.detail)
    const parsedRemote = parseRemoteUrl(parsedUrl.value.remoteUrl)
    if (!parsedRemote.ok) throw new Error(parsedRemote.error.detail)
    slug = `${parsedRemote.value.owner}/${parsedRemote.value.repo}`
    issueNumber = parsedUrl.value.number
    const urlAuthority = normalizeAuthority(parsedRemote.value.authority ?? parsedRemote.value.host)
    if (
      hostFilter !== undefined &&
      hostFilter !== urlAuthority &&
      normalizeHostName(hostFilter) !== parsedRemote.value.host
    ) {
      throw new Error(`--host ${opts.host} 与 Issue URL 的 host ${urlAuthority} 冲突`)
    }
    hostFilter = urlAuthority
  } else {
    const hostSlugMatched = /^([^/#]+)\/([^/#]+\/[^/#]+)#([1-9][0-9]*)$/.exec(ref)
    if (hostSlugMatched !== null) {
      const embeddedHost = normalizeAuthority(hostSlugMatched[1] ?? '')
      if (
        hostFilter !== undefined &&
        hostFilter !== embeddedHost &&
        normalizeHostName(hostFilter) !== normalizeHostName(embeddedHost)
      ) {
        throw new Error(`--host ${opts.host} 与 --issue 中的 host ${embeddedHost} 冲突`)
      }
      hostFilter = embeddedHost
      slug = hostSlugMatched[2] ?? ''
      issueNumber = Number(hostSlugMatched[3])
    } else {
      const matched = /^([^/#]+\/[^/#]+)#([1-9][0-9]*)$/.exec(ref)
      if (matched === null) {
        throw new Error(
          '--issue 必须为 OWNER/REPO#NUMBER、HOST/OWNER/REPO#NUMBER 或完整 GitHub Issue URL',
        )
      }
      slug = matched[1] ?? ''
      issueNumber = Number(matched[2])
    }
  }

  const externalRef = `${slug}#${issueNumber}`
  const matches = repos.flatMap((candidate) => {
    const parsed = parseRemoteUrl(candidate.remote_url)
    if (!parsed.ok) return []
    if (`${parsed.value.owner}/${parsed.value.repo}`.toLowerCase() !== slug.toLowerCase()) {
      return []
    }
    if (opts.repoId !== undefined && candidate.id !== opts.repoId) return []
    if (hostFilter !== undefined) {
      const candidateAuthority = normalizeAuthority(parsed.value.authority ?? parsed.value.host)
      if (
        candidateAuthority !== hostFilter &&
        parsed.value.host !== normalizeHostName(hostFilter)
      ) {
        return []
      }
    }
    return [{ repo: candidate, parsed: parsed.value }]
  })

  if (matches.length === 0) {
    throw new Error(`找不到匹配的已注册 managed GitHub 仓库：${slug}`)
  }
  if (matches.length > 1) {
    const candidates = matches.map((item) => `${item.repo.id} (${item.repo.remote_url})`).join('；')
    throw new Error(
      `发现多个同名仓库 ${slug}（歧义拒绝）：${candidates}。请改用完整 Issue URL、--host 或 --repo-id 指定目标`,
    )
  }
  const matchedTarget = matches[0]
  if (matchedTarget === undefined) {
    throw new Error(`找不到已注册的 managed GitHub 仓库：${slug}`)
  }
  return {
    repo: matchedTarget.repo,
    parsed: matchedTarget.parsed,
    externalRef,
    issueNumber,
    issueUrl: issueUrlFor(matchedTarget.parsed, issueNumber),
  }
}

const MANAGED_HELP = `keel managed — jstack managed 人工运维与控制面 CLI

日常人工拍板与任务控制:
  ticket-answer REQUEST_UUID --revision N --option OPTION_ID [--scope this_time_only|promote_same_scope] [--polarity select|exclude] [--exclude-option OPTION_ID] [--statement TEXT] [--valid-until TIME] [--supersedes DECISION_UUID]
  ticket-override REQUEST_UUID --revision N --option OPTION_ID --reason TEXT
  ticket-pr-decide TASK_UUID --decision approve|reject|rework|adopt_head --head-sha SHA [--feedback TEXT] [--reason TEXT]
  ticket-pause TASK_UUID --reason TEXT
  ticket-resume TASK_UUID [--adopt-commit | --reset-worktree | --reverify] [--expand-scope PATH[,PATH...]] [--extend-attempts N]
  ticket-cancel TASK_UUID --reason TEXT

工作流与排障自愈:
  workflow-list
  workflow-retry --workflow UUID [--node NODE_KEY]
  workflow-obligation-reassign --workflow UUID --obligation OBL_ID --mode node|root_only|waived [--nodes k1,k2] [--reason TEXT]
  workflow-cancel --workflow UUID --graph-version N --reason TEXT [--reconcile-merged-target UUID | --reconcile-closed-target UUID]
  worktree-prune [--retention-hours N] [--workflow UUID] [--limit N] [--dry-run]
  issue-redrive --issue <OWNER/REPO#N|HOST/OWNER/REPO#N|ISSUE_URL> [--host HOST] [--repo-id UUID] [--allow-duplicate-pr]
  ticket-reconcile-pr TASK_UUID
  workflow-reconcile WORKFLOW_UUID
  check-prune-terminal [--dry-run]
  ticket-recover [--repo UUID | --task TASK_UUID] [--apply]
  supervise-once [--task TASK_UUID] [--repo REPO_UUID] [--harness NAME]
  action-list [--task TASK_UUID]
  action-reconcile [--id OUTBOX_UUID] [--once] [--interval MS]
  action-retry OUTBOX_UUID
  action-checks [--task TASK_UUID] [--id TARGET_UUID]
  action-check-reobserve TARGET_UUID [--request UUID --revision N --option OPTION]

项目决定与委托策略（本机 owner 显式授权入口）:
  policy-list --project UUID
  policy-publish FILE --owner OWNER --confirm
  policy-publish --preset high-autonomy --project UUID --owner OWNER --confirm [--required-checks a,b] [--expires-at ISO] [--max-cost-usd N] [--max-tokens N]
  policy-revoke POLICY_UUID --owner OWNER --reason TEXT --confirm
  rule-promote REQUEST_UUID --revision N --key DECISION_KEY [--polarity select|exclude] [--exclude-option OPTION_ID] [--statement TEXT] [--valid-from TIME] [--valid-until TIME] [--supersedes UUID]
  rule-list --project REPO_UUID [--active-only]
  rule-revoke DECISION_UUID --owner OWNER --reason TEXT --confirm

后台与评测:
  ticket-worker [--once] [--interval MS] [--task TASK_UUID] [--harness omp|claude|pi|codex|opencode] [--model ID]
  autonomy-report [--repo REPO_UUID] [--since ISO] [--until ISO] [--window-days N] [--manifest FILE] [--json] [--markdown]

日常接入与自动执行统一由 keel serve 驱动。`

/** 处理 managed 子命令；连接池由统一 CLI dispatch 生命周期关闭。 */
export async function managedMain(argv: readonly string[]): Promise<void> {
  try {
    const [command, ...rest] = argv
    if (command === '--help' || command === '-h' || command === undefined) {
      console.log(MANAGED_HELP)
      return
    }
    if (rest.length === 1 && (rest[0] === '--help' || rest[0] === '-h')) {
      const matchedLines = MANAGED_HELP.split('\n')
        .map((line) => line.trim())
        .filter((line) => line.startsWith(`${command} `) || line === command)
      if (matchedLines.length > 0) {
        console.log(matchedLines.map((line) => `用法：keel managed ${line}`).join('\n'))
        return
      }
    }
    switch (command) {
      case 'ticket-answer': {
        if (rest[0]?.startsWith('--'))
          throw new Error(
            '用法：managed ticket-answer <request UUID> --revision N --option OPTION [--scope this_time_only|promote_same_scope] [--polarity select|exclude] [--exclude-option OPTION] [--takeover-processing]',
          )
        const requestId = uuid(rest[0] ?? '', 'request ID')
        const flags = parseFlags(
          rest.slice(1),
          [
            'revision',
            'option',
            'scope',
            'polarity',
            'exclude-option',
            'statement',
            'valid-until',
            'supersedes',
            'takeover-processing',
          ],
          ['takeover-processing'],
        )
        const revision = positiveInteger(required(flags, 'revision'), '--revision')
        const optionId = required(flags, 'option')
        const scopeRaw = optional(flags, 'scope')
        if (
          scopeRaw !== undefined &&
          scopeRaw !== 'this_time_only' &&
          scopeRaw !== 'promote_same_scope'
        ) {
          throw new Error('--scope 只支持 this_time_only 或 promote_same_scope')
        }
        const polarityRaw = optional(flags, 'polarity')
        if (polarityRaw !== undefined && polarityRaw !== 'select' && polarityRaw !== 'exclude') {
          throw new Error('--polarity 只支持 select 或 exclude')
        }
        const excludeOption = optional(flags, 'exclude-option')
        const statement = optional(flags, 'statement')
        const validUntil = optional(flags, 'valid-until')
        const supersedesRaw = optional(flags, 'supersedes')
        const takeoverProcessing = flags.has('takeover-processing')
        const scopeOptions: AnswerDecisionScopeOptions | undefined =
          scopeRaw === undefined &&
          polarityRaw === undefined &&
          excludeOption === undefined &&
          statement === undefined &&
          validUntil === undefined &&
          supersedesRaw === undefined &&
          !takeoverProcessing
            ? undefined
            : {
                answerScope: (scopeRaw ?? 'this_time_only') as DecisionAnswerScopeMode,
                ...(polarityRaw === undefined ? {} : { rulePolarity: polarityRaw }),
                ...(excludeOption === undefined ? {} : { excludedOptionId: excludeOption }),
                ...(statement === undefined ? {} : { statement }),
                ...(validUntil === undefined ? {} : { validUntil }),
                ...(supersedesRaw === undefined
                  ? {}
                  : { supersedesDecisionId: uuid(supersedesRaw, '--supersedes') }),
                ...(takeoverProcessing ? { takeoverProcessing: true } : {}),
              }
        const result = await answerManagedTicketDecision(
          requestId,
          revision,
          optionId,
          new Date().toISOString(),
          scopeOptions,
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
            '用法：managed ticket-resume <task UUID> [--adopt-commit | --reset-worktree | --reverify] [--expand-scope PATH[,PATH...]] [--extend-attempts N]',
          )
        const taskId = uuid(rest[0] ?? '', 'task ID')
        const flags = parseFlags(
          rest.slice(1),
          ['adopt-commit', 'reset-worktree', 'reverify', 'expand-scope', 'extend-attempts'],
          ['adopt-commit', 'reset-worktree', 'reverify'],
        )
        const adoptCommit = flags.has('adopt-commit')
        const resetWorktree = flags.has('reset-worktree')
        const reverify = flags.has('reverify')
        if ([adoptCommit, resetWorktree, reverify].filter(Boolean).length > 1) {
          throw new Error('--adopt-commit、--reset-worktree 与 --reverify 不能同时使用')
        }
        const extendAttemptsRaw = optional(flags, 'extend-attempts')
        const extendAttempts =
          extendAttemptsRaw === undefined
            ? undefined
            : positiveInteger(extendAttemptsRaw, '--extend-attempts')
        if (extendAttempts !== undefined && extendAttempts > 20) {
          throw new Error('--extend-attempts 必须是 1..20 的整数')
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
          ...(extendAttempts === undefined ? {} : { extendAttempts }),
        })
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'ticket-recover': {
        const flags = parseFlags(rest, ['repo', 'task', 'apply', 'max', 'delay-ms'], ['apply'])
        const repoRaw = optional(flags, 'repo')
        const repoId = repoRaw === undefined ? undefined : uuid(repoRaw, '--repo')
        const taskRaw = optional(flags, 'task')
        const taskIds =
          taskRaw === undefined
            ? undefined
            : taskRaw.split(',').map((item) => uuid(item.trim(), '--task'))
        const apply = flags.has('apply')
        const maxRaw = optional(flags, 'max')
        const maxApply = maxRaw === undefined ? undefined : positiveInteger(maxRaw, '--max')
        const delayRaw = optional(flags, 'delay-ms')
        const batchDelayMs =
          delayRaw === undefined ? undefined : positiveInteger(delayRaw, '--delay-ms')
        const provider = new GitHubProvider()
        const result = apply
          ? await applyManagedRecovery({
              ...(repoId === undefined ? {} : { repoId }),
              ...(taskIds === undefined ? {} : { taskIds }),
              dryRun: false,
              ...(maxApply === undefined ? {} : { maxApply }),
              ...(batchDelayMs === undefined ? {} : { batchDelayMs }),
              requiredChecks: provider,
            })
          : await diagnoseManagedRecovery({
              ...(repoId === undefined ? {} : { repoId }),
              ...(taskIds === undefined ? {} : { taskIds }),
              requiredChecks: provider,
            })
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'ticket-pr-decide': {
        if (rest[0]?.startsWith('--'))
          throw new Error(
            '用法：managed ticket-pr-decide <task UUID> --decision approve|reject|rework|adopt_head --head-sha SHA [--feedback TEXT] [--reason TEXT]',
          )
        const taskId = uuid(rest[0] ?? '', 'task ID')
        const flags = parseFlags(rest.slice(1), ['decision', 'head-sha', 'feedback', 'reason'])
        const rawDecisionInput = required(flags, 'decision')
        const rawDecision = rawDecisionInput === 'adopt-head' ? 'adopt_head' : rawDecisionInput
        if (
          rawDecision !== 'approve' &&
          rawDecision !== 'reject' &&
          rawDecision !== 'rework' &&
          rawDecision !== 'adopt_head'
        ) {
          throw new Error('--decision 必须是 approve | reject | rework | adopt_head')
        }
        const headSha = required(flags, 'head-sha')
        const feedback = optional(flags, 'feedback')
        const reason = optional(flags, 'reason')
        const reviewRework = parseReviewReworkConfig(process.env)
        if (!reviewRework.ok) throw new Error(reviewRework.error.detail)
        const remoteUrlRow = await asRole('keel_control', (c) =>
          c.query<{ remote_url: string }>(
            `SELECT r.remote_url
             FROM managed_ticket_task t
             JOIN repo r ON r.id = t.repo_id
             WHERE t.id=$1
             LIMIT 1`,
            [taskId],
          ),
        )
        const resolvedGateways = await resolveGitHubPrGateways(
          remoteUrlRow.rows[0]?.remote_url ?? null,
        )
        const gateways =
          resolvedGateways.pullRequestStates !== undefined ||
          resolvedGateways.mergeGateway !== undefined
            ? resolvedGateways
            : githubPrGatewaysFromEnv()
        const result = await resolveManagedPrDecision({
          taskId,
          decision: rawDecision as ManagedPrDecisionKind,
          headSha,
          ...(feedback === undefined ? {} : { feedback }),
          ...(reason === undefined ? {} : { reason }),
          maxPrReworkRounds: reviewRework.value.maxRounds,
          ...gateways,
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
        if (rest[0]?.startsWith('--')) {
          const flags = parseFlags(
            rest,
            [
              'preset',
              'project',
              'owner',
              'confirm',
              'required-checks',
              'expires-at',
              'max-cost-usd',
              'max-tokens',
            ],
            ['confirm'],
          )
          if (!flags.has('confirm')) throw new Error('policy-publish 需要显式 --confirm')
          const preset = required(flags, 'preset')
          if (preset !== 'high-autonomy' && preset !== 'high_autonomy') {
            throw new Error('--preset 只支持 high-autonomy')
          }
          const projectId = uuid(required(flags, 'project'), '--project')
          const owner = required(flags, 'owner')
          const rawChecks = optional(flags, 'required-checks')
          const requiredChecks =
            rawChecks === undefined
              ? undefined
              : rawChecks
                  .split(',')
                  .map((item) => item.trim())
                  .filter((item) => item !== '')
          if (
            rawChecks !== undefined &&
            (requiredChecks === undefined || requiredChecks.length === 0)
          ) {
            throw new Error('--required-checks 必须包含至少一个非空检查名')
          }
          const expiresAt = optional(flags, 'expires-at')
          const rawMaxCostUsd = optional(flags, 'max-cost-usd')
          const maxCostUsd = rawMaxCostUsd === undefined ? undefined : Number(rawMaxCostUsd)
          if (maxCostUsd !== undefined && (!Number.isFinite(maxCostUsd) || maxCostUsd < 0)) {
            throw new Error('--max-cost-usd 必须是非负有限数字')
          }
          const rawMaxTokens = optional(flags, 'max-tokens')
          const maxTokens = rawMaxTokens === undefined ? undefined : Number(rawMaxTokens)
          if (maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || maxTokens < 0)) {
            throw new Error('--max-tokens 必须是非负整数')
          }
          const result = await publishHighAutonomyPolicy({
            projectId,
            owner,
            now: new Date().toISOString(),
            ...(requiredChecks === undefined ? {} : { requiredChecks }),
            ...(expiresAt === undefined ? {} : { validUntil: expiresAt }),
            ...(maxCostUsd === undefined ? {} : { maxCostUsd }),
            ...(maxTokens === undefined ? {} : { maxTokens }),
          })
          if (!result.ok) throw new Error(result.error.detail)
          printJson(result.value)
          return
        }
        if (rest.length === 0) {
          throw new Error(
            '用法：managed policy-publish <policy JSON> --owner OWNER --confirm | managed policy-publish --preset high-autonomy --project UUID --owner OWNER --confirm [--required-checks a,b] [--expires-at ISO] [--max-cost-usd N] [--max-tokens N]',
          )
        }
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
      case 'workflow-list':
        printJson(await listManagedWorkflowProjections())
        return
      case 'workflow-cancel': {
        const flags = parseFlags(rest, [
          'workflow',
          'graph-version',
          'reason',
          'reconcile-merged-target',
          'reconcile-closed-target',
        ])
        const version = required(flags, 'graph-version')
        if (!/^(0|[1-9]\d*)$/.test(version)) throw new Error('graph-version 必须是非负整数')
        const mergedTarget = optional(flags, 'reconcile-merged-target')
        const closedTarget = optional(flags, 'reconcile-closed-target')
        if (mergedTarget !== undefined && closedTarget !== undefined) {
          throw new Error('--reconcile-merged-target 与 --reconcile-closed-target 不能同时指定')
        }
        const parseTargetIds = (raw: string): readonly string[] =>
          raw
            .split(',')
            .map((part) => part.trim())
            .filter((part) => part !== '')
            .map((part) => uuid(part, '检查目标'))
        const result = await cancelManagedWorkflow(
          uuid(required(flags, 'workflow'), 'workflow ID'),
          Number(version),
          required(flags, 'reason'),
          new Date().toISOString(),
          mergedTarget
            ? {
                reconcileMerged: {
                  targetIds: parseTargetIds(mergedTarget),
                  gateway: new GitHubProvider(),
                },
              }
            : closedTarget
              ? {
                  reconcileClosed: {
                    targetIds: parseTargetIds(closedTarget),
                    gateway: new GitHubProvider(),
                  },
                }
              : {},
        )
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'worktree-prune': {
        const flags = parseFlags(
          rest,
          ['retention-hours', 'workflow', 'limit', 'dry-run'],
          ['dry-run'],
        )
        const retentionRaw = optional(flags, 'retention-hours')
        let retentionMs: number
        if (retentionRaw !== undefined) {
          const hours = Number(retentionRaw)
          if (
            !Number.isFinite(hours) ||
            hours < 0 ||
            hours > MAX_TERMINAL_WORKTREE_RETENTION_HOURS
          ) {
            throw new Error(
              `--retention-hours 必须是 0-${MAX_TERMINAL_WORKTREE_RETENTION_HOURS} 之间的有限数字`,
            )
          }
          retentionMs = Math.floor(hours * 60 * 60 * 1000)
        } else {
          retentionMs =
            resolveWorktreeRetentionMs(process.env) ?? DEFAULT_TERMINAL_WORKTREE_RETENTION_MS
        }
        const workflowRaw = optional(flags, 'workflow')
        const limitRaw = optional(flags, 'limit')
        const result = await pruneTerminalWorkflowWorktrees({
          retentionMs,
          ...(workflowRaw === undefined ? {} : { workflowId: uuid(workflowRaw, '--workflow') }),
          ...(limitRaw === undefined ? {} : { limit: positiveInteger(limitRaw, '--limit') }),
          dryRun: flags.has('dry-run'),
        })
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'workflow-retry': {
        const flags = parseFlags(rest, ['workflow', 'node', 'extend-attempts'])
        const nodeKey = optional(flags, 'node')
        const extendRaw = optional(flags, 'extend-attempts')
        const extendAttempts =
          extendRaw === undefined ? undefined : positiveInteger(extendRaw, '--extend-attempts')
        if (extendAttempts !== undefined && (extendAttempts < 1 || extendAttempts > 20)) {
          throw new Error('--extend-attempts 必须是 1..20 的整数')
        }
        const result = await retryManagedWorkflow(
          uuid(required(flags, 'workflow'), '--workflow'),
          nodeKey,
          extendAttempts === undefined ? undefined : { extendAttempts },
        )
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'workflow-obligation-reassign': {
        const flags = parseFlags(rest, ['workflow', 'obligation', 'mode', 'nodes', 'reason'])
        const workflowId = uuid(required(flags, 'workflow'), '--workflow')
        const obligationId = required(flags, 'obligation').trim()
        const modeRaw = required(flags, 'mode').trim()
        if (modeRaw !== 'node' && modeRaw !== 'root_only' && modeRaw !== 'waived') {
          throw new Error('--mode 只接受 node / root_only / waived')
        }
        const nodesRaw = optional(flags, 'nodes')
        const nodeKeys =
          nodesRaw === undefined
            ? undefined
            : nodesRaw
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean)
        const reason = optional(flags, 'reason') ?? 'operator_reassignment'
        const result = await reassignManagedWorkflowObligations({
          workflowId,
          obligationId,
          mode: modeRaw as ObligationAssignmentMode,
          ...(nodeKeys === undefined ? {} : { nodeKeys }),
          reason,
        })
        if (!result.ok) throw new Error(result.error.detail)
        printJson({
          workflow_id: workflowId,
          obligation_id: obligationId,
          mode: modeRaw,
          ledger_revision: result.value.ledger_revision,
          reason,
        })
        return
      }
      case 'issue-redrive': {
        const flags = parseFlags(
          rest,
          ['issue', 'host', 'repo-id', 'allow-duplicate-pr'],
          ['allow-duplicate-pr'],
        )
        const ref = required(flags, 'issue')
        const hostFilterRaw = optional(flags, 'host')
        const repoIdFilter = optional(flags, 'repo-id')
        const allowDuplicatePr = flags.has('allow-duplicate-pr')
        const repos = await loadGithubRepos()
        const target = resolveIssueRedriveTarget(ref, repos, {
          ...(hostFilterRaw === undefined ? {} : { host: hostFilterRaw }),
          ...(repoIdFilter === undefined ? {} : { repoId: repoIdFilter }),
        })
        const { repo, externalRef, issueNumber, issueUrl } = target
        const existingStatus = await findManagedIssueWorkflowStatus(repo.id, externalRef)
        if (
          existingStatus !== undefined &&
          existingStatus !== 'CANCELLED' &&
          existingStatus !== 'FAILED' &&
          existingStatus !== 'DONE'
        ) {
          throw new Error(
            `issue ${externalRef} 当前存在 ${existingStatus} 工作流；请先使用 workflow-retry 或 workflow-cancel`,
          )
        }
        const provider = new GitHubProvider()
        let verifiedDoneIssue: Awaited<ReturnType<GitHubProvider['getIssue']>> | null = null
        if (existingStatus === 'DONE') {
          verifiedDoneIssue = await provider.getIssue(repo.remote_url, issueNumber)
          if (!verifiedDoneIssue.ok) {
            throw new Error(
              `无法核对 issue ${externalRef} 的远端状态：${verifiedDoneIssue.error.detail}`,
            )
          }
          if (verifiedDoneIssue.value.state !== 'open') {
            throw new Error(
              `issue ${externalRef} 对应工作流已 DONE 且远端原单当前已关闭（state=${verifiedDoneIssue.value.state}）；请先在 GitHub 重新打开（Reopen）原单后再执行 issue-redrive`,
            )
          }
        }
        if (!allowDuplicatePr) {
          const liveOpenOrMerged = await findLiveOpenOrMergedPrsForExternalIssue({
            repoId: repo.id,
            remoteUrl: repo.remote_url,
            externalIssue: externalRef,
            pullRequestStates: provider,
          })
          if (!liveOpenOrMerged.ok) {
            throw new Error(
              `无法核对 issue ${externalRef} 的历史绑定 PR 远端状态：${liveOpenOrMerged.error.detail}`,
            )
          }
          // #721-4：上代已终态 DONE 工作流正常合入的历史 merged PR 自动豁免；任何远端仍 open 的 PR 或 CANCELLED/FAILED 残留的已合并 PR 继续阻断
          const blockingPrs = liveOpenOrMerged.value.filter(
            (entry) => !(entry.liveState === 'merged' && entry.workflowStatus === 'DONE'),
          )
          if (blockingPrs.length > 0) {
            const first = blockingPrs[0]
            throw new Error(
              `issue ${externalRef} 仍存在远端 ${first?.liveState ?? 'open'} PR #${first?.prNumber ?? '?'}（task=${first?.taskId ?? '?'}，status=${first?.taskStatus ?? '?'}）；请先运行 ticket-reconcile-pr / 关闭旧 PR，或显式传入 --allow-duplicate-pr`,
            )
          }
        }
        const preflight = await managedIngressPreflight(repo, process.env)
        if (!preflight.ok) throw new Error(preflight.error.detail)
        const driven = await runManagedIssue(
          {
            issueUrl,
            repoId: repo.id,
            label: repo.issue_label,
            managed: {
              operatorRedrive: true,
              ...(allowDuplicatePr ? { allowDuplicatePr: true as const } : {}),
              externalRef,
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
            getIssue: (remoteUrl, num) =>
              verifiedDoneIssue !== null && remoteUrl === repo.remote_url && num === issueNumber
                ? Promise.resolve(verifiedDoneIssue)
                : provider.getIssue(remoteUrl, num),
            listIssueComments: (remoteUrl, num) => provider.listIssueComments(remoteUrl, num),
          },
        )
        if (!driven.ok) throw new Error(driven.error.detail)
        printJson({ issue: ref, ...driven.value })
        return
      }
      case 'ticket-reconcile-pr': {
        if (rest.length === 0 || rest[0]?.startsWith('--')) {
          throw new Error('用法：managed ticket-reconcile-pr <task UUID>')
        }
        const taskId = uuid(rest[0] ?? '', 'task ID')
        const provider = new GitHubProvider()
        const res = await reconcileManagedTicketPrReality({
          taskId,
          pullRequestStates: provider,
          now: new Date().toISOString(),
        })
        if (!res.ok) throw new Error(res.error.detail)
        printJson(res.value)
        return
      }
      case 'workflow-reconcile': {
        if (rest.length === 0 || rest[0]?.startsWith('--')) {
          throw new Error('用法：managed workflow-reconcile <workflow UUID>')
        }
        const workflowId = uuid(rest[0] ?? '', 'workflow ID')
        const provider = new GitHubProvider()
        const res = await reconcileManagedWorkflowReality({
          workflowId,
          pullRequestStates: provider,
          now: new Date().toISOString(),
        })
        if (!res.ok) throw new Error(res.error.detail)
        printJson(res.value)
        return
      }
      case 'check-prune-terminal': {
        const flags = parseFlags(rest, ['dry-run'], ['dry-run'])
        const res = await pruneTerminalOpenCheckTargets({
          dryRun: flags.has('dry-run'),
          now: new Date().toISOString(),
        })
        printJson(res)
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
      case 'rule-promote': {
        if (rest[0]?.startsWith('--'))
          throw new Error(
            '用法：managed rule-promote <request UUID> --revision N --key DECISION_KEY [--polarity select|exclude] [--exclude-option OPTION]',
          )
        const requestId = uuid(rest[0] ?? '', 'request ID')
        const flags = parseFlags(rest.slice(1), [
          'revision',
          'key',
          'polarity',
          'exclude-option',
          'statement',
          'valid-from',
          'valid-until',
          'supersedes',
        ])
        const polarityRaw = optional(flags, 'polarity')
        if (polarityRaw !== undefined && polarityRaw !== 'select' && polarityRaw !== 'exclude') {
          throw new Error('--polarity 只支持 select 或 exclude')
        }
        const excludeOption = optional(flags, 'exclude-option')
        const result = await promoteHumanAnswerToProjectRule({
          request_id: requestId,
          revision: positiveInteger(required(flags, 'revision'), '--revision'),
          decision_key: required(flags, 'key'),
          actor: 'local-operator',
          now: new Date().toISOString(),
          ...(polarityRaw === undefined ? {} : { polarity: polarityRaw }),
          ...(excludeOption === undefined ? {} : { excluded_option_id: excludeOption }),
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
          auto_fulfill_siblings: true,
        })
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'rule-list': {
        const flags = parseFlags(rest, ['project', 'active-only'], ['active-only'])
        const projectId = uuid(required(flags, 'project'), '--project')
        const activeOnly = flags.has('active-only')
        const result = await queryProjectDecisionDetails(projectId, {
          includeInactive: !activeOnly,
        })
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value)
        return
      }
      case 'rule-revoke': {
        if (rest[0]?.startsWith('--'))
          throw new Error(
            '用法：managed rule-revoke <decision UUID> --owner OWNER --reason TEXT --confirm',
          )
        const decisionId = uuid(rest[0] ?? '', 'decision ID')
        const flags = parseFlags(rest.slice(1), ['owner', 'reason', 'confirm'], ['confirm'])
        if (!flags.has('confirm')) throw new Error('rule-revoke 需要显式 --confirm')
        const result = await revokeProjectDecision(
          decisionId,
          required(flags, 'owner'),
          required(flags, 'reason'),
          new Date().toISOString(),
        )
        if (!result.ok) throw new Error(result.error.detail)
        printJson({ revoked: decisionId })
        return
      }
      case 'supervise-once': {
        const flags = parseFlags(rest, ['task', 'repo', 'harness'])
        const taskRaw = optional(flags, 'task')
        const repoRaw = optional(flags, 'repo')
        const harnessRaw = optional(flags, 'harness')
        const taskId = taskRaw === undefined ? undefined : uuid(taskRaw, '--task')
        const repoId = repoRaw === undefined ? undefined : uuid(repoRaw, '--repo')
        const runtime = await resolveSupervisorRuntimeConfig({
          ...(harnessRaw === undefined ? {} : { harness: harnessRaw }),
        })
        const provider = new GitHubProvider()
        const result = await tickTianwenSupervisor(
          {
            actionDeps: actionGatewayDeps(),
            pullRequestStates: provider,
            requiredChecks: provider,
            issueGateway: provider,
            allowedProfiles: runtime.allowedProfiles,
            runtimeVersion: runtime.runtimeVersion,
            ...(runtime.decide === undefined ? {} : { decide: runtime.decide }),
          },
          {
            ...(taskId === undefined ? {} : { taskId }),
            ...(repoId === undefined ? {} : { repoId }),
          },
        )
        if (!result.ok) throw new Error(result.error.detail)
        printJson(result.value ?? { idle: true })
        return
      }
      case 'autonomy-report': {
        const flags = parseFlags(
          rest,
          ['repo', 'since', 'until', 'window-days', 'manifest', 'json', 'markdown'],
          ['json', 'markdown'],
        )
        const manifestPath = optional(flags, 'manifest')
        if (manifestPath !== undefined) {
          for (const incompatible of ['repo', 'since', 'until', 'window-days']) {
            if (flags.has(incompatible)) {
              throw new Error(`--manifest 与 --${incompatible} 不能同时使用`)
            }
          }
          const rawManifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
          const parsedManifest = parseOriginalIssueManifestFile(rawManifest)
          const report = await reconcileOriginalIssueManifest(parsedManifest)
          if (flags.has('json')) {
            printJson(report)
          } else if (flags.has('markdown')) {
            console.log(formatOriginalIssueManifestMarkdown(report))
          } else {
            console.log(formatOriginalIssueManifestText(report))
          }
          return
        }
        const repoRaw = optional(flags, 'repo')
        const repoId = repoRaw === undefined ? undefined : uuid(repoRaw, '--repo')
        const since = optional(flags, 'since')
        const until = optional(flags, 'until')
        const windowDaysRaw = optional(flags, 'window-days')
        const windowDays =
          windowDaysRaw === undefined ? undefined : positiveInteger(windowDaysRaw, '--window-days')
        const report = await evaluateAutonomyMetrics({
          ...(repoId === undefined ? {} : { repoId }),
          ...(since === undefined ? {} : { since }),
          ...(until === undefined ? {} : { until }),
          ...(windowDays === undefined ? {} : { windowDays }),
        })
        if (flags.has('json')) {
          printJson(report)
        } else if (flags.has('markdown')) {
          console.log(formatAutonomyMetricsMarkdown(report))
        } else {
          console.log(formatAutonomyMetricsText(report))
        }
        return
      }
      case 'ticket-worker':
        await runExternalTicketWorker(rest)
        return
      default:
        throw new Error(`未知子命令「${command}」；用法：keel managed --help`)
    }
  } catch (error) {
    reportFailure(error)
  }
}

function parseOriginalIssueManifestFile(raw: unknown): OriginalIssueManifestInput {
  let batchStartedAt: string | undefined
  let rawEntries: unknown
  if (Array.isArray(raw)) {
    rawEntries = raw
  } else if (typeof raw === 'object' && raw !== null) {
    const obj = raw as Record<string, unknown>
    if (typeof obj.batch_started_at === 'string' && obj.batch_started_at.trim() !== '') {
      batchStartedAt = obj.batch_started_at.trim()
    }
    rawEntries = obj.entries
  } else {
    throw new Error('--manifest 文件必须是 JSON 数组或包含 entries 数组的对象')
  }
  if (!Array.isArray(rawEntries)) {
    throw new Error('--manifest 缺少合法的 entries 数组')
  }
  const entries: OriginalIssueManifestEntry[] = []
  for (let i = 0; i < rawEntries.length; i += 1) {
    const item = rawEntries[i]
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new Error(`--manifest entries[${i}] 必须是对象`)
    }
    const rec = item as Record<string, unknown>
    const externalIssue =
      typeof rec.external_issue === 'string' && rec.external_issue.trim() !== ''
        ? rec.external_issue.trim()
        : undefined
    let issueNumber: number
    if (rec.issue_number !== undefined) {
      if (
        typeof rec.issue_number !== 'number' ||
        !Number.isInteger(rec.issue_number) ||
        rec.issue_number <= 0 ||
        rec.issue_number > 2_147_483_647
      ) {
        throw new Error(`--manifest entries[${i}].issue_number 必须是 1..2147483647 的正整数`)
      }
      issueNumber = rec.issue_number
    } else if (externalIssue !== undefined) {
      const m = /#([1-9][0-9]{0,8})$/.exec(externalIssue)
      const parsed = m?.[1] !== undefined ? Number(m[1]) : Number.NaN
      if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 2_147_483_647) {
        throw new Error(`--manifest entries[${i}].external_issue 缺少合法正整数编号`)
      }
      issueNumber = parsed
    } else {
      throw new Error(`--manifest entries[${i}] 必须提供 issue_number 或 external_issue`)
    }
    let repoId: string | undefined
    if (rec.repo_id !== undefined) {
      if (typeof rec.repo_id !== 'string' || rec.repo_id.trim() === '') {
        throw new Error(`--manifest entries[${i}].repo_id 必须是非空 UUID`)
      }
      repoId = uuid(rec.repo_id.trim(), `--manifest entries[${i}].repo_id`)
    }
    const target = rec.expected_completion_target
    if (
      target !== undefined &&
      target !== 'branch_ready' &&
      target !== 'pr_ready' &&
      target !== 'merged'
    ) {
      throw new Error(`--manifest entries[${i}].expected_completion_target 非法`)
    }
    entries.push({
      issue_number: issueNumber,
      ...(repoId === undefined ? {} : { repo_id: repoId }),
      ...(typeof rec.remote_url === 'string' && rec.remote_url.trim() !== ''
        ? { remote_url: rec.remote_url.trim() }
        : {}),
      ...(externalIssue === undefined ? {} : { external_issue: externalIssue }),
      ...(target === undefined ? {} : { expected_completion_target: target }),
      ...(typeof rec.first_eligible_at === 'string' && rec.first_eligible_at.trim() !== ''
        ? { first_eligible_at: rec.first_eligible_at.trim() }
        : {}),
    })
  }
  return {
    ...(batchStartedAt === undefined ? {} : { batch_started_at: batchStartedAt }),
    entries,
  }
}

function actionGatewayDeps(checkTimeoutMs?: number): ManagedActionGatewayDeps {
  return {
    push: new GitCliPushGateway(),
    pullRequests: new GitHubProvider(),
    ...(checkTimeoutMs === undefined ? {} : { checkTimeoutMs }),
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

async function runExternalTicketWorker(argv: readonly string[]): Promise<void> {
  const flags = parseFlags(argv, ['once', 'interval', 'task', 'harness', 'model'], ['once'])
  const once = flags.has('once')
  const intervalRaw = optional(flags, 'interval')
  const intervalMs = intervalRaw === undefined ? 1000 : positiveInteger(intervalRaw, '--interval')
  const taskRaw = optional(flags, 'task')
  const taskId = taskRaw === undefined ? undefined : uuid(taskRaw, '--task')
  const harness = optional(flags, 'harness')
  const model = optional(flags, 'model')
  const worker = await createManagedTicketWorker({
    ...(harness === undefined ? {} : { harness }),
    ...(model === undefined ? {} : { model }),
  })
  const ownIdentity = readRuntimeIdentity({ bypassCache: true })
  const runOnce = async (): Promise<boolean> => {
    const res = await tickManagedTicket(worker, taskId)
    if (!res.ok) throw new Error(res.error.detail)
    if (res.value !== null) {
      printJson(res.value)
      return true
    }
    return false
  }
  if (once) {
    await runOnce()
    return
  }
  const stop = createStopToken()
  const onSignal = (): void => stop.request()
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  try {
    while (!stop.requested) {
      const worked = await runOnce()
      if (!worked) {
        if (ownIdentity.manifestStatus === 'verified' && ownIdentity.runtimeDigest !== null) {
          const serviceRt = await asRole('keel_control', async (c) => {
            const r = await c.query<{
              status: string
              checkpoint: Record<string, unknown> | null
            }>(`SELECT status, checkpoint FROM worker_health WHERE name='service' LIMIT 1`)
            return r.rows[0]
          }).catch(() => undefined)
          const rt =
            serviceRt?.checkpoint?.runtime !== null &&
            typeof serviceRt?.checkpoint?.runtime === 'object'
              ? (serviceRt.checkpoint.runtime as Record<string, unknown>)
              : null
          const serviceDigest = typeof rt?.runtime_digest === 'string' ? rt.runtime_digest : null
          const serviceManifest =
            typeof rt?.manifest_status === 'string' ? rt.manifest_status : null
          if (
            serviceRt?.status === 'RUNNING' &&
            serviceManifest === 'verified' &&
            serviceDigest !== null &&
            serviceDigest !== ownIdentity.runtimeDigest
          ) {
            console.warn(
              JSON.stringify({
                event: 'ticket_worker_version_drift_exit',
                own_digest: ownIdentity.runtimeDigest,
                service_digest: serviceDigest,
                exit_code: 75,
                detail:
                  '检测到 serve 已切换至新版 verified 制品，独立 ticket-worker 空闲退出 75 以便 systemd 重载新版',
              }),
            )
            process.exitCode = 75
            return
          }
        }
        await interruptibleSleep(intervalMs, stop)
      }
    }
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }
}
