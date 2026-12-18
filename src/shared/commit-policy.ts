/** 仓库提交规范的纯校验与 header 渲染；配置不是执行器指令。 */
import { Ajv2020 } from 'ajv/dist/2020.js'
import { err, makeError, ok, type Result } from '../contracts/errors.js'
import type { RepoCommitPolicy } from '../generated/managed.js'
import { MANAGED_SCHEMAS } from '../generated/managed.js'

export type { RepoCommitPolicy }
export const COMMIT_MESSAGE_REJECTED = 'commit_message_rejected'
const ajv = new Ajv2020({ allErrors: true })
const validate = ajv.compile<RepoCommitPolicy>(MANAGED_SCHEMAS.repo_commit_policy)

export const MERGE_COMMIT_TEMPLATE_VARIABLES = [
  'issue_number',
  'issue_title',
  'pr_number',
  'pr_title',
  'type',
  'scope',
  'summary',
  'task_id',
  'head_sha',
] as const

const ALLOWED_MERGE_PLACEHOLDERS = new Set<string>(MERGE_COMMIT_TEMPLATE_VARIABLES)

function validateMergeTemplatePlaceholders(template: string, fieldName: string): Result<null> {
  const placeholders = template.match(/\{[^{}]*\}/g) ?? []
  for (const token of placeholders) {
    const key = token.slice(1, -1)
    if (!ALLOWED_MERGE_PLACEHOLDERS.has(key)) {
      return err(
        makeError(
          'SCHEMA_VIOLATION',
          `${fieldName} 包含不支持的占位符 ${token}；允许变量：${MERGE_COMMIT_TEMPLATE_VARIABLES.map((v) => `{${v}}`).join(', ')}`,
        ),
      )
    }
  }
  const stripped = template.replace(/\{[^{}]*\}/g, '')
  if (/[{}]/.test(stripped)) {
    return err(makeError('SCHEMA_VIOLATION', `${fieldName} 包含未闭合的大括号`))
  }
  return ok(null)
}

export function parseAuthorIdentity(
  commitAuthor: string,
): { readonly name: string; readonly email: string } | null {
  const match = commitAuthor.match(/^(.*) <([^<>]+)>$/)
  if (match === null) return null
  const name = match[1]?.trim() ?? ''
  const email = match[2]?.trim() ?? ''
  if (name === '' || email === '') return null
  return { name, email }
}

export function validateCommitPolicy(value: unknown): Result<RepoCommitPolicy> {
  if (!validate(value)) return err(makeError('SCHEMA_VIOLATION', ajv.errorsText(validate.errors)))
  if (value.commit_author !== undefined) {
    const parts = value.commit_author.match(/^(.*) <([^<>]+)>$/)
    // Git 会裁剪姓名和邮箱两端的这些字符；注册时拒绝，避免落下永远无法通过的提交。
    if (
      parts === null ||
      parts.slice(1).some((part) => part === '' || /^[\s.,:;"'\\]|[\s.,:;"'\\]$/u.test(part))
    ) {
      return err(
        makeError('SCHEMA_VIOLATION', 'commit_author 姓名/邮箱不能为空或含 Git 会裁剪的首尾字符'),
      )
    }
  }
  const template = value.commit_message_template
  if (template !== undefined) {
    const placeholders = template.match(/\{[^{}]*\}/g) ?? []
    if (
      placeholders.sort().join(',') !== '{scope},{summary},{type}' ||
      template.replace(/\{(type|scope|summary)\}/g, '').match(/[{}]/)
    ) {
      return err(
        makeError('SCHEMA_VIOLATION', '模板必须且只能各包含一次 {type}、{scope}、{summary}'),
      )
    }
  }
  if (value.merge_commit_title_template !== undefined) {
    const checked = validateMergeTemplatePlaceholders(
      value.merge_commit_title_template,
      'merge_commit_title_template',
    )
    if (!checked.ok) return checked
  }
  if (value.merge_commit_body_template !== undefined) {
    const checked = validateMergeTemplatePlaceholders(
      value.merge_commit_body_template,
      'merge_commit_body_template',
    )
    if (!checked.ok) return checked
  }
  if (value.commit_message_check !== undefined && value.commit_message_check !== 'hook') {
    try {
      new RegExp(value.commit_message_check, 'u')
    } catch {
      return err(
        makeError('SCHEMA_VIOLATION', 'commit_message_check 必须是有效 header 正则或 hook'),
      )
    }
  }
  return ok(value)
}

export function commitMessageRejection(reason: string): ReturnType<typeof makeError> {
  return makeError('SCHEMA_VIOLATION', `${COMMIT_MESSAGE_REJECTED}: ${reason}`)
}

export interface CommitMessageFields {
  readonly type: string
  readonly scope: string
  readonly summary: string
}

function escapePattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function commitHeaderPattern(policy: RepoCommitPolicy): string | null {
  const template = policy.commit_message_template
  if (template === undefined) return null
  return template
    .split(/(\{type\}|\{scope\}|\{summary\})/)
    .map((part) => {
      if (part === '{type}') return `(?<type>${policy.commit_types?.map(escapePattern).join('|')})`
      if (part === '{scope}')
        return `(?<scope>${policy.commit_scopes?.map(escapePattern).join('|')})`
      // 在匹配时限定 summary，允许正则回溯到合法的枚举边界。
      return part === '{summary}'
        ? '(?<summary>[^\\s\\0](?:[^\\r\\n\\0]{0,70}[^\\s\\0])?)'
        : escapePattern(part)
    })
    .join('')
}

/** 从已落盘的 header 解析模板字段；只接受仓库闭合枚举。 */
export function parseCommitHeader(
  policy: RepoCommitPolicy,
  header: string,
): CommitMessageFields | null {
  const pattern = commitHeaderPattern(policy)
  if (pattern === null) return null
  const groups = new RegExp(`^${pattern}$`, 'u').exec(header)?.groups
  if (groups === undefined) return null
  const { type, scope, summary } = groups
  if (
    type === undefined ||
    scope === undefined ||
    summary === undefined ||
    !policy.commit_types?.includes(type) ||
    !policy.commit_scopes?.includes(scope) ||
    summary.trim() !== summary ||
    [...summary].length > 72
  )
    return null
  return { type, scope, summary }
}

/** 按仓库模板渲染 header，不附加 Keel-Run 正文行。 */
export function renderCommitHeader(
  policy: RepoCommitPolicy,
  fields: CommitMessageFields,
): Result<string> {
  if (policy.commit_message_template === undefined)
    return err(commitMessageRejection('仓库未配置提交模板'))
  if (
    !policy.commit_types?.includes(fields.type) ||
    !policy.commit_scopes?.includes(fields.scope)
  ) {
    return err(commitMessageRejection(`type/scope 不在仓库闭合枚举中：${JSON.stringify(fields)}`))
  }
  if (
    fields.summary.trim() !== fields.summary ||
    fields.summary.length === 0 ||
    [...fields.summary].length > 72 ||
    /[\r\n\0]/.test(fields.summary)
  ) {
    return err(commitMessageRejection('summary 必须是 1–72 字符的单行描述，不能有首尾空白'))
  }
  const values = { type: fields.type, scope: fields.scope, summary: fields.summary }
  const header = policy.commit_message_template.replace(
    /\{(type|scope|summary)\}/g,
    (_match, key: 'type' | 'scope' | 'summary') => values[key],
  )
  if ([...header].length > 100 || /[\r\n\0]/.test(header)) {
    return err(commitMessageRejection('header 必须是最多 100 字符的单行文本'))
  }
  return ok(header)
}

export function renderCommitMessage(
  policy: RepoCommitPolicy,
  stage: string,
  runId: string,
  body: unknown,
): Result<string> {
  if (policy.commit_message_template === undefined) return ok(`${stage}: run ${runId.slice(0, 8)}`)
  const fields =
    typeof body === 'object' && body !== null && 'commit_message' in body
      ? body.commit_message
      : undefined
  if (
    typeof fields !== 'object' ||
    fields === null ||
    !('type' in fields) ||
    !('scope' in fields) ||
    !('summary' in fields) ||
    typeof fields.type !== 'string' ||
    typeof fields.scope !== 'string' ||
    typeof fields.summary !== 'string'
  ) {
    return err(commitMessageRejection('Developer 结果必须提供 commit_message.type/scope/summary'))
  }
  const header = renderCommitHeader(policy, {
    type: fields.type,
    scope: fields.scope,
    summary: fields.summary,
  })
  if (!header.ok) return header
  return ok(`${header.value}\n\nKeel-Run: ${runId} stage=${stage}`)
}

/** 核对已落在分支上的真实消息，防止 Harness 自行 commit 或 hook 改写绕过规范。 */
export function validateStoredCommitMessage(
  policy: RepoCommitPolicy,
  message: string,
): Result<void> {
  if (policy.commit_message_template === undefined) return ok(undefined)
  const header = message.split('\n')[0] ?? ''
  const fields = parseCommitHeader(policy, header)
  const run = /\n\nKeel-Run: (\S+) stage=([a-z_]+)$/.exec(message)
  if (fields === null || run === null) {
    return err(commitMessageRejection('真实提交必须符合 header 模板并包含普通 Keel-Run 正文行'))
  }
  const rendered = renderCommitMessage(policy, run[2] ?? '', run[1] ?? '', {
    commit_message: fields,
  })
  if (!rendered.ok) return rendered
  return rendered.value === message
    ? ok(undefined)
    : err(commitMessageRejection('真实提交消息与仓库模板不一致'))
}

/** SQL 的 NULL 映射到可选字段；仅从固定列取配置，不消费任意 repo 文字。 */
export const COMMIT_POLICY_COLUMNS = [
  'commit_author',
  'commit_message_template',
  'commit_message_check',
  'commit_types',
  'commit_scopes',
  'merge_commit_title_template',
  'merge_commit_title_max_length',
  'merge_commit_body_template',
] as const

export const DEFAULT_MERGE_COMMIT_TITLE_MAX_LENGTH = 100
const SHRINKABLE_TITLE_VARIABLES = ['summary', 'issue_title', 'pr_title'] as const
export function commitPolicyFromRow(row: Record<string, unknown>): Result<RepoCommitPolicy> {
  return validateCommitPolicy(
    Object.fromEntries(
      COMMIT_POLICY_COLUMNS.filter((key) => row[key] !== null && row[key] !== undefined).map(
        (key) => [key, row[key]],
      ),
    ),
  )
}

export interface ManagedBranchCommitRecord {
  readonly sha: string
  readonly authorName: string
  readonly authorEmail: string
  readonly subject: string
  readonly body: string
}

const CONVENTIONAL_HEADER_RE =
  /^(?<type>[a-z][a-z0-9-]*)(?:\((?<scope>[a-z0-9/_-]+)\))?:\s+(?<summary>.+)$/
const TOLERANT_CONVENTIONAL_HEADER_RE =
  /^(?<type>[A-Za-z][A-Za-z0-9-]*)(?:\(\s*(?<scope>[A-Za-z0-9/_-]+)\s*\))?\s*:\s*(?<summary>.+)$/
const DEFAULT_CONVENTIONAL_TYPES = new Set([
  'feat',
  'fix',
  'docs',
  'refactor',
  'test',
  'chore',
  'perf',
  'build',
  'ci',
  'style',
  'revert',
])

export function isDefaultConventionalCommitSubject(subject: string): boolean {
  const type = CONVENTIONAL_HEADER_RE.exec(subject)?.groups?.type
  return type !== undefined && DEFAULT_CONVENTIONAL_TYPES.has(type)
}

function sanitizeSingleLineText(raw: string, maxChars: number): string {
  const single = raw
    .replace(/[\r\n\0]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const chars = [...single]
  return chars.length <= maxChars ? single : chars.slice(0, maxChars).join('').trim()
}

function deterministicScopeFromFiles(
  allowedScopes: readonly string[],
  changedFiles: readonly string[],
): string | null {
  if (changedFiles.length === 0 || allowedScopes.length === 0) return null
  const matching = allowedScopes.filter((scope) =>
    changedFiles.every((file) => {
      const normalized = file.replace(/^\/+/, '')
      return (
        normalized === scope ||
        normalized.startsWith(`${scope}/`) ||
        normalized.split('/').includes(scope)
      )
    }),
  )
  return matching.length === 1 ? (matching[0] ?? null) : null
}

function resolveDeterministicScope(
  policy: RepoCommitPolicy,
  rawScope: string | undefined,
  options?: { readonly defaultScope?: string | null; readonly changedFiles?: readonly string[] },
): string | null | undefined {
  const scopes = policy.commit_scopes
  if (rawScope !== undefined && rawScope !== '') {
    if (scopes === undefined) return rawScope
    if (scopes.includes(rawScope)) return rawScope
    const lower = rawScope.toLowerCase()
    const ciMatch = scopes.find((s) => s.toLowerCase() === lower)
    return ciMatch ?? null
  }
  if (scopes === undefined && policy.commit_message_template?.includes('{scope}') !== true) {
    return undefined
  }
  if (scopes !== undefined && scopes.length === 1) {
    return scopes[0] ?? null
  }
  if (scopes !== undefined && options?.changedFiles !== undefined) {
    const inferred = deterministicScopeFromFiles(scopes, options.changedFiles)
    if (inferred !== null) return inferred
  }
  const def = options?.defaultScope?.trim()
  if (def !== undefined && def !== '' && def !== '*') {
    if (scopes === undefined || scopes.includes(def)) return def
  }
  return null
}

/**
 * 确定性规范化提交/PR 标题元数据（格式清理、大小写规范、单一可判定 scope 补全与摘要收缩）：
 * 仅在结果能通过仓库全部规则（`commitSubjectValidator`）时返回 `ok`；规则矛盾或无法唯一确定时诚实失败，不伪造通过。
 */
export function normalizeCommitSubjectForPolicy(
  policy: RepoCommitPolicy,
  rawSubject: string,
  options?: {
    readonly defaultScope?: string | null
    readonly changedFiles?: readonly string[]
    readonly maxLength?: number
  },
): Result<{
  readonly subject: string
  readonly changed: boolean
  readonly fields?: CommitMessageFields
}> {
  const cleaned = rawSubject
    .replace(/[\r\n\t\0]+/g, ' ')
    .replace(/（\s*([A-Za-z0-9/_-]+)\s*）/g, '($1)')
    .replace(/：/g, ': ')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned === '') {
    return err(commitMessageRejection('提交标题为空，无法规范化'))
  }

  const validator = commitSubjectValidator(policy)
  if (validator === undefined) {
    return ok({ subject: cleaned, changed: cleaned !== rawSubject })
  }

  const maxLength =
    options?.maxLength ??
    (policy.commit_message_template !== undefined
      ? 100
      : (policy.merge_commit_title_max_length ?? DEFAULT_MERGE_COMMIT_TITLE_MAX_LENGTH))
  const summaryCap = policy.commit_message_template !== undefined ? 72 : maxLength

  const match = TOLERANT_CONVENTIONAL_HEADER_RE.exec(cleaned)?.groups
  if (match?.type === undefined || match.summary === undefined) {
    return err(
      commitMessageRejection(`标题 "${cleaned}" 不包含可确定规范化的 conventional type 前缀`),
    )
  }

  const lowerType = match.type.toLowerCase()
  const resolvedType =
    policy.commit_types !== undefined
      ? policy.commit_types.find((t) => t.toLowerCase() === lowerType)
      : DEFAULT_CONVENTIONAL_TYPES.has(lowerType)
        ? lowerType
        : undefined
  if (resolvedType === undefined) {
    return err(
      commitMessageRejection(`标题 type "${match.type}" 不在可确定允许枚举中，拒绝猜测改写`),
    )
  }

  const resolvedScope = resolveDeterministicScope(policy, match.scope, options)
  if (resolvedScope === null) {
    return err(commitMessageRejection(`标题 "${cleaned}" 缺少或存在无法唯一判定的 scope`))
  }

  const normalizedSummaryBase = sanitizeSingleLineText(match.summary, Number.MAX_SAFE_INTEGER)
  const makeCandidate = (summaryText: string): string =>
    policy.commit_message_template !== undefined && resolvedScope !== undefined
      ? policy.commit_message_template.replace(
          /\{(type|scope|summary)\}/g,
          (_m, key: 'type' | 'scope' | 'summary') =>
            key === 'type' ? resolvedType : key === 'scope' ? resolvedScope : summaryText,
        )
      : resolvedScope !== undefined
        ? `${resolvedType}(${resolvedScope}): ${summaryText}`
        : `${resolvedType}: ${summaryText}`

  let summaryText = sanitizeSingleLineText(normalizedSummaryBase, summaryCap)
  let candidate = makeCandidate(summaryText)
  if ([...candidate].length > maxLength) {
    const overhead = [...makeCandidate('x')].length - 1
    const budget = Math.max(0, maxLength - overhead)
    if (budget < 1) {
      return err(commitMessageRejection(`模板固定长度超出上限 ${maxLength}，无法收缩`))
    }
    summaryText = [...normalizedSummaryBase].slice(0, budget).join('').trim()
    candidate = makeCandidate(summaryText)
  }
  if (summaryText === '') {
    return err(commitMessageRejection('规范化后的提交摘要为空'))
  }

  const errMsg = validator(candidate)
  if (errMsg !== null) {
    return err(commitMessageRejection(errMsg))
  }
  return ok({
    subject: candidate,
    changed: candidate !== rawSubject,
    ...(resolvedScope === undefined
      ? {}
      : { fields: { type: resolvedType, scope: resolvedScope, summary: summaryText } }),
  })
}

/** 返回仓库的标题检查器；未注册可在 header 上执行的规则时返回 undefined。 */
export function commitSubjectValidator(
  policy: RepoCommitPolicy,
): ((subject: string) => string | null) | undefined {
  const pattern = policy.commit_message_check
  let regex: RegExp | undefined
  if (pattern !== undefined && pattern !== 'hook') {
    try {
      regex = new RegExp(pattern, 'u')
    } catch {
      return () => '的 commit_message_check 正则无效'
    }
  }
  const template = policy.commit_message_template
  const types = policy.commit_types
  const scopes = policy.commit_scopes
  if (template === undefined && types === undefined && scopes === undefined && regex === undefined)
    return undefined

  return (subject) => {
    if (template !== undefined) {
      if (parseCommitHeader(policy, subject) === null)
        return `标题 "${subject}" 不符合模板 "${template}" 或 type/scope 闭合枚举`
    } else if (types !== undefined || scopes !== undefined) {
      const groups = CONVENTIONAL_HEADER_RE.exec(subject)?.groups
      if (groups?.type === undefined) return `标题 "${subject}" 未采用 type(scope): summary 格式`
      if (types !== undefined && !types.includes(groups.type))
        return `的 type "${groups.type}" 不在允许列表 [${types.join(', ')}] 中`
      if (scopes !== undefined && (groups.scope === undefined || !scopes.includes(groups.scope)))
        return `的 scope "${groups.scope ?? '(none)'}" 不在允许列表 [${scopes.join(', ')}] 中`
    }
    return regex !== undefined && !regex.test(subject)
      ? `标题 "${subject}" 未通过 commit_message_check 正则 (${pattern})`
      : null
  }
}

/**
 * 校验 managed execute 阶段新增提交是否符合仓库配置的 commit_author 与提交消息约束。
 */
export function validateManagedCommitList(
  policy: RepoCommitPolicy,
  commits: readonly ManagedBranchCommitRecord[],
): Result<null> {
  if (commits.length === 0) return ok(null)
  const expectedAuthor =
    policy.commit_author === undefined ? null : parseAuthorIdentity(policy.commit_author)
  const validateSubject = commitSubjectValidator(policy)

  for (const commit of commits) {
    const shortSha = commit.sha.slice(0, 8)
    if (expectedAuthor !== null) {
      if (
        commit.authorName !== expectedAuthor.name ||
        commit.authorEmail !== expectedAuthor.email
      ) {
        return err(
          commitMessageRejection(
            `提交 ${shortSha} 的作者 "${commit.authorName} <${commit.authorEmail}>" 与仓库要求 "${policy.commit_author}" 不一致`,
          ),
        )
      }
    }
    const violation = validateSubject?.(commit.subject)
    if (violation != null) return err(commitMessageRejection(`提交 ${shortSha} ${violation}`))
  }
  return ok(null)
}

export interface MergeCommitRenderContext {
  readonly issueNumber: number | null
  readonly issueTitle: string
  readonly prNumber: number
  readonly prTitle: string
  readonly latestCommitSubject?: string
  readonly defaultScope?: string | null
  readonly taskId: string
  readonly headSha: string
}

export interface RenderedMergeCommitMessage {
  readonly commitTitle?: string
  readonly commitMessage?: string
}

function resolveCommitTemplateFields(
  policy: RepoCommitPolicy,
  ctx: MergeCommitRenderContext,
  summaryMaxChars: number,
): CommitMessageFields {
  const candidates = [ctx.latestCommitSubject ?? '', ctx.prTitle]
  for (const candidate of candidates) {
    const parsedByTemplate = parseCommitHeader(policy, candidate)
    if (parsedByTemplate !== null) return parsedByTemplate
    const conventional = CONVENTIONAL_HEADER_RE.exec(candidate.trim())?.groups
    if (conventional?.type !== undefined && conventional?.summary !== undefined) {
      const resolvedType =
        policy.commit_types === undefined || policy.commit_types.includes(conventional.type)
          ? conventional.type
          : (policy.commit_types[0] ?? conventional.type)
      const candidateScope =
        conventional.scope ?? ctx.defaultScope ?? policy.commit_scopes?.[0] ?? 'core'
      const resolvedScope =
        policy.commit_scopes === undefined || policy.commit_scopes.includes(candidateScope)
          ? candidateScope
          : (policy.commit_scopes[0] ?? candidateScope)
      return {
        type: resolvedType,
        scope: resolvedScope,
        summary:
          sanitizeSingleLineText(conventional.summary, summaryMaxChars) || 'deliver ticket changes',
      }
    }
  }
  const fallbackScope = ctx.defaultScope?.trim() || policy.commit_scopes?.[0] || 'core'
  return {
    type: policy.commit_types?.[0] ?? 'feat',
    scope:
      policy.commit_scopes === undefined || policy.commit_scopes.includes(fallbackScope)
        ? fallbackScope
        : (policy.commit_scopes[0] ?? fallbackScope),
    summary:
      sanitizeSingleLineText(ctx.issueTitle || ctx.prTitle, summaryMaxChars) ||
      `pr-${ctx.prNumber}`,
  }
}

function substituteMergeTemplate(
  template: string,
  variables: Readonly<Record<string, string>>,
): string {
  return template.replace(
    /\{(issue_number|issue_title|pr_number|pr_title|type|scope|summary|task_id|head_sha)\}/g,
    (_match, key: string) => variables[key] ?? '',
  )
}

function renderTitleWithBudget(
  titleTemplate: string,
  variables: Readonly<Record<string, string>>,
  maxLength: number,
): Result<string> {
  const initial = sanitizeSingleLineText(
    substituteMergeTemplate(titleTemplate, variables),
    Number.MAX_SAFE_INTEGER,
  )
  if ([...initial].length <= maxLength) return ok(initial)

  for (const key of SHRINKABLE_TITLE_VARIABLES) {
    if (!titleTemplate.includes(`{${key}}`)) continue
    const rawValue = variables[key] ?? ''
    if (rawValue === '') continue
    const occurrences = titleTemplate.split(`{${key}}`).length - 1
    // 用单字符占位符精确测量固定结构与空格折叠后的长度，避免收缩描述后误砍尾部 (#issue_number)。
    const sample = sanitizeSingleLineText(
      substituteMergeTemplate(titleTemplate, { ...variables, [key]: 'x' }),
      Number.MAX_SAFE_INTEGER,
    )
    const fixedLength = [...sample].length - occurrences
    const budget = Math.floor((maxLength - fixedLength) / occurrences)
    if (budget < 1) {
      return err(
        commitMessageRejection(
          `合并提交标题长度 ${[...initial].length} 超过上限 ${maxLength}，且固定模板结构超出预算`,
        ),
      )
    }
    const shrunkValue = [...rawValue].slice(0, budget).join('').trim()
    if (shrunkValue === '') {
      return err(
        commitMessageRejection(
          `合并提交标题长度 ${[...initial].length} 超过上限 ${maxLength}，收缩后描述为空`,
        ),
      )
    }
    const rendered = sanitizeSingleLineText(
      substituteMergeTemplate(titleTemplate, { ...variables, [key]: shrunkValue }),
      Number.MAX_SAFE_INTEGER,
    )
    if ([...rendered].length <= maxLength) return ok(rendered)
    return err(
      commitMessageRejection(
        `合并提交标题长度 ${[...rendered].length} 超过上限 ${maxLength}，无法在不破坏模板结构的前提下收缩`,
      ),
    )
  }

  return err(
    commitMessageRejection(
      `合并提交标题长度 ${[...initial].length} 超过上限 ${maxLength}，且模板不含可收缩描述占位符`,
    ),
  )
}

/**
 * 依据仓库 merge_commit_title_template / merge_commit_body_template 与提交规范渲染并校验合并提交信息。
 */
export function renderMergeCommitMessage(
  policy: RepoCommitPolicy,
  ctx: MergeCommitRenderContext,
): Result<RenderedMergeCommitMessage> {
  const hasTemplateOrCheck =
    policy.merge_commit_title_template !== undefined ||
    policy.merge_commit_body_template !== undefined ||
    policy.commit_message_template !== undefined ||
    (policy.commit_message_check !== undefined && policy.commit_message_check !== 'hook') ||
    policy.commit_types !== undefined ||
    policy.commit_scopes !== undefined ||
    policy.merge_commit_title_max_length !== undefined
  if (!hasTemplateOrCheck) return ok({})

  const titleTemplate = policy.merge_commit_title_template
  const bodyTemplate = policy.merge_commit_body_template
  const maxLength = policy.merge_commit_title_max_length ?? DEFAULT_MERGE_COMMIT_TITLE_MAX_LENGTH
  const usesIssueNumber =
    titleTemplate?.includes('{issue_number}') === true ||
    bodyTemplate?.includes('{issue_number}') === true
  if (usesIssueNumber && (ctx.issueNumber === null || !Number.isInteger(ctx.issueNumber))) {
    return err(
      commitMessageRejection('合并提交模板要求 {issue_number}，但当前任务未绑定外部 Issue 编号'),
    )
  }

  const summaryMaxChars = policy.commit_message_template !== undefined ? 72 : maxLength
  const fields = resolveCommitTemplateFields(policy, ctx, summaryMaxChars)
  const variables: Readonly<Record<string, string>> = {
    issue_number: ctx.issueNumber === null ? '' : String(ctx.issueNumber),
    issue_title: sanitizeSingleLineText(ctx.issueTitle, Number.MAX_SAFE_INTEGER),
    pr_number: String(ctx.prNumber),
    pr_title: sanitizeSingleLineText(ctx.prTitle, Number.MAX_SAFE_INTEGER),
    type: fields.type,
    scope: fields.scope,
    summary: fields.summary,
    task_id: ctx.taskId,
    head_sha: ctx.headSha,
  }

  let commitTitle: string | undefined
  if (titleTemplate !== undefined) {
    const budgeted = renderTitleWithBudget(titleTemplate, variables, maxLength)
    if (!budgeted.ok) return budgeted
    commitTitle = budgeted.value
  } else if (policy.commit_message_template !== undefined) {
    let headerFields = fields
    let header = renderCommitHeader(policy, headerFields)
    if (!header.ok) return header
    if ([...header.value].length > maxLength) {
      const sample = renderCommitHeader(policy, { ...headerFields, summary: 'x' })
      if (!sample.ok) return sample
      const fixedLength = [...sample.value].length - 1
      const budget = maxLength - fixedLength
      const shrunkSummary =
        budget >= 1 ? [...headerFields.summary].slice(0, budget).join('').trim() : ''
      if (shrunkSummary === '') {
        return err(
          commitMessageRejection(
            `合并提交标题长度 ${[...header.value].length} 超过上限 ${maxLength}，且无法在不破坏模板结构的前提下收缩`,
          ),
        )
      }
      headerFields = { ...headerFields, summary: shrunkSummary }
      header = renderCommitHeader(policy, headerFields)
      if (!header.ok) return header
    }
    commitTitle = header.value
  } else if (
    (policy.commit_message_check !== undefined && policy.commit_message_check !== 'hook') ||
    policy.commit_types !== undefined ||
    policy.commit_scopes !== undefined ||
    policy.merge_commit_title_max_length !== undefined
  ) {
    const normalizedPr = normalizeCommitSubjectForPolicy(policy, ctx.prTitle, {
      ...(ctx.defaultScope === undefined ? {} : { defaultScope: ctx.defaultScope }),
      maxLength,
    })
    if (normalizedPr.ok) {
      commitTitle = normalizedPr.value.subject
    } else if (ctx.latestCommitSubject !== undefined) {
      const normalizedLatest = normalizeCommitSubjectForPolicy(policy, ctx.latestCommitSubject, {
        ...(ctx.defaultScope === undefined ? {} : { defaultScope: ctx.defaultScope }),
        maxLength,
      })
      commitTitle = normalizedLatest.ok
        ? normalizedLatest.value.subject
        : sanitizeSingleLineText(ctx.prTitle, Number.MAX_SAFE_INTEGER)
    } else {
      commitTitle = sanitizeSingleLineText(ctx.prTitle, Number.MAX_SAFE_INTEGER)
    }
  }

  if (commitTitle !== undefined) {
    if (commitTitle === '' || /[\r\n\0]/.test(commitTitle)) {
      return err(commitMessageRejection('渲染后的合并提交标题不能为空或包含换行符'))
    }
    if ([...commitTitle].length > maxLength) {
      return err(
        commitMessageRejection(
          `合并提交标题 "${commitTitle}" 长度为 ${[...commitTitle].length}，超过仓库上限 ${maxLength}`,
        ),
      )
    }
    if (titleTemplate !== undefined) {
      if (
        titleTemplate.includes('{type}') &&
        policy.commit_types !== undefined &&
        !policy.commit_types.includes(fields.type)
      ) {
        return err(commitMessageRejection(`合并提交 type "${fields.type}" 不在仓库允许列表中`))
      }
      if (
        titleTemplate.includes('{scope}') &&
        policy.commit_scopes !== undefined &&
        !policy.commit_scopes.includes(fields.scope)
      ) {
        return err(commitMessageRejection(`合并提交 scope "${fields.scope}" 不在仓库允许列表中`))
      }
    }
    if (
      policy.commit_message_template !== undefined &&
      parseCommitHeader(policy, commitTitle) === null
    ) {
      return err(
        commitMessageRejection(
          `合并提交标题 "${commitTitle}" 不符合模板 "${policy.commit_message_template}" 或闭合枚举`,
        ),
      )
    } else if (
      titleTemplate === undefined &&
      policy.commit_message_template === undefined &&
      (policy.commit_types !== undefined || policy.commit_scopes !== undefined)
    ) {
      const checkedHeader = validateManagedCommitList(
        {
          ...(policy.commit_types === undefined ? {} : { commit_types: policy.commit_types }),
          ...(policy.commit_scopes === undefined ? {} : { commit_scopes: policy.commit_scopes }),
        },
        [
          {
            sha: ctx.headSha,
            authorName: 'merge',
            authorEmail: 'merge@local',
            subject: commitTitle,
            body: '',
          },
        ],
      )
      if (!checkedHeader.ok) return checkedHeader
    }
    if (policy.commit_message_check !== undefined && policy.commit_message_check !== 'hook') {
      const checkRegex = new RegExp(policy.commit_message_check, 'u')
      if (!checkRegex.test(commitTitle)) {
        return err(
          commitMessageRejection(
            `合并提交标题 "${commitTitle}" 未通过仓库 commit_message_check 校验 (${policy.commit_message_check})`,
          ),
        )
      }
    }
  }

  let commitMessage: string | undefined
  if (bodyTemplate !== undefined) {
    commitMessage = substituteMergeTemplate(bodyTemplate, variables).replace(/\0/g, '').trim()
    if (commitMessage === '') {
      return err(commitMessageRejection('渲染后的合并提交正文不能为空'))
    }
  }

  return ok({
    ...(commitTitle === undefined ? {} : { commitTitle }),
    ...(commitMessage === undefined ? {} : { commitMessage }),
  })
}
