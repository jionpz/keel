/**
 * PR 标题与正文的共享生成逻辑。
 *
 * 只消费已经落库的 managed ticket 阶段事实，不在开 PR 时重新向模型要事实：
 * - 无仓库标题规则时，保留合规票名或取实际语义提交的 Conventional 首行；
 * - 有模板时按同一模板渲染 header，并做 header 正则校验；
 * - 正文按章节呈现问题、改动、验证和交付证据，缺哪类事实就整节省略；
 * - `Keel Task`、`Closes`、`keel:v1` 等兼容标记一并由本模块收口。
 */

import type { ManagedTicketStageName, ManagedTicketStageRecord } from '../contracts/managed.js'
import { parseIssueUrl } from '../fact/github-provider.js'
import { parseRemoteUrl } from '../fact/github-remote.js'
import {
  type CommitMessageFields,
  commitSubjectValidator,
  isDefaultConventionalCommitSubject,
  parseCommitHeader,
  type RepoCommitPolicy,
} from '../shared/commit-policy.js'

const ABSOLUTE_REF = /^([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)#([1-9]\d*)$/
const RELATIVE_REF = /^#([1-9]\d*)$/
const MANAGED_ISSUE_TITLE_ENVELOPE_RE = /^GitHub\s+issue\s+\S+?[：:]\s*/i

/** 剥离 managed 接单信封前缀（`GitHub issue owner/repo#N：...`），兼容新单与存量 `ticket_title`。 */
export function stripManagedIssueTitleEnvelope(raw: string): string {
  const stripped = raw.replace(MANAGED_ISSUE_TITLE_ENVELOPE_RE, '').trim()
  return stripped !== '' ? stripped : raw
}

export type IssueReferenceClosingMode = 'closes' | 'refs'

export interface IssueReferenceItem {
  readonly ref: string
  readonly closingMode?: IssueReferenceClosingMode
}

interface IssueReference {
  readonly key: string
  readonly line: string
}

function repoSlug(remoteUrl: string | null | undefined): { host: string; slug: string } | null {
  if (remoteUrl === null || remoteUrl === undefined) return null
  const parsed = parseRemoteUrl(remoteUrl)
  return parsed.ok
    ? { host: parsed.value.host, slug: `${parsed.value.owner}/${parsed.value.repo}`.toLowerCase() }
    : null
}

function issueReference(
  externalRef: string,
  sameRepo: { host: string; slug: string } | null,
  closingMode: IssueReferenceClosingMode = 'closes',
): IssueReference | null {
  const keyword = closingMode === 'refs' ? 'Refs' : 'Closes'
  const ref = externalRef.trim()
  if (/^https?:\/\//i.test(ref)) {
    const issue = parseIssueUrl(ref)
    if (!issue.ok) return null
    const source = repoSlug(issue.value.remoteUrl)
    if (source === null) return null
    const number = issue.value.number
    if (!Number.isSafeInteger(number) || number < 1) return null
    const sameHost = source.host === sameRepo?.host
    return {
      key: `${source.host}/${source.slug}#${number}`,
      line:
        sameHost && source.slug === sameRepo?.slug
          ? `${keyword} #${number}`
          : `Refs ${sameHost ? `${source.slug}#${number}` : `https://${source.host}/${source.slug}/issues/${number}`}`,
    }
  }
  const relative = RELATIVE_REF.exec(ref)
  if (relative !== null) {
    if (sameRepo === null) return null
    const number = relative[1] as string
    if (!Number.isSafeInteger(Number(number))) return null
    return { key: `${sameRepo.host}/${sameRepo.slug}#${number}`, line: `${keyword} #${number}` }
  }

  const absolute = ABSOLUTE_REF.exec(ref)
  if (absolute === null) return null
  const owner = absolute[1] as string
  const repo = absolute[2] as string
  const number = absolute[3] as string
  if (!Number.isSafeInteger(Number(number))) return null
  const slug = `${owner}/${repo}`
  const key = `${sameRepo?.host ?? ''}/${slug.toLowerCase()}#${number}`
  return {
    key,
    line:
      sameRepo?.slug === slug.toLowerCase() ? `${keyword} #${number}` : `Refs ${slug}#${number}`,
  }
}

/** 归一化外部 Issue 引用身份键（用于比较 `#n` / `owner/repo#n` / Issue URL 是否指向同一条目）。 */
export function normalizeIssueReferenceKey(
  externalRef: string | null | undefined,
  remoteUrl: string | null | undefined,
): string | null {
  if (externalRef === null || externalRef === undefined) return null
  const sameRepo = repoSlug(remoteUrl)
  const parsed = issueReference(externalRef, sameRepo)
  if (parsed !== null) return parsed.key
  const rel = RELATIVE_REF.exec(externalRef.trim())
  return rel !== null ? `#${rel[1]}` : null
}

/** 把来源 issue 转成 PR 正文行；非法引用忽略，重复 external_ref 只保留一条。 */
export function issueReferenceLines(
  externalRefs: readonly (string | IssueReferenceItem)[],
  remoteUrl: string | null | undefined,
  defaultClosingMode: IssueReferenceClosingMode = 'closes',
): readonly string[] {
  const sameRepo = repoSlug(remoteUrl)
  const seen = new Set<string>()
  const lines: string[] = []
  for (const entry of externalRefs) {
    const externalRef = typeof entry === 'string' ? entry : entry.ref
    const closingMode =
      typeof entry === 'string' ? defaultClosingMode : (entry.closingMode ?? defaultClosingMode)
    const parsed = issueReference(externalRef, sameRepo, closingMode)
    if (parsed === null || seen.has(parsed.key)) continue
    seen.add(parsed.key)
    lines.push(parsed.line)
  }
  return lines
}

/**
 * 在有来源 issue 时追加引用段与机器可读标记；没有引用时原样返回。
 */
export function prBodyWithIssueReferences(input: {
  readonly body: string
  readonly taskId: string
  readonly remoteUrl: string | null | undefined
  readonly externalRefs: readonly (string | IssueReferenceItem)[]
  readonly closingMode?: IssueReferenceClosingMode
}): string {
  const lines = issueReferenceLines(
    input.externalRefs,
    input.remoteUrl,
    input.closingMode ?? 'closes',
  )
  if (lines.length === 0) return input.body
  return `${input.body.trimEnd()}\n\n${lines.join('\n')}\n<!-- keel:v1 task=${input.taskId} -->`
}

/** 正文主体上限；超出时先截断主体，兼容引用与机器标记仍在截断之后追加。 */
export const PULL_REQUEST_BODY_MAX_LENGTH = 12000

export interface PullRequestSection {
  readonly heading: string
  readonly content: string
  /** 事实来源，例如 managed-ticket:<id> 或 managed-ticket-stage:<stage row id>。 */
  readonly source: string
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** 统一正文骨架；引用与机器标记仍由 prBodyWithIssueReferences 追加。 */
export function renderPullRequestBody(input: {
  readonly taskId: string
  readonly sections: readonly PullRequestSection[]
}): string {
  const blocks = [`Keel Task ${input.taskId}`]
  for (const item of input.sections) {
    const content = item.content.trim()
    if (content === '') continue
    blocks.push(`## ${item.heading}\n\n${content}\n\n来源：${item.source}`)
  }
  return blocks.join('\n\n')
}

function collapse(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function truncate(value: string, max: number): string {
  const chars = [...value]
  return chars.length <= max ? value : chars.slice(0, max).join('')
}

function singleLineTitle(value: string, maxLength = 1000): string {
  return truncate(
    value
      .replace(/[\r\n\0]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
    maxLength,
  )
}

function truncatedTemplateHeader(
  policy: RepoCommitPolicy,
  fields: CommitMessageFields,
  maxLength: number,
): string | null {
  const template = policy.commit_message_template
  if (template === undefined) return null
  const marker = '{summary}'
  const index = template.indexOf(marker)
  if (index < 0) return null
  const before = template.slice(0, index)
  const after = template.slice(index + marker.length)
  const expand = (part: string) =>
    part.replace(/\{type\}/g, fields.type).replace(/\{scope\}/g, fields.scope)
  const prefix = expand(before)
  const suffix = expand(after)
  const available = maxLength - [...prefix].length - [...suffix].length
  if (available < 1) return null
  return `${prefix}${truncate(fields.summary, Math.min(available, 72))}${suffix}`
}

/** 由工单和实际提交生成标题，按目标仓库注册的规则选择来源。 */
export function pullRequestTitle(input: {
  readonly issueTitle: string
  readonly policy?: RepoCommitPolicy
  readonly commitMessage?: CommitMessageFields | string | null
}): string {
  const fallback = singleLineTitle(stripManagedIssueTitleEnvelope(input.issueTitle))
  const policy = input.policy
  const message = input.commitMessage
  const header = typeof message === 'string' ? (message.split('\n', 1)[0] ?? '').trimEnd() : ''
  if (policy?.commit_message_template === undefined) {
    const validateSubject = policy === undefined ? undefined : commitSubjectValidator(policy)
    if (validateSubject === undefined) {
      if (policy?.commit_message_check === 'hook') return fallback
      return (
        [fallback, singleLineTitle(header)].find(isDefaultConventionalCommitSubject) ?? fallback
      )
    }
    for (const candidate of [fallback, header]) {
      const title = singleLineTitle(candidate, 100).trimEnd()
      if (title !== '' && validateSubject(title) === null) return title
    }
    return fallback
  }
  const fields = typeof message === 'string' ? parseCommitHeader(policy, header) : message
  if (fields == null) return fallback
  const type = collapse(fields.type)
  const scope = collapse(fields.scope)
  const summary = collapse(fields.summary)
  if (
    !policy.commit_types?.includes(type) ||
    !policy.commit_scopes?.includes(scope) ||
    summary === ''
  )
    return fallback

  const normalized = { type, scope, summary }
  const rendered = truncatedTemplateHeader(policy, normalized, 100)
  const title = rendered !== null && [...rendered].length <= 100 ? rendered : null
  if (title === null) return fallback
  const check = policy.commit_message_check
  if (check !== undefined && check !== 'hook') {
    try {
      if (!new RegExp(check, 'u').test(title)) return fallback
    } catch {
      return fallback
    }
  }
  return title
}

/** 安全截断 Markdown 正文：按完整 Unicode 字符截断、追踪实际围栏类型与长度自动闭合代码块。 */
function truncateMarkdownBody(text: string, maxLength: number): string {
  const chars = Array.from(text)
  if (chars.length <= maxLength) return text
  const notice = '\n\n…（正文过长已截断）'
  // 预留截断提示和最长可能闭合围栏（如 4~6 个反引号/波浪线）空间
  const reserve = Array.from(notice).length + 8
  const cutAt = Math.max(0, maxLength - reserve)
  let sliced = chars.slice(0, cutAt).join('').trimEnd()
  let openFenceChar: '`' | '~' | null = null
  let openFenceLen = 0
  for (const line of sliced.split('\n')) {
    const match = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (!match?.[1]) continue
    const ch = match[1][0] as '`' | '~'
    const len = match[1].length
    const rest = match[2] ?? ''
    if (openFenceChar === null) {
      // 反引号围栏信息串中不能包含反引号（CommonMark 规范）
      if (ch === '`' && rest.includes('`')) continue
      openFenceChar = ch
      openFenceLen = len
    } else if (ch === openFenceChar && len >= openFenceLen && rest.trim() === '') {
      openFenceChar = null
      openFenceLen = 0
    }
  }
  if (openFenceChar !== null) {
    sliced = `${sliced}\n${openFenceChar.repeat(openFenceLen)}`
  }
  return `${sliced}${notice}`
}

/** 一次完成正文渲染与兼容引用追加。 */
export function pullRequestBody(input: {
  readonly taskId: string
  readonly sections: readonly PullRequestSection[]
  readonly remoteUrl: string | null | undefined
  readonly externalRefs: readonly (string | IssueReferenceItem)[]
  readonly closingMode?: IssueReferenceClosingMode
  /** 截断正文主体，引用与机器标记仍在截断之后追加。 */
  readonly maxBodyLength?: number
}): string {
  const rendered = renderPullRequestBody({ taskId: input.taskId, sections: input.sections })
  return prBodyWithIssueReferences({
    body:
      input.maxBodyLength === undefined
        ? rendered
        : truncateMarkdownBody(rendered, input.maxBodyLength),
    taskId: input.taskId,
    remoteUrl: input.remoteUrl,
    externalRefs: input.externalRefs,
    ...(input.closingMode === undefined ? {} : { closingMode: input.closingMode }),
  })
}

function managedStageSummary(stageRecord: ManagedTicketStageRecord): string | null {
  const result = record(stageRecord.result)
  const summary = result?.summary
  return typeof summary === 'string' ? summary : null
}

/** 从 managed ticket 已落库阶段记录生成 PR 正文章节。 */
export function managedPullRequestSections(input: {
  readonly ticketId: string
  readonly ticketTitle: string
  readonly baselineCommit: string
  readonly headCommit: string
  readonly diffDigest: string
  readonly stages: readonly ManagedTicketStageRecord[]
}): readonly PullRequestSection[] {
  const latest = (stage: ManagedTicketStageName): ManagedTicketStageRecord | undefined =>
    input.stages
      .filter(
        (stageRecord) =>
          stageRecord.stage === stage &&
          (stageRecord.status === 'SUCCEEDED' || stageRecord.status === 'REUSED'),
      )
      .at(-1)
  const sections: PullRequestSection[] = [
    {
      heading: '问题',
      content: input.ticketTitle,
      source: `managed-ticket:${input.ticketId}`,
    },
  ]

  const execute = latest('execute')
  if (execute !== undefined) {
    const summary = managedStageSummary(execute)
    sections.push({
      heading: '改动',
      content: [
        ...(summary === null ? [] : [`实施：${summary}`]),
        `提交：${input.headCommit.slice(0, 7)}`,
      ].join('\n'),
      source: `managed-ticket-stage:${execute.id}`,
    })
  }

  const verify = latest('verify')
  if (verify !== undefined) {
    const summary = managedStageSummary(verify)
    const result = record(verify.result)
    const rawChecks = result?.checks
    const checks = Array.isArray(rawChecks)
      ? rawChecks.flatMap((entry) => {
          const check = record(entry)
          if (check === null || typeof check.command !== 'string') return []
          return [
            `\`${check.command}\` → exit ${String(check.exit_code)}（${check.passed === true ? '通过' : '未通过'}）`,
          ]
        })
      : []
    sections.push({
      heading: '验证',
      content: [
        ...(summary === null ? [] : [`结论：${summary}`]),
        ...(checks.length === 0 ? [] : checks.map((check) => `- ${check}`)),
      ].join('\n'),
      source: `managed-ticket-stage:${verify.id}`,
    })
  }

  sections.push({
    heading: '交付证据',
    content: [
      `基线：${input.baselineCommit}`,
      `Head：${input.headCommit}`,
      `Diff：${input.diffDigest}`,
    ].join('\n'),
    source: `managed-ticket:${input.ticketId}/evidence`,
  })
  return sections
}

/** 一次完成 managed ticket PR 正文渲染与兼容引用追加。 */
export function ticketPrBody(input: {
  readonly taskId: string
  readonly ticketId: string
  readonly ticketTitle: string
  readonly baselineCommit: string
  readonly headCommit: string
  readonly diffDigest: string
  readonly stages: readonly ManagedTicketStageRecord[]
  readonly remoteUrl: string
  readonly externalIssue: string | null
  readonly closingMode?: IssueReferenceClosingMode
  readonly additionalRefs?: readonly IssueReferenceItem[]
}): string {
  const primaryRefs: readonly IssueReferenceItem[] =
    input.externalIssue === null
      ? []
      : [
          {
            ref: input.externalIssue,
            ...(input.closingMode === undefined ? {} : { closingMode: input.closingMode }),
          },
        ]
  return pullRequestBody({
    taskId: input.taskId,
    sections: managedPullRequestSections(input),
    remoteUrl: input.remoteUrl,
    externalRefs: [...primaryRefs, ...(input.additionalRefs ?? [])],
    maxBodyLength: PULL_REQUEST_BODY_MAX_LENGTH,
  })
}
