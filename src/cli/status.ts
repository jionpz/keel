/**
 * keel status —— 按仓库只读查询当前执行中、等人工与接入排队/阻塞/过滤可见性。
 */

import { execFileSync } from 'node:child_process'
import {
  type IntakeVisibilityItem,
  queryRepoQueueStatus,
  type RepoQueueStatus,
} from '../control/intake-visibility.js'
import {
  type AutonomyEvaluationReport,
  evaluateAutonomyProductionReadiness,
} from '../control/managed/autonomy-evaluation.js'
import {
  type OwnerAttentionProjection,
  queryOwnerAttentionProjection,
} from '../control/managed/owner-decision-card.js'
import { listRuntimeUpgrades } from '../control/managed/runtime-upgrade-store.js'
import { listSystemicIncidents } from '../control/managed/systemic-healing-store.js'
import { asRole } from '../fact/db.js'
import { readRuntimeIdentity } from '../shared/runtime-version.js'
import { parseArgs } from './argv.js'

const HELP = `用法:
  keel status [--repo <repoId|remoteUrl>] [--json]

只读查询仓库当前执行中、等人工与接入队列/阻塞/过滤明细。
省略 --repo 时，优先匹配当前目录 Git 仓库；若未命中，则自动展示唯一或全部已注册仓库。
单条 managed 工作流 / ticket 状态请使用 \`keel work inspect workflow:<id>\` 或 \`keel work inspect ticket:<id>\`。`

export interface StatusMainDeps {
  readonly queryQueue?: (repoIdOrUrl: string) => Promise<RepoQueueStatus | null>
  readonly listRepos?: () => Promise<readonly { readonly id: string }[]>
  readonly detectOriginUrl?: () => string | null
  readonly evaluateAutonomy?: (repoId: string) => Promise<AutonomyEvaluationReport | null>
}

function defaultDetectOriginUrl(): string | null {
  try {
    const out = execFileSync('git', ['remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return out === '' ? null : out
  } catch {
    return null
  }
}

async function defaultListRepos(): Promise<readonly { readonly id: string }[]> {
  return asRole('keel_control', async (client) => {
    const res = await client.query<{ id: string }>('SELECT id FROM repo ORDER BY created_at, id')
    return res.rows
  })
}

function formatIntakeLine(item: IntakeVisibilityItem): string {
  if (item.status === 'queued_capacity') {
    const slots =
      item.active_count !== null && item.concurrency_limit !== null
        ? ` slots=${item.active_count}/${item.concurrency_limit}`
        : ''
    return `  #${item.issue_number} ${item.issue_title} [${item.reason}${slots}]`
  }
  if (item.status === 'blocked_dependency') {
    const blockers =
      item.blocker_numbers.length > 0
        ? ` blockers=${item.blocker_numbers.map((n) => `#${n}`).join(',')}`
        : ''
    return `  #${item.issue_number} ${item.issue_title} [${item.reason}${blockers}]`
  }
  return `  #${item.issue_number} ${item.issue_title} [${item.reason}]`
}

function printActiveItems(
  heading: string,
  items: readonly RepoQueueStatus['running'][number][],
): void {
  if (items.length === 0) return
  console.log(`${heading}:`)
  for (const item of items) {
    console.log(
      `  [${item.engine}] ${item.id} ${item.status} ${item.external_ref ?? '(no-ref)'} ${item.title}`,
    )
  }
}

function printRepoQueueStatus(
  queue: RepoQueueStatus,
  autonomy?: AutonomyEvaluationReport | null,
): void {
  console.log(
    `repo ${queue.repo.id}: ${queue.repo.remote_url} [${queue.repo.ingress_engine}] label=${queue.repo.issue_label} dep_check=${queue.repo.issue_dependency_check}`,
  )
  console.log(
    `  counts: running=${queue.counts.running} ready=${queue.counts.ready} paused=${queue.counts.paused} waiting_external=${queue.counts.waiting_external} waiting_human=${queue.counts.waiting_human} queued_capacity=${queue.counts.queued_capacity} blocked_dependency=${queue.counts.blocked_dependency} filtered_out=${queue.counts.filtered_out}`,
  )
  console.log(
    `  governance_samples: completed_workflows=${queue.governance_samples.completed_workflows} delegated=${queue.governance_samples.delegated_decisions} human_confirmed=${queue.governance_samples.human_confirmed_decisions} uncertain_or_failed=${queue.governance_samples.uncertain_or_failed_actions}`,
  )
  if (autonomy !== undefined && autonomy !== null) {
    const auth = autonomy.cohorts.authorized_cohort
    const allStuck = autonomy.cohorts.all_tasks.permanently_stuck_tasks.count
    const svc = autonomy.single_version_certification
    const merges = autonomy.merged_original_issues.production_all_issues
    const mergeRate =
      merges.on_time_rate === null ? '无到期样本' : `${(merges.on_time_rate * 100).toFixed(1)}%`
    const origAll = autonomy.original_issue_delivery.all_original_issues
    const origAuth = autonomy.original_issue_delivery.authorized_original_issues
    const fmtOrig = (r: { readonly rate: number | null }) =>
      r.rate === null ? '样本不足' : `${(r.rate * 100).toFixed(1)}%`
    const rtId = readRuntimeIdentity()
    console.log(
      `  runtime: version=${rtId.version} commit=${rtId.sourceCommit?.slice(0, 8) ?? '—'} digest=${rtId.runtimeDigest ?? '—'} manifest=${rtId.manifestStatus}`,
    )
    console.log(
      `  production_issue_merges: on_time_unattended=${merges.on_time_unattended}/${merges.matured} (${mergeRate}) unmatured=${merges.unmatured}`,
    )
    console.log(
      `  original_issues: all_due=${origAll.due_issues} on_time=${origAll.on_time_delivered}/${origAll.due_issues} (${fmtOrig(origAll.on_time_delivery_rate)}) unattended=${origAll.unattended_on_time_delivered}/${origAll.due_issues} (${fmtOrig(origAll.unattended_on_time_delivery_rate)}) | authorized_due=${origAuth.due_issues} on_time=${origAuth.on_time_delivered}/${origAuth.due_issues} unattended=${origAuth.unattended_on_time_delivered}/${origAuth.due_issues}`,
    )
    console.log(
      `  autonomy: verdict=${autonomy.verdict} scope=${autonomy.verdict_scope} release=${svc.target_release ?? '—'} certified=${svc.certified} authorized=${auth.delivered_unattended}/${auth.matured_tasks} (${(auth.unattended_delivery_rate.rate * 100).toFixed(1)}%) interventions_per_100=${auth.human_interventions_per_100_tasks} stuck=${allStuck} actionable_human=${autonomy.actionable_human_items.length}`,
    )
  }
  printActiveItems('running', queue.running)
  printActiveItems('ready', queue.ready)
  printActiveItems('paused', queue.paused)
  printActiveItems('waiting_external', queue.waiting_external)
  printActiveItems('waiting_human', queue.waiting_human)
  if (queue.queued_capacity.length > 0) {
    console.log('queued_capacity:')
    for (const item of queue.queued_capacity) console.log(formatIntakeLine(item))
  }
  if (queue.blocked_dependency.length > 0) {
    console.log('blocked_dependency:')
    for (const item of queue.blocked_dependency) console.log(formatIntakeLine(item))
  }
  if (queue.filtered_out.length > 0) {
    console.log('filtered_out:')
    for (const item of queue.filtered_out) console.log(formatIntakeLine(item))
  }
}

function printSystemicAndUpgrades(
  incidents: readonly Awaited<ReturnType<typeof listSystemicIncidents>>[number][],
  upgrades: readonly Awaited<ReturnType<typeof listRuntimeUpgrades>>[number][],
  ownerAttention?: OwnerAttentionProjection | null,
): void {
  if (
    ownerAttention !== undefined &&
    ownerAttention !== null &&
    ownerAttention.needs_owner.length > 0
  ) {
    console.log('needs_owner:')
    for (const card of ownerAttention.needs_owner) {
      console.log(
        `  [${card.action_category}] repo=${card.repo_id} affected=${card.affected_tasks.length} suppressed=${card.suppressed_duplicate_count} ${card.root_cause?.reasons.join('；') ?? card.fact}`,
      )
      if (card.root_cause?.matched_rules?.length) {
        console.log(`    rules=${card.root_cause.matched_rules.join(', ')}`)
      }
      console.log(
        `    recommendation=${card.recommendation.status}${card.recommendation.option_id ? `:${card.recommendation.option_id}` : ''} ${card.recommendation.summary}`,
      )
      if (card.recommendation.status === 'divergent' || card.recommendation.status === 'partial') {
        for (const opinion of card.recommendation.opinions) {
          console.log(
            `    opinion=${opinion.option_id} tasks=${opinion.task_ids.join(',')} ${opinion.summary}`,
          )
        }
      }
      for (const member of card.affected_tasks) {
        const pr = member.pr_number === null ? '' : ` PR #${member.pr_number}`
        const head = member.head_sha === null ? '' : ` head_sha=${member.head_sha}`
        const rec =
          member.recommended_option_id === null
            ? ' rec=none'
            : ` rec=${member.recommended_option_id}${member.recommendation_source ? `(${member.recommendation_source})` : ''}`
        console.log(
          `    ${member.ticket_title}${pr} task=${member.task_id} req=${member.request_id} revision=${member.request_revision}${head}${rec}`,
        )
      }
    }
  }
  if (incidents.length > 0) {
    console.log('systemic_incidents:')
    for (const inc of incidents) {
      const target = inc.target_remote_url ?? '—'
      const issue = inc.issue_number === null ? '—' : `#${inc.issue_number}`
      const affected = inc.affected_task_ids.length
      console.log(
        `  [${inc.status}] ${inc.id.slice(0, 8)} ${inc.attribution}:${inc.root_cause_code} target=${target} issue=${issue} affected=${affected} failures=${inc.recovery_failures}/${inc.max_recovery_failures}${inc.last_error ? ` err=${inc.last_error}` : ''}`,
      )
    }
  }
  if (upgrades.length > 0) {
    console.log('runtime_upgrades:')
    for (const upg of upgrades) {
      console.log(
        `  [${upg.status}] ${upg.id.slice(0, 8)} ${upg.component} ${upg.from_version ?? '?'}->${upg.to_version} digest=${upg.to_digest.slice(0, 12)} rollback_verified=${upg.rollback_verified}${upg.last_error ? ` err=${upg.last_error}` : ''}`,
      )
    }
  }
}

export async function statusMain(
  argv: readonly string[],
  deps: StatusMainDeps = {},
): Promise<void> {
  const { positionals, flags } = parseArgs(argv)
  if (flags.help === true) {
    console.log(HELP)
    return
  }

  if (positionals.length > 0) {
    console.error(
      'status: 使用 --repo <id|url> 查询仓库队列，使用 keel work inspect <ref> 查询单个工作项',
    )
    process.exitCode = 1
    return
  }

  const queryQueue = deps.queryQueue ?? queryRepoQueueStatus
  const listRepos = deps.listRepos ?? defaultListRepos
  const detectOriginUrl = deps.detectOriginUrl ?? defaultDetectOriginUrl
  const evaluateAutonomy =
    deps.evaluateAutonomy ??
    (async (repoId: string) => {
      try {
        return await evaluateAutonomyProductionReadiness({ repoId, windowDays: 30 })
      } catch {
        return null
      }
    })
  const asJson = flags.json === true
  const loadSystemicSnapshot =
    deps.queryQueue === undefined
      ? async (repoId?: string) => {
          const [systemicIncidents, runtimeUpgrades, ownerAttention] = await Promise.all([
            listSystemicIncidents({ activeOnly: true, limit: 10 }).catch(() => []),
            listRuntimeUpgrades({ limit: 5 }).catch(() => []),
            queryOwnerAttentionProjection(repoId === undefined ? {} : { repoId }).catch(() => null),
          ])
          return { systemicIncidents, runtimeUpgrades, ownerAttention }
        }
      : async (_repoId?: string) => ({
          systemicIncidents: [] as const,
          runtimeUpgrades: [] as const,
          ownerAttention: null as OwnerAttentionProjection | null,
        })

  if (flags.repo === undefined) {
    const originUrl = detectOriginUrl()
    if (originUrl !== null) {
      const matched = await queryQueue(originUrl)
      if (matched !== null) {
        const [autonomy, sysSnap] = await Promise.all([
          evaluateAutonomy(matched.repo.id),
          loadSystemicSnapshot(matched.repo.id),
        ])
        if (asJson) {
          console.log(
            JSON.stringify(
              {
                repos: [autonomy === null ? matched : { ...matched, autonomy }],
                ...(sysSnap.ownerAttention !== null && sysSnap.ownerAttention.needs_owner.length > 0
                  ? { owner_attention: sysSnap.ownerAttention }
                  : {}),
                ...(sysSnap.systemicIncidents.length > 0
                  ? { systemic_incidents: sysSnap.systemicIncidents }
                  : {}),
                ...(sysSnap.runtimeUpgrades.length > 0
                  ? { runtime_upgrades: sysSnap.runtimeUpgrades }
                  : {}),
              },
              null,
              2,
            ),
          )
        } else {
          printRepoQueueStatus(matched, autonomy)
          printSystemicAndUpgrades(
            sysSnap.systemicIncidents,
            sysSnap.runtimeUpgrades,
            sysSnap.ownerAttention,
          )
        }
        return
      }
    }

    const repos = await listRepos()
    if (repos.length === 0) {
      const sysSnap = await loadSystemicSnapshot()
      if (asJson) {
        console.log(
          JSON.stringify(
            {
              repos: [],
              ...(sysSnap.systemicIncidents.length > 0
                ? { systemic_incidents: sysSnap.systemicIncidents }
                : {}),
              ...(sysSnap.runtimeUpgrades.length > 0
                ? { runtime_upgrades: sysSnap.runtimeUpgrades }
                : {}),
            },
            null,
            2,
          ),
        )
      } else {
        console.log('尚未注册仓库；请先运行 keel register-repo <remoteUrl> --local-path <目录>')
        printSystemicAndUpgrades(sysSnap.systemicIncidents, sysSnap.runtimeUpgrades)
      }
      return
    }

    if (repos.length === 1) {
      const only = repos[0]
      const queue = only ? await queryQueue(only.id) : null
      if (queue === null) {
        console.error('status: 已注册仓库队列查询失败')
        process.exitCode = 1
        return
      }
      const [autonomy, sysSnap] = await Promise.all([
        evaluateAutonomy(queue.repo.id),
        loadSystemicSnapshot(queue.repo.id),
      ])
      if (asJson) {
        console.log(
          JSON.stringify(
            {
              repos: [autonomy === null ? queue : { ...queue, autonomy }],
              ...(sysSnap.ownerAttention !== null && sysSnap.ownerAttention.needs_owner.length > 0
                ? { owner_attention: sysSnap.ownerAttention }
                : {}),
              ...(sysSnap.systemicIncidents.length > 0
                ? { systemic_incidents: sysSnap.systemicIncidents }
                : {}),
              ...(sysSnap.runtimeUpgrades.length > 0
                ? { runtime_upgrades: sysSnap.runtimeUpgrades }
                : {}),
            },
            null,
            2,
          ),
        )
      } else {
        printRepoQueueStatus(queue, autonomy)
        printSystemicAndUpgrades(
          sysSnap.systemicIncidents,
          sysSnap.runtimeUpgrades,
          sysSnap.ownerAttention,
        )
      }
      return
    }

    const queues: RepoQueueStatus[] = []
    const autonomies: (AutonomyEvaluationReport | null)[] = []
    for (const repo of repos) {
      const q = await queryQueue(repo.id)
      if (q !== null) {
        queues.push(q)
        autonomies.push(await evaluateAutonomy(q.repo.id))
      }
    }
    const sysSnap = await loadSystemicSnapshot()
    if (asJson) {
      console.log(
        JSON.stringify(
          {
            repos: queues.map((q, i) => {
              const a = autonomies[i]
              return a === undefined || a === null ? q : { ...q, autonomy: a }
            }),
            ...(sysSnap.ownerAttention !== null && sysSnap.ownerAttention.needs_owner.length > 0
              ? { owner_attention: sysSnap.ownerAttention }
              : {}),
            ...(sysSnap.systemicIncidents.length > 0
              ? { systemic_incidents: sysSnap.systemicIncidents }
              : {}),
            ...(sysSnap.runtimeUpgrades.length > 0
              ? { runtime_upgrades: sysSnap.runtimeUpgrades }
              : {}),
          },
          null,
          2,
        ),
      )
      return
    }
    queues.forEach((queue, idx) => {
      if (idx > 0) console.log('')
      printRepoQueueStatus(queue, autonomies[idx])
    })
    printSystemicAndUpgrades(
      sysSnap.systemicIncidents,
      sysSnap.runtimeUpgrades,
      sysSnap.ownerAttention,
    )
    return
  }

  if (typeof flags.repo !== 'string' || flags.repo.trim() === '') {
    console.error('status: --repo 需要仓库 UUID 或 remote_url')
    process.exitCode = 1
    return
  }

  const repoKey = flags.repo.trim()
  const queue = await queryQueue(repoKey)
  if (queue === null) {
    console.error(`status: 找不到仓库 ${repoKey}`)
    process.exitCode = 1
    return
  }
  const [autonomy, sysSnap] = await Promise.all([
    evaluateAutonomy(queue.repo.id),
    loadSystemicSnapshot(queue.repo.id),
  ])
  if (asJson) {
    console.log(
      JSON.stringify(
        {
          ...(autonomy === null ? queue : { ...queue, autonomy }),
          ...(sysSnap.ownerAttention !== null && sysSnap.ownerAttention.needs_owner.length > 0
            ? { owner_attention: sysSnap.ownerAttention }
            : {}),
          ...(sysSnap.systemicIncidents.length > 0
            ? { systemic_incidents: sysSnap.systemicIncidents }
            : {}),
          ...(sysSnap.runtimeUpgrades.length > 0
            ? { runtime_upgrades: sysSnap.runtimeUpgrades }
            : {}),
        },
        null,
        2,
      ),
    )
  } else {
    printRepoQueueStatus(queue, autonomy)
    printSystemicAndUpgrades(
      sysSnap.systemicIncidents,
      sysSnap.runtimeUpgrades,
      sysSnap.ownerAttention,
    )
  }
}
