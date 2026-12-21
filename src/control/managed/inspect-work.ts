import type { PoolClient } from 'pg'
import { type ErrorKind, makeError, type Result } from '../../contracts/errors.js'
import type {
  ManagedTicketStageRecord,
  ManagedTicketTask,
  ManagedWorkflow,
  ManagedWorkflowNode,
} from '../../contracts/managed.js'
import { isControlPlaneSecretKey } from '../../execution/host-env.js'
import { asRole } from '../../fact/db.js'
import { collectConfiguredGitHubSecrets } from '../../fact/github-auth.js'
import type { PullRequestMergeQueueSnapshot } from '../../fact/github-merge-queue-read.js'
import { parseRemoteUrl } from '../../fact/github-remote.js'
import {
  type InspectPullRequestSnapshot,
  inspectPullRequest,
  inspectPullRequestMergeQueue,
} from '../../fact/inspect-pull-request.js'
import type { DecisionRequest } from '../../generated/managed.js'
import { parseRepoVerification } from '../../shared/project-verification.js'
import { redactSecretsInText } from '../../shared/redact.js'
import {
  MEANINGFUL_PROGRESS_EVENT_TYPES,
  PURE_HEARTBEAT_PROGRESS_KINDS,
  type TicketLivenessProjection,
} from './liveness-policy.js'
import { readTicketLivenessInTx } from './liveness-store.js'
import {
  queryWorkflowObligationLedgerInTx,
  readLatestObligationLedgerInTx,
} from './requirement-obligations.js'
import {
  type ManagedLifecycleProjection,
  projectManagedTicketLifecycle,
  projectManagedWorkflowLifecycle,
} from './state-machine.js'
import {
  buildCleanOwnerEscalationSpec,
  isInternalSupervisoryMenuOptions,
  projectLegacySupervisoryOwnerOptions,
} from './supervisor-handoff.js'

type ManagedRef = `ticket:${string}` | `workflow:${string}`
type PrSnapshot = InspectPullRequestSnapshot
type Binding = 'same_head' | 'head_mismatch' | 'historical' | 'unverified' | 'unmanaged'
type CheckSource = 'target' | 'repo' | 'none'

type OwnerDecision = {
  readonly ticket: `ticket:${string}`
  readonly request_id: string
  readonly revision: number
  readonly action_category: string
  readonly excerpt: string
  readonly options: readonly { readonly id: string; readonly text: string }[]
  readonly options_truncated?: true
}

type CheckEvidence = {
  readonly id: string
  readonly number: number
  readonly head_sha: string
  readonly status: 'PENDING' | 'CHECKING' | 'READY' | 'FAILED'
  readonly pr_ref?: string
  readonly observed_at?: string
  readonly evidence_digest?: string
}

type TicketEvidence = {
  readonly updated_at: string
  readonly stage: {
    readonly name: ManagedTicketTask['current_stage']
    readonly attempt?: number
    readonly status?: ManagedTicketStageRecord['status']
    readonly output_commit?: string
    readonly evidence_digest?: string
  }
  readonly node?: {
    readonly workflow: `workflow:${string}`
    readonly key: string
    readonly graph_version: number
    readonly status: ManagedWorkflowNode['status']
  }
  readonly check_target?: CheckEvidence
  readonly liveness?: Pick<
    TicketLivenessProjection,
    'liveness_state' | 'deadline_at' | 'anomaly' | 'owner'
  > & {
    readonly last_progress_at?: string | null
    readonly next_eligible_action?: string
  }
}

type WorkflowEvidence = {
  readonly updated_at: string
  readonly graph_version: number
  readonly nodes: Readonly<Partial<Record<ManagedWorkflowNode['status'], number>>>
  readonly last_progress?: {
    readonly at: string
    readonly event: string
    readonly node_key?: string
  }
  readonly obligations?: {
    readonly ledger_revision: number
    readonly active: number
    readonly satisfied: number
    readonly uncovered: number
    readonly stale: number
    readonly items: readonly {
      readonly obligation_id: string
      readonly coverage_status: string
      readonly min_valid_ledger_revision: number
      readonly node_key?: string
      readonly commit_sha?: string
      readonly stage?: string
      readonly evidence_digest?: string
      readonly ledger_revision?: number
      readonly basis?: string
      readonly check_commands?: readonly string[]
    }[]
  }
  readonly root_verification?: {
    readonly status: 'PASSED' | 'FAILED' | 'DEFERRED'
    readonly integrated_commit?: string
    readonly reused_single_node?: boolean
    readonly failure_code?: string
    readonly failure_class?: string
    readonly progress_fingerprint?: string
    readonly used_repair_rounds?: number
    readonly next_retry_at?: string | null
    readonly responsibility?: string
    readonly next_step?: string
  }
}

type Managed = {
  readonly ref: ManagedRef
  readonly completion_target: ManagedTicketTask['completion_target']
  readonly raw_status: string
  readonly lifecycle: ManagedLifecycleProjection['lifecycle']
  readonly responsibility: ManagedLifecycleProjection['responsibleParty']
  readonly next_step: string
  readonly evidence: TicketEvidence | WorkflowEvidence
  readonly owner_decisions?: readonly OwnerDecision[]
  readonly owner_decisions_truncated?: true
}

export type PrView = 'state' | 'checks' | 'queue'

type InspectWorkValue =
  | Pick<PrSnapshot, 'number' | 'disposition'>
  | PrSnapshot
  | PullRequestMergeQueueSnapshot
  | {
      readonly kind: 'ticket' | 'workflow' | 'issue'
      readonly ref: string
      readonly managed: Managed
    }
  | {
      readonly kind: 'pr'
      readonly ref: string
      readonly managed: Managed | null
      readonly pr: PrSnapshot
      readonly required_checks_source: CheckSource
      readonly binding: Binding
    }

type InspectErrorReason =
  | 'invalid_ref'
  | 'unregistered_repo'
  | 'ambiguous_repo'
  | 'ambiguous_ref'
  | 'not_found'
  | 'database'
  | 'pr_snapshot'
  | 'repo_config'

type InspectFailure = {
  readonly version: 1
  readonly ok: false
  readonly error: {
    readonly kind: ErrorKind
    readonly detail: string
    readonly retryable: boolean
    readonly reason: InspectErrorReason
    readonly candidates?: readonly ManagedRef[]
    readonly candidates_truncated?: true
  }
}

export type InspectWorkResult =
  | { readonly version: 1; readonly ok: true; readonly value: InspectWorkValue }
  | InspectFailure

const MAX_CANDIDATES = 8
const MAX_DECISIONS = 3
const MAX_OPTIONS = 16
const UUID_REF =
  /^(ticket|workflow):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
const WORK_URL =
  /^(https?:\/\/[^/?#@\\\s]+)\/([^/?#\\\s]+)\/([^/?#\\\s]+)\/(issues|pull)\/([1-9][0-9]*)\/?$/i

type LocalRef = { readonly kind: 'ticket' | 'workflow'; readonly id: string }
type ExternalRef = {
  readonly kind: 'issue' | 'pr'
  readonly origin: string
  readonly slug: string
  readonly number: number
}

type ParsedRef = LocalRef | ExternalRef

type Repo = {
  readonly id: string
  readonly remote_url: string
  readonly origin: string
  readonly slug: string
}
type CheckTarget = {
  readonly id: string
  readonly task_id: string
  readonly remote_url: string
  readonly pr_url: string
  readonly pr_number: number
  readonly base_branch: string
  readonly head_sha: string
  readonly status: CheckEvidence['status']
  readonly last_observed_at: Date | null
  readonly evidence_digest: string | null
  readonly required_checks: readonly string[]
}

function fail(
  reason: InspectErrorReason,
  kind: ErrorKind,
  detail: string,
  retryable = makeError(kind, detail).retryable,
): InspectFailure {
  return { version: 1, ok: false, error: { reason, kind, detail, retryable } }
}

function ambiguous(candidates: readonly ManagedRef[]): InspectFailure {
  const result = fail(
    'ambiguous_ref',
    'CONFIG_INVALID',
    '此 URL 对应多个 managed 工作项，请使用带类型的引用。',
  )
  return {
    ...result,
    error: {
      ...result.error,
      candidates: candidates.slice(0, MAX_CANDIDATES),
      ...(candidates.length > MAX_CANDIDATES ? { candidates_truncated: true } : {}),
    },
  }
}

function parseExternalRef(ref: string): ExternalRef | null {
  const match = WORK_URL.exec(ref)
  if (match === null) return null
  const [, origin, owner, repo, path, rawNumber] = match
  const number = Number(rawNumber)
  if (!Number.isSafeInteger(number)) return null
  const remote = parseRemoteUrl(`${origin}/${owner}/${repo}.git`)
  if (!remote.ok || remote.value.origin === undefined) return null
  // 公网 provider 固定使用 api.github.com，无法核实其他 scheme 或端口上的事实。
  if (remote.value.host === 'github.com' && remote.value.origin !== 'https://github.com')
    return null
  return {
    kind: path?.toLowerCase() === 'issues' ? 'issue' : 'pr',
    origin: remote.value.origin,
    slug: `${remote.value.owner}/${remote.value.repo}`,
    number,
  }
}

function parseRef(ref: string): ParsedRef | null {
  const value = ref.trim()
  if (value.length > 2048) return null
  const local = UUID_REF.exec(value)
  if (local?.[2] !== undefined) {
    return {
      kind: local[1]?.toLowerCase() === 'ticket' ? 'ticket' : 'workflow',
      id: local[2].toLowerCase(),
    }
  }
  return parseExternalRef(value)
}

function sameRepository(ref: ExternalRef, remoteUrl: string): boolean {
  const parsed = parseRemoteUrl(remoteUrl)
  return (
    parsed.ok &&
    parsed.value.origin === ref.origin &&
    `${parsed.value.owner}/${parsed.value.repo}`.toLowerCase() === ref.slug.toLowerCase()
  )
}

async function matchingRepos(c: PoolClient, ref: ExternalRef): Promise<readonly Repo[]> {
  const { rows } = await c.query<{ id: string; remote_url: string }>(
    "SELECT id, remote_url FROM repo WHERE provider='github' ORDER BY id",
  )
  const matches: Repo[] = []
  for (const row of rows) {
    const parsed = parseRemoteUrl(row.remote_url)
    if (!parsed.ok) continue
    const { origin, owner, repo } = parsed.value
    const slug = `${owner}/${repo}`
    if (origin === ref.origin && slug.toLowerCase() === ref.slug.toLowerCase()) {
      matches.push({ id: row.id, remote_url: parsed.value.remoteUrl, origin, slug })
      if (matches.length === 2) break
    }
  }
  return matches
}

function externalUrl(ref: ExternalRef, repo: Repo): string {
  return `${repo.origin}/${repo.slug}/${ref.kind === 'issue' ? 'issues' : 'pull'}/${ref.number}`
}

async function issueCandidates(
  c: PoolClient,
  repo: Repo,
  ref: ExternalRef,
): Promise<readonly ManagedRef[]> {
  const full = externalUrl(ref, repo).toLowerCase()
  const alias = [`${repo.slug.toLowerCase()}#${ref.number}`, `#${ref.number}`, full, `${full}/`]
  const origin = new URL(repo.origin)
  if (origin.port === '') {
    const defaultPort = origin.protocol === 'https:' ? '443' : '80'
    const explicitPortUrl = `${origin.origin}:${defaultPort}${full.slice(origin.origin.length)}`
    alias.push(explicitPortUrl, `${explicitPortUrl}/`)
  }
  const result = await c.query<{ ref: ManagedRef }>(
    `WITH issue_owners AS (
       SELECT 'managed_workflow' AS kind, id FROM managed_workflow
       WHERE repo_id=$1 AND lower(external_issue)=ANY($2::text[])
       UNION
       SELECT 'managed_node', n.id FROM managed_workflow_node n
       JOIN managed_workflow w ON w.id=n.workflow_id
       WHERE w.repo_id=$1 AND lower(n.external_issue)=ANY($2::text[])
       UNION
       SELECT owner_kind, owner_id FROM managed_issue_claim
       WHERE repo_id=$1 AND lower(issue_ref)=ANY($2::text[])
     ), refs AS (
       SELECT 'workflow:' || w.id::text AS ref FROM issue_owners o
       JOIN managed_workflow w ON w.id=o.id AND w.repo_id=$1
       WHERE o.kind='managed_workflow'
       UNION
       SELECT COALESCE('ticket:' || t.id::text, 'workflow:' || w.id::text)
       FROM issue_owners o JOIN managed_workflow_node n ON n.id=o.id
       JOIN managed_workflow w ON w.id=n.workflow_id AND w.repo_id=$1
       LEFT JOIN managed_ticket_task t ON t.id=n.ticket_task_id AND t.repo_id=$1
       WHERE o.kind='managed_node'
     ) SELECT ref FROM refs ORDER BY ref LIMIT $3`,
    [repo.id, alias, MAX_CANDIDATES + 1],
  )
  return result.rows.map((row) => row.ref)
}

type DecisionRow = {
  readonly id: string
  readonly revision: number
  readonly task_id: string
  readonly question: string
  readonly action_category: string
  readonly options: DecisionRequest['options']
}

function redactDecisionText(text: string, secrets: readonly string[]): string {
  return redactSecretsInText(text, secrets)
    .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1***@')
    .replace(/(https?:\/\/[^\s"'`<>?#]+)\?[^\s"'`<>]*/gi, '$1?***')
}

function excerpt(text: string, limit: number, secrets: readonly string[]): string {
  const compact = redactDecisionText(text, secrets).replace(/\s+/g, ' ').trim()
  return compact.length <= limit ? compact : `${compact.slice(0, limit - 1)}…`
}

async function ownerDecisions(
  c: PoolClient,
  ref: LocalRef,
): Promise<Pick<Managed, 'owner_decisions' | 'owner_decisions_truncated'>> {
  const result = await c.query<DecisionRow>(
    `SELECT d.id,d.revision,t.id AS task_id,d.question,d.options,d.action_category
     FROM managed_ticket_task t
     JOIN managed_decision_request d ON d.managed_ticket_task_id=t.id
       AND d.id=t.pending_decision_id AND d.revision=t.pending_decision_revision
     WHERE t.status='WAITING_HUMAN' AND d.status='WAITING_HUMAN'
       AND ${
         ref.kind === 'ticket'
           ? 't.id=$1'
           : `EXISTS (
         SELECT 1 FROM managed_workflow_node n JOIN managed_workflow w ON w.id=n.workflow_id
         WHERE w.id=$1 AND w.repo_id=t.repo_id AND n.ticket_task_id=t.id
           AND n.graph_version=w.current_graph_version
       )`
}
     ORDER BY d.created_at,d.id LIMIT $2`,
    [ref.id, MAX_DECISIONS + 1],
  )
  if (result.rows.length === 0) return {}
  const secrets = [
    ...collectConfiguredGitHubSecrets(process.env),
    ...Object.entries(process.env).flatMap(([key, value]) =>
      value !== undefined && isControlPlaneSecretKey(key) ? [value] : [],
    ),
  ].sort((left, right) => right.length - left.length)
  return {
    owner_decisions: result.rows.slice(0, MAX_DECISIONS).map((row) => {
      const sanitized = isInternalSupervisoryMenuOptions(row.options)
        ? buildCleanOwnerEscalationSpec({
            currentActionCategory: row.action_category,
            currentQuestion: row.question,
          })
        : null
      const sourceOptions =
        sanitized !== null
          ? projectLegacySupervisoryOwnerOptions(row.options, sanitized)
          : row.options
      const options = sourceOptions.slice(0, MAX_OPTIONS).flatMap((option) => {
        if (typeof option?.id !== 'string' || typeof option.text !== 'string') return []
        if (option.id.length > 100 || redactDecisionText(option.id, secrets) !== option.id)
          return []
        return [{ id: option.id, text: excerpt(option.text, 120, secrets) }]
      })
      return {
        ticket: `ticket:${row.task_id}`,
        request_id: row.id,
        revision: row.revision,
        action_category: excerpt(sanitized?.actionCategory ?? row.action_category, 128, secrets),
        excerpt: excerpt(sanitized?.question ?? row.question, 240, secrets),
        options,
        ...(options.length < sourceOptions.length ? { options_truncated: true } : {}),
      }
    }),
    ...(result.rows.length > MAX_DECISIONS ? { owner_decisions_truncated: true } : {}),
  }
}

function project(
  ref: ManagedRef,
  completion_target: Managed['completion_target'],
  lifecycle: ManagedLifecycleProjection,
  evidence: Managed['evidence'],
): Managed {
  return {
    ref,
    completion_target,
    raw_status: lifecycle.rawStatus,
    lifecycle: lifecycle.lifecycle,
    responsibility: lifecycle.responsibleParty,
    next_step: lifecycle.nextAction,
    evidence,
  }
}

async function inspectWorkflow(c: PoolClient, ref: LocalRef): Promise<Managed | null> {
  const row = (
    await c.query<
      Pick<
        ManagedWorkflow,
        'status' | 'completion_target' | 'last_error' | 'current_graph_version'
      > & { updated_at: Date }
    >(
      `SELECT status,completion_target,last_error,current_graph_version,updated_at
     FROM managed_workflow WHERE id=$1`,
      [ref.id],
    )
  ).rows[0]
  if (row === undefined) return null
  const counts = await c.query<{ status: ManagedWorkflowNode['status']; count: number }>(
    `SELECT status,count(*)::int AS count FROM managed_workflow_node
     WHERE workflow_id=$1 AND graph_version=$2 GROUP BY status ORDER BY status`,
    [ref.id, row.current_graph_version],
  )
  const nodeCounts = Object.fromEntries(
    counts.rows.map(({ status, count }) => [status, count]),
  ) as Partial<Record<ManagedWorkflowNode['status'], number>>
  const hasLedger = (await readLatestObligationLedgerInTx(c, ref.id)) !== null
  const ledgerSummary = hasLedger ? await queryWorkflowObligationLedgerInTx(c, ref.id) : null
  const rootEvent = (
    await c.query<{ type: string; payload: Record<string, unknown> }>(
      `SELECT type, payload FROM managed_workflow_event
       WHERE workflow_id=$1
         AND type IN ('ManagedWorkflowRootVerificationPassed','ManagedWorkflowRootVerificationFailed','ManagedWorkflowRootVerificationDeferred')
       ORDER BY seq DESC LIMIT 1`,
      [ref.id],
    )
  ).rows[0]
  const latestProgress = (
    await c.query<{ occurred_at: Date; event: string; node_key: string | null }>(
      `SELECT occurred_at, event, node_key FROM (
         SELECT occurred_at, type AS event, NULL::text AS node_key
         FROM managed_workflow_event
         WHERE workflow_id=$1
         UNION ALL
         SELECT e.occurred_at, e.type AS event, n.node_key
         FROM managed_workflow_node n
         JOIN managed_ticket_event e ON e.task_id=n.ticket_task_id
         WHERE n.workflow_id=$1 AND n.graph_version=$2
           AND (
             e.type = ANY($3::text[])
             OR (
               e.type = 'ManagedTicketProgress'
               AND LOWER(COALESCE(e.payload->>'kind', '')) <> ALL($4::text[])
             )
           )
       ) progress
       ORDER BY occurred_at DESC
       LIMIT 1`,
      [
        ref.id,
        row.current_graph_version,
        [...MEANINGFUL_PROGRESS_EVENT_TYPES],
        [...PURE_HEARTBEAT_PROGRESS_KINDS],
      ],
    )
  ).rows[0]
  const baseLifecycle = projectManagedWorkflowLifecycle(row.status, row.last_error)
  const rootNextStep =
    rootEvent !== undefined &&
    rootEvent.type !== 'ManagedWorkflowRootVerificationPassed' &&
    typeof rootEvent.payload.next_step === 'string'
      ? rootEvent.payload.next_step
      : null
  const refinedNextAction =
    row.status === 'PAUSED' && (row.last_error ?? '').startsWith('OWNER_BUDGET_EXHAUSTED:')
      ? '所有者总预算已耗尽或授权已撤销，更新预算/策略后恢复'
      : row.status === 'PAUSED' && (row.last_error ?? '').startsWith('AUTH_BLOCKED:')
        ? '授权或委托策略不可用，重新授权后恢复工作流'
        : row.status === 'PAUSED' && rootNextStep !== null
          ? rootNextStep
          : row.status === 'PAUSED' &&
              row.current_graph_version === 0 &&
              baseLifecycle.lifecycle !== 'PAUSED'
            ? '规划期暂态暂停，等待冷却后自动重规划或执行 workflow-retry'
            : !['DONE', 'FAILED', 'CANCELLED'].includes(row.status) &&
                baseLifecycle.lifecycle !== 'PAUSED' &&
                (nodeCounts.PR_READY ?? 0) > 0
              ? '子节点已达交付目标，等待工作流协调器认领完成归档与根验证'
              : baseLifecycle.nextAction
  const lifecycle: ManagedLifecycleProjection = {
    ...baseLifecycle,
    nextAction: refinedNextAction,
  }
  return {
    ...project(`workflow:${ref.id}`, row.completion_target, lifecycle, {
      updated_at: row.updated_at.toISOString(),
      graph_version: row.current_graph_version,
      nodes: nodeCounts,
      ...(latestProgress === undefined
        ? {}
        : {
            last_progress: {
              at: latestProgress.occurred_at.toISOString(),
              event: latestProgress.event,
              ...(latestProgress.node_key === null ? {} : { node_key: latestProgress.node_key }),
            },
          }),
      ...(ledgerSummary?.ok
        ? {
            obligations: {
              ledger_revision: ledgerSummary.value.ledger_revision,
              active: ledgerSummary.value.active_count,
              satisfied: ledgerSummary.value.satisfied_count,
              uncovered: ledgerSummary.value.uncovered_obligation_ids.length,
              stale: ledgerSummary.value.stale_obligation_ids.length,
              items: ledgerSummary.value.obligations
                .filter((o) => o.status === 'ACTIVE')
                .map((o) => ({
                  obligation_id: o.obligation_id,
                  coverage_status: o.coverage_status,
                  min_valid_ledger_revision: o.min_valid_ledger_revision,
                  ...(o.satisfied_by === null
                    ? {}
                    : {
                        node_key: o.satisfied_by.node_key,
                        commit_sha: o.satisfied_by.commit_sha,
                        stage: o.satisfied_by.stage,
                        evidence_digest: o.satisfied_by.evidence_digest,
                        ledger_revision: o.satisfied_by.ledger_revision,
                        ...(o.satisfied_by.basis === undefined
                          ? {}
                          : { basis: o.satisfied_by.basis }),
                        ...(o.satisfied_by.check_commands === undefined
                          ? {}
                          : { check_commands: o.satisfied_by.check_commands }),
                      }),
                })),
            },
          }
        : {}),
      ...(rootEvent === undefined
        ? {}
        : rootEvent.type === 'ManagedWorkflowRootVerificationPassed'
          ? {
              root_verification: {
                status: 'PASSED' as const,
                integrated_commit: String(rootEvent.payload.integrated_commit ?? ''),
                reused_single_node: Boolean(rootEvent.payload.reused_single_node),
              },
            }
          : {
              root_verification: {
                status:
                  rootEvent.type === 'ManagedWorkflowRootVerificationDeferred'
                    ? ('DEFERRED' as const)
                    : ('FAILED' as const),
                failure_code: String(rootEvent.payload.failureCode ?? 'ROOT_VERIFICATION_FAILED'),
                ...(typeof rootEvent.payload.failure_class === 'string'
                  ? { failure_class: rootEvent.payload.failure_class }
                  : {}),
                ...(typeof rootEvent.payload.progress_fingerprint === 'string'
                  ? { progress_fingerprint: rootEvent.payload.progress_fingerprint }
                  : {}),
                ...(typeof rootEvent.payload.used_repair_rounds === 'number'
                  ? { used_repair_rounds: rootEvent.payload.used_repair_rounds }
                  : {}),
                ...(typeof rootEvent.payload.next_retry_at === 'string'
                  ? { next_retry_at: rootEvent.payload.next_retry_at }
                  : {}),
                ...(typeof rootEvent.payload.responsibility === 'string'
                  ? { responsibility: rootEvent.payload.responsibility }
                  : {}),
                ...(typeof rootEvent.payload.next_step === 'string'
                  ? { next_step: rootEvent.payload.next_step }
                  : {}),
              },
            }),
    }),
    ...(await ownerDecisions(c, ref)),
  }
}

const CHECK_TARGET_COLUMNS = `id,task_id,remote_url,pr_url,pr_number,base_branch,head_sha,status,
  last_observed_at,evidence_digest,required_checks`

function checkEvidence(target: CheckTarget, includeRef: boolean): CheckEvidence {
  const parsed = includeRef ? parseExternalRef(target.pr_url) : null
  const prRef =
    parsed?.kind === 'pr' &&
    parsed.number === target.pr_number &&
    sameRepository(parsed, target.remote_url)
      ? `${parsed.origin}/${parsed.slug}/pull/${parsed.number}`
      : null
  return {
    id: target.id,
    number: target.pr_number,
    head_sha: target.head_sha,
    status: target.status,
    ...(prRef === null ? {} : { pr_ref: prRef }),
    ...(target.last_observed_at === null
      ? {}
      : { observed_at: target.last_observed_at.toISOString() }),
    ...(target.evidence_digest === null ? {} : { evidence_digest: target.evidence_digest }),
  }
}

type TicketRow = Pick<
  ManagedTicketTask,
  'completion_target' | 'status' | 'last_error' | 'current_stage'
> & {
  readonly updated_at: Date
  readonly stage_attempt: number | null
  readonly stage_status: ManagedTicketStageRecord['status'] | null
  readonly output_commit: string | null
  readonly evidence_digest: string | null
  readonly workflow_id: string | null
  readonly graph_version: number
  readonly node_key: string
  readonly node_status: ManagedWorkflowNode['status']
}

async function inspectTicket(
  c: PoolClient,
  ref: LocalRef,
  prTarget?: CheckTarget | null,
): Promise<{ readonly managed: Managed; readonly latestTargetId: string | null } | null> {
  const row = (
    await c.query<TicketRow>(
      `SELECT t.completion_target,t.status,t.last_error,t.current_stage,t.updated_at,
            s.attempt AS stage_attempt,s.status AS stage_status,s.output_commit,s.evidence_digest,
            n.workflow_id,n.graph_version,n.node_key,n.status AS node_status
     FROM managed_ticket_task t
     LEFT JOIN LATERAL (
       SELECT attempt,status,output_commit,evidence_digest FROM managed_ticket_stage
       WHERE task_id=t.id AND stage=t.current_stage ORDER BY attempt DESC LIMIT 1
     ) s ON true
     LEFT JOIN (
       managed_workflow_node n JOIN managed_workflow w ON w.id=n.workflow_id
     ) ON n.ticket_task_id=t.id AND w.repo_id=t.repo_id
     WHERE t.id=$1`,
      [ref.id],
    )
  ).rows[0]
  if (row === undefined) return null
  const latestTarget = (
    await c.query<CheckTarget>(
      `SELECT ${CHECK_TARGET_COLUMNS} FROM managed_check_target WHERE task_id=$1
     ORDER BY created_at DESC,id DESC LIMIT 1`,
      [ref.id],
    )
  ).rows[0]
  const target = prTarget === undefined ? latestTarget : prTarget
  const live = await readTicketLivenessInTx(c, ref.id)
  const projection = projectManagedTicketLifecycle({
    status: row.status,
    completionTarget: row.completion_target,
    lastError: row.last_error,
    nextEligibleAt:
      row.status === 'READY' && live?.liveness_state === 'valid_wait' && live.next_eligible_at
        ? new Date(live.next_eligible_at).toISOString()
        : null,
    hasOperatorPause: row.status === 'PAUSED' && live?.owner === 'human_operator',
  })
  const lifecycle =
    row.status === 'DONE' && row.node_status !== 'ARCHIVED'
      ? {
          ...projection,
          nextAction:
            row.workflow_id === null
              ? '已达成 ticket 的交付目标。'
              : '已达成 ticket 的交付目标，等待工作流节点归档。',
        }
      : projection
  return {
    managed: {
      ...project(`ticket:${ref.id}`, row.completion_target, lifecycle, {
        updated_at: row.updated_at.toISOString(),
        ...(live && {
          liveness: {
            liveness_state: live.liveness_state,
            deadline_at: live.deadline_at,
            anomaly: live.anomaly,
            owner: live.owner,
            last_progress_at: live.last_meaningful_progress_at,
            next_eligible_action: live.next_eligible_action,
          },
        }),
        stage: {
          name: row.current_stage,
          ...(row.stage_attempt === null ? {} : { attempt: row.stage_attempt }),
          ...(row.stage_status === null ? {} : { status: row.stage_status }),
          ...(row.output_commit !== null && /^[a-f0-9]{7,64}$/.test(row.output_commit)
            ? { output_commit: row.output_commit }
            : {}),
          ...(row.evidence_digest !== null && /^[a-f0-9]{64}$/.test(row.evidence_digest)
            ? { evidence_digest: row.evidence_digest }
            : {}),
        },
        ...(row.workflow_id === null
          ? {}
          : {
              node: {
                workflow: `workflow:${row.workflow_id}`,
                key: row.node_key,
                graph_version: row.graph_version,
                status: row.node_status,
              },
            }),
        ...(target == null ? {} : { check_target: checkEvidence(target, prTarget === undefined) }),
      }),
      ...(lifecycle.lifecycle === 'NEEDS_OWNER' ? await ownerDecisions(c, ref) : {}),
    },
    latestTargetId: latestTarget?.id ?? null,
  }
}

type PrLookup = {
  readonly kind: 'pr_lookup'
  readonly ref: string
  readonly repo: Repo
  readonly number: number
  readonly requiredChecks: readonly string[]
  readonly checksSource: CheckSource
  readonly managed: Managed | null
  readonly target: CheckTarget | null
  readonly historical: boolean
}

function samePr(ref: ExternalRef, url: string): boolean {
  const parsed = parseExternalRef(url)
  return (
    parsed?.kind === 'pr' &&
    parsed.origin === ref.origin &&
    parsed.number === ref.number &&
    parsed.slug.toLowerCase() === ref.slug.toLowerCase()
  )
}

async function lookupPr(
  c: PoolClient,
  ref: ExternalRef,
  repo: Repo,
  view?: PrView,
): Promise<PrLookup | InspectFailure> {
  const { rows } = await c.query<CheckTarget>(
    `SELECT ${CHECK_TARGET_COLUMNS} FROM managed_check_target
     WHERE repo_id=$1 AND pr_number=$2::bigint ORDER BY created_at DESC,id DESC`,
    [repo.id, ref.number],
  )
  const tickets = new Map<string, CheckTarget | null>()
  for (const target of rows) {
    if (
      sameRepository(ref, target.remote_url) &&
      samePr(ref, target.pr_url) &&
      !tickets.has(target.task_id)
    ) {
      tickets.set(target.task_id, target)
    }
    if (tickets.size > MAX_CANDIDATES) break
  }
  if (tickets.size <= MAX_CANDIDATES) {
    const { rows: handoffs } = await c.query<{ id: string; pr_url: string }>(
      `SELECT id,handoff->'pull_request'->>'url' AS pr_url FROM managed_ticket_task
       WHERE repo_id=$1 AND handoff->'pull_request'->>'number'=$2 ORDER BY id`,
      [repo.id, String(ref.number)],
    )
    for (const handoff of handoffs) {
      if (!tickets.has(handoff.id) && samePr(ref, handoff.pr_url ?? ''))
        tickets.set(handoff.id, null)
      if (tickets.size > MAX_CANDIDATES) break
    }
  }
  if (tickets.size > 1)
    return ambiguous([...tickets.keys()].sort().map((id): ManagedRef => `ticket:${id}`))
  const entry = tickets.entries().next().value
  const target = entry?.[1] ?? null
  const ticket =
    !entry || view ? null : await inspectTicket(c, { kind: 'ticket', id: entry[0] }, target)
  const checks =
    view === 'state' || view === 'queue'
      ? { ok: true as const, value: [] }
      : target === null
        ? await repoRequiredChecks(c, repo.id)
        : { ok: true as const, value: target.required_checks }
  if (!checks.ok) return fail('repo_config', 'CONFIG_INVALID', '仓库检查契约无效。')
  return {
    kind: 'pr_lookup',
    ref: externalUrl(ref, repo),
    repo,
    number: ref.number,
    requiredChecks: checks.value,
    checksSource: target !== null ? 'target' : checks.value.length === 0 ? 'none' : 'repo',
    managed: ticket?.managed ?? null,
    target,
    historical: target !== null && target.id !== ticket?.latestTargetId,
  }
}

async function repoRequiredChecks(
  c: PoolClient,
  repoId: string,
): Promise<Result<readonly string[]>> {
  const row = (
    await c.query<{ verification_contract: unknown }>(
      'SELECT verification_contract FROM repo WHERE id=$1',
      [repoId],
    )
  ).rows[0]
  if (row?.verification_contract == null) return { ok: true, value: [] }
  const contract = parseRepoVerification(row.verification_contract)
  return contract.ok
    ? {
        ok: true,
        value: contract.value.checks.flatMap((check) =>
          check.kind === 'remote' ? [check.name] : [],
        ),
      }
    : contract
}

async function localLookup(
  c: PoolClient,
  ref: ParsedRef,
  view?: PrView,
): Promise<InspectWorkResult | PrLookup> {
  let local: LocalRef
  let displayRef: string
  if ('id' in ref) {
    local = ref
    displayRef = `${ref.kind}:${ref.id}`
  } else {
    const [repo, duplicate] = await matchingRepos(c, ref)
    if (repo === undefined)
      return fail('unregistered_repo', 'NOT_FOUND', 'URL 对应的 GitHub 仓库未注册。')
    if (duplicate !== undefined) {
      return fail('ambiguous_repo', 'CONFIG_INVALID', 'URL 对应多个仓库注册，请修正仓库映射。')
    }
    if (ref.kind === 'pr') return lookupPr(c, ref, repo, view)
    const candidates = await issueCandidates(c, repo, ref)
    if (candidates.length > 1) return ambiguous(candidates)
    const first = candidates[0]
    if (first === undefined) return fail('not_found', 'NOT_FOUND', '此 Issue 没有 managed 工作项。')
    local = {
      kind: first.startsWith('ticket:') ? 'ticket' : 'workflow',
      id: first.slice(first.indexOf(':') + 1),
    }
    displayRef = externalUrl(ref, repo)
  }
  const managed =
    local.kind === 'workflow'
      ? await inspectWorkflow(c, local)
      : (await inspectTicket(c, local))?.managed
  if (managed == null) return fail('not_found', 'NOT_FOUND', '找不到指定类型的 managed 工作项。')
  return {
    version: 1,
    ok: true,
    value: { kind: ref.kind === 'issue' ? 'issue' : local.kind, ref: displayRef, managed },
  }
}

function prBinding(local: PrLookup, pr: PrSnapshot): Binding {
  if (local.managed === null) return 'unmanaged'
  if (local.historical) return 'historical'
  if (local.target === null) return 'unverified'
  return local.target.head_sha === pr.headSha ? 'same_head' : 'head_mismatch'
}

function reconcilePrProjection(local: PrLookup, pr: PrSnapshot, binding: Binding): Managed | null {
  const managed = local.managed
  if (managed?.raw_status !== 'PR_READY') return managed
  const checks = Object.values(pr.checks)
  const checksPassed = checks.length > 0 && checks.every((check) => check.status === 'success')
  const targetReady =
    binding === 'same_head' && local.target?.status === 'READY' && pr.disposition !== 'CLOSED'
  if (targetReady && checksPassed) return managed
  if (targetReady && local.requiredChecks.length === 0) {
    return { ...managed, next_step: '本地已记录 PR_READY，绑定的检查契约为空。' }
  }
  return {
    ...managed,
    lifecycle: 'WAITING',
    responsibility: 'delivery_gateway',
    next_step: '等待网关核对当前 PR 状态、提交与必需检查。',
  }
}

export async function inspectWork(ref: string, view?: PrView): Promise<InspectWorkResult> {
  const parsed = parseRef(ref)
  if (parsed === null)
    return fail(
      'invalid_ref',
      'CONFIG_INVALID',
      '请输入 ticket:UUID、workflow:UUID 或 GitHub Issue/PR URL。',
    )
  if (view && parsed.kind !== 'pr')
    return fail('invalid_ref', 'CONFIG_INVALID', 'state、checks 和 queue 视图需要 PR URL。')
  let local: InspectWorkResult | PrLookup
  try {
    local = await asRole('keel_control', async (c) => {
      await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
      return localLookup(c, parsed, view)
    })
  } catch {
    return fail('database', 'WORKSPACE_ERROR', '无法读取 managed 工作项数据库。')
  }
  if (!('kind' in local)) return local

  try {
    if (view === 'queue') {
      const queue = await inspectPullRequestMergeQueue({
        repoId: local.repo.id,
        remoteUrl: local.repo.remote_url,
        number: local.number,
        ...(local.target === null
          ? {}
          : { expected: { headSha: local.target.head_sha, baseBranch: local.target.base_branch } }),
      })
      return queue.ok
        ? { version: 1, ok: true, value: queue.value }
        : fail(
            'pr_snapshot',
            queue.error.kind,
            '无法核对已注册仓库的当前 PR 队列。',
            queue.error.retryable,
          )
    }
    const snapshot = await inspectPullRequest({
      repoId: local.repo.id,
      remoteUrl: local.repo.remote_url,
      number: local.number,
      requiredChecks: view === 'state' ? [] : local.requiredChecks,
    })
    if (!snapshot.ok) {
      return fail(
        'pr_snapshot',
        snapshot.error.kind,
        '无法读取已注册仓库的 PR 快照。',
        snapshot.error.retryable,
      )
    }
    const pr = snapshot.value
    if (view === 'state')
      return { version: 1, ok: true, value: { number: pr.number, disposition: pr.disposition } }
    if (view === 'checks') return { version: 1, ok: true, value: pr }
    const binding = prBinding(local, pr)
    return {
      version: 1,
      ok: true,
      value: {
        kind: 'pr',
        ref: local.ref,
        managed: reconcilePrProjection(local, pr, binding),
        required_checks_source: local.checksSource,
        binding,
        pr,
      },
    }
  } catch {
    return fail('pr_snapshot', 'HARNESS_UNAVAILABLE', '无法读取已注册仓库的 PR 快照。')
  }
}
