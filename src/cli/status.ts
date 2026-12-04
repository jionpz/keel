/**
 * keel status —— 按仓库只读查询当前执行中、等人工与接入排队/阻塞/过滤可见性。
 */

import {
  type IntakeVisibilityItem,
  queryRepoQueueStatus,
  type RepoQueueStatus,
} from '../control/intake-visibility.js'
import { parseArgs } from './argv.js'

const HELP = `用法:
  keel status --repo <repoId|remoteUrl> [--json]

按仓库只读查询当前执行中、等人工与接入队列/阻塞/过滤明细。
单条 managed 工作流 / ticket 状态请使用 \`keel managed workflow-status <id>\` 或 \`keel managed ticket-status <id>\`。`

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

function printRepoQueueStatus(queue: RepoQueueStatus): void {
  console.log(
    `repo ${queue.repo.id}: ${queue.repo.remote_url} [${queue.repo.ingress_engine}] label=${queue.repo.issue_label} dep_check=${queue.repo.issue_dependency_check}`,
  )
  console.log(
    `  counts: running=${queue.counts.running} waiting_human=${queue.counts.waiting_human} queued_capacity=${queue.counts.queued_capacity} blocked_dependency=${queue.counts.blocked_dependency} filtered_out=${queue.counts.filtered_out}`,
  )
  if (queue.running.length > 0) {
    console.log('running:')
    for (const item of queue.running) {
      console.log(
        `  [${item.engine}] ${item.id} ${item.status} ${item.external_ref ?? '(no-ref)'} ${item.title}`,
      )
    }
  }
  if (queue.waiting_human.length > 0) {
    console.log('waiting_human:')
    for (const item of queue.waiting_human) {
      console.log(
        `  [${item.engine}] ${item.id} ${item.status} ${item.external_ref ?? '(no-ref)'} ${item.title}`,
      )
    }
  }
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

export async function statusMain(argv: readonly string[]): Promise<void> {
  const { positionals, flags } = parseArgs(argv)
  if (flags.help === true) {
    console.log(HELP)
    return
  }

  if (positionals.length > 0) {
    console.error(
      'status: legacy task 查询已移除；请使用 --repo <id|url> 查仓库队列，或使用 keel managed workflow-status / ticket-status',
    )
    process.exitCode = 1
    return
  }

  if (flags.repo === undefined) {
    console.log(HELP)
    return
  }

  if (typeof flags.repo !== 'string' || flags.repo.trim() === '') {
    console.error('status: --repo 需要仓库 UUID 或 remote_url')
    process.exitCode = 1
    return
  }

  const repoKey = flags.repo.trim()
  const queue = await queryRepoQueueStatus(repoKey)
  if (queue === null) {
    console.error(`status: 找不到仓库 ${repoKey}`)
    process.exitCode = 1
    return
  }
  if (flags.json === true) {
    console.log(JSON.stringify(queue, null, 2))
  } else {
    printRepoQueueStatus(queue)
  }
}
