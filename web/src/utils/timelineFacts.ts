import type { TicketStageRecord } from '../types.js'
import type { TimelineEntry } from './detailViewModel.js'
import { fmtCost, fmtDurationMs, shortId, shortSha } from './format.js'
import { humanStatusLabel } from './statusText.js'

export interface TimelineFact {
  readonly label: string
  readonly value: string
  readonly mono?: boolean
  readonly title?: string
  readonly tone?: 'success' | 'danger' | 'warning'
}

export interface TimelineCheck {
  readonly command: string
  readonly passed: boolean
  readonly detail: string | null
}

export interface TimelineTechnicalField {
  readonly label: string
  readonly value: string
  readonly mono?: boolean
  readonly title?: string
}

export interface TimelineNarrative {
  readonly summary: string
  readonly facts: readonly TimelineFact[]
  readonly checks: readonly TimelineCheck[]
  readonly findings: readonly string[]
  readonly files: readonly string[]
  readonly techFields: readonly TimelineTechnicalField[]
  readonly techRaw: Record<string, unknown>
}

const STAGE_LABELS: Readonly<Record<string, string>> = {
  execute: '开发',
  verify: '验证',
  review: '评审',
  land: '交付',
}

const EVENT_LABELS: Readonly<Record<string, string>> = {
  ManagedTicketBound: '执行上下文绑定',
  ManagedTicketAttemptStarted: '尝试开始',
  ManagedTicketStageStarted: '阶段开始',
  ManagedTicketStageCompleted: '阶段完成',
  ManagedTicketStageFailed: '阶段失败',
  ManagedTicketReworkRequested: '评审返工',
  ManagedTicketTimeoutRecovery: '超时恢复',
  ManagedTicketProgress: '执行进展',
  ManagedTicketCompleted: '工作项完成',
  ManagedTicketPaused: '执行暂停',
  ManagedTicketResumed: '执行恢复',
  ManagedTicketCancelled: '执行取消',
  ManagedChecksStarted: '检查开始',
  ManagedChecksCompleted: '检查完成',
  ManagedActionRequested: '动作请求',
  ManagedActionApplied: '动作完成',
}

const FIELD_LABELS: Readonly<Record<string, string>> = {
  stage: '阶段',
  attempt: '尝试',
  stageId: '阶段 ID',
  baselineCommit: '基线提交',
  inputCommit: '输入提交',
  outputCommit: '产出提交',
  commit: '提交',
  completionTarget: '交付目标',
  worktreePath: '工作区',
  ticketId: '工作项',
  repoId: '仓库 ID',
  packageDigest: '包摘要',
  token: '尝试令牌',
  contextId: '上下文 ID',
  status: '阶段状态',
  error: '错误码',
  nextStage: '下一阶段',
  reworkCount: '返工次数',
  previousAttempt: '上一次尝试',
  previousInputCommit: '上一次输入提交',
  headCommit: '恢复时 HEAD',
  inputDigest: '输入摘要',
  outputDigest: '产出摘要',
  evidenceDigest: '证据摘要',
  dirtyDigest: '工作树摘要',
  changedFiles: '改动文件',
  worktreeState: '工作树状态',
  findings: '评审意见',
  handoff: '交付交接',
  usage: '用量',
  toolPlan: '执行代理',
  checks: '检查项',
  message: '消息',
  summary: '摘要',
  reason: '原因',
}

const RUN_ERROR_LABELS: Readonly<Record<string, string>> = {
  RUN_TIMEOUT: '执行超时',
  RUN_FAILED: '执行失败',
  STAGE_TIMEOUT: '阶段超时',
}

function stageLabel(stage: string | null | undefined): string {
  if (!stage) return '执行'
  return STAGE_LABELS[stage] ?? stage
}

function eventLabel(rawType: string): string {
  return EVENT_LABELS[rawType] ?? rawType
}

function numeric(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) {
    return Number(value)
  }
  return null
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function humanError(error: string | null | undefined): string {
  if (!error) return '执行失败'
  if (RUN_ERROR_LABELS[error]) return RUN_ERROR_LABELS[error]
  if (error.startsWith('S-')) return humanStatusLabel(error, null)
  return error
}

const ROLE_LABELS: Record<string, string> = {
  developer: '开发代理',
  verifier: '验证代理',
  reviewer: '评审代理',
  releaser: '交付代理',
}

function roleLabel(role: string): string {
  return ROLE_LABELS[role] ?? role
}

function completionTargetLabel(target: unknown): string {
  if (target === 'merged') return '自动合并'
  if (target === 'pr_ready') return 'PR 检查通过'
  if (target === 'branch_ready') return '交付本地分支'
  return typeof target === 'string' && target ? target : '未设置'
}

function tokensLabel(value: unknown): string | null {
  const n = numeric(value)
  if (n === null) return null
  if (n >= 10000) return `${(n / 10000).toFixed(1)} 万`
  return n.toLocaleString('zh-CN')
}

function usageLabels(usage: Record<string, unknown> | null | undefined): {
  cost: string | null
  tokens: string | null
} {
  if (!usage) return { cost: null, tokens: null }
  const cost = numeric(usage.cost_usd)
  const input = numeric(usage.tokens_in)
  const output = numeric(usage.tokens_out)
  return {
    cost: cost === null ? null : fmtCost(cost),
    tokens:
      input !== null || output !== null
        ? `${tokensLabel(input) ?? '—'} 输入 / ${tokensLabel(output) ?? '—'} 输出`
        : null,
  }
}

function findStage(
  payload: Record<string, unknown>,
  stages: readonly TicketStageRecord[],
): TicketStageRecord | null {
  const stageId = text(payload.stageId)
  if (stageId) {
    const byId = stages.find((stage) => stage.id === stageId)
    if (byId) return byId
  }
  const stage = text(payload.stage)
  const attempt = numeric(payload.attempt)
  if (!stage) return null
  return (
    stages.find(
      (candidate) =>
        candidate.stage === stage &&
        (attempt === null || candidate.attempt === attempt) &&
        candidate.status !== 'RUNNING',
    ) ??
    stages.find(
      (candidate) =>
        candidate.stage === stage && (attempt === null || candidate.attempt === attempt),
    ) ??
    null
  )
}

function stageDuration(stage: TicketStageRecord | null): string | null {
  if (!stage?.ended_at) return null
  const ms = Date.parse(stage.ended_at) - Date.parse(stage.started_at)
  if (!Number.isFinite(ms) || ms < 0) return null
  return fmtDurationMs(ms)
}

function firstLine(value: unknown, max = 96): string | null {
  const raw = text(value)
  if (!raw) return null
  const line =
    raw
      .split('\n')
      .map((item) => item.trim())
      .find(Boolean) ?? raw
  return line.length > max ? `${line.slice(0, max)}…` : line
}

function extractChecks(result: Record<string, unknown> | null | undefined): TimelineCheck[] {
  const checks = result?.checks
  if (!Array.isArray(checks)) return []
  return checks
    .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
    .map((item) => ({
      command: text(item.command) ?? '未记录命令',
      passed: item.passed === true || item.exit_code === 0,
      detail: firstLine(item.output_excerpt),
    }))
}

function commitFact(label: string, sha: unknown): TimelineFact | null {
  const value = text(sha)
  if (!value) return null
  return { label, value: shortSha(value), mono: true, title: value }
}

function usageFact(
  stage: TicketStageRecord | null,
  payload: Record<string, unknown>,
): TimelineFact | null {
  const usage =
    (stage?.usage as Record<string, unknown> | null | undefined) ??
    (typeof payload.usage === 'object' && payload.usage !== null
      ? (payload.usage as Record<string, unknown>)
      : null)
  const labels = usageLabels(usage)
  if (!labels.cost && !labels.tokens) return null
  return {
    label: '消耗',
    value: [labels.cost, labels.tokens].filter(Boolean).join(' · '),
  }
}

function stageFacts(
  stage: TicketStageRecord | null,
  payload: Record<string, unknown>,
  options: { duration: boolean; output: boolean } = { duration: true, output: true },
): TimelineFact[] {
  const facts: TimelineFact[] = []
  const duration = options.duration ? stageDuration(stage) : null
  if (duration) facts.push({ label: '耗时', value: duration })
  const input = commitFact('输入提交', payload.inputCommit ?? stage?.input_commit)
  if (input) facts.push(input)
  if (options.output) {
    const output = commitFact('产出提交', payload.outputCommit ?? stage?.output_commit)
    if (output) facts.push(output)
  }
  return facts
}

function techFieldsFor(
  rawType: string,
  payload: Record<string, unknown>,
  stage: TicketStageRecord | null,
): TimelineTechnicalField[] {
  const fields: TimelineTechnicalField[] = [{ label: '事件类型', value: eventLabel(rawType) }]
  const stageName = text(payload.stage) ?? stage?.stage
  if (stageName) fields.push({ label: '阶段', value: stageLabel(stageName) })
  const attempt = numeric(payload.attempt) ?? stage?.attempt ?? null
  if (attempt !== null) fields.push({ label: '尝试', value: `第 ${attempt} 次` })
  const stageId = text(payload.stageId) ?? stage?.id
  if (stageId) {
    fields.push({ label: '阶段 ID', value: shortId(stageId), mono: true, title: stageId })
  }
  for (const [key, value] of Object.entries(payload)) {
    const label = FIELD_LABELS[key]
    if (!label) {
      if (
        key === 'stage' ||
        key === 'attempt' ||
        key === 'stageId' ||
        key === 'status' ||
        key === 'stageStatus'
      )
        continue
      fields.push({ label: key, value: compactValue(value), mono: true })
      continue
    }
    if (key === 'stage' || key === 'attempt' || key === 'stageId') continue
    if (
      key === 'inputCommit' ||
      key === 'outputCommit' ||
      key === 'commit' ||
      key === 'baselineCommit'
    ) {
      const sha = text(value)
      if (sha) fields.push({ label, value: shortSha(sha), mono: true, title: sha })
      continue
    }
    if (key === 'worktreePath') {
      const path = text(value)
      if (path) {
        const tail = path.split('/').filter(Boolean).slice(-1).join('/')
        fields.push({ label, value: tail, mono: true, title: path })
      }
      continue
    }
    if (
      key === 'repoId' ||
      key === 'packageDigest' ||
      key === 'contextId' ||
      key === 'token' ||
      key === 'dirtyDigest' ||
      key === 'inputDigest' ||
      key === 'outputDigest' ||
      key === 'evidenceDigest'
    ) {
      const raw = text(value)
      if (raw) {
        fields.push({
          label,
          value:
            key === 'repoId' || key === 'contextId' || key === 'token'
              ? shortId(raw)
              : raw.slice(0, 12),
          mono: true,
          title: raw,
        })
      }
      continue
    }
    if (key === 'changedFiles' && Array.isArray(value)) {
      const files = value.filter((file): file is string => typeof file === 'string')
      fields.push({ label, value: `${files.length} 个文件`, title: files.join('\n') })
      continue
    }
    if (key === 'checks' && Array.isArray(value)) {
      fields.push({ label, value: `${value.length} 项` })
      continue
    }
    if (key === 'completionTarget') {
      fields.push({ label, value: completionTargetLabel(value) })
      continue
    }
    if (key === 'error') {
      fields.push({ label: '错误', value: humanError(text(value)) })
      continue
    }
    if (key === 'usage') {
      const labels = usageLabels(
        typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null,
      )
      fields.push({
        label,
        value: [labels.cost, labels.tokens].filter(Boolean).join(' · ') || '未记录',
      })
      continue
    }
    if (key === 'toolPlan') {
      const plan =
        typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
      const role = text(plan.role)
      const harness = text(plan.harness)
      fields.push({ label, value: [role, harness].filter(Boolean).join(' · ') || '未记录' })
      continue
    }
    if (key === 'handoff') {
      const h =
        typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
      const branch = text(h.branch)
      const intent = h.action_intent
      const kind =
        typeof intent === 'object' && intent !== null
          ? text((intent as Record<string, unknown>).kind)
          : null
      fields.push({
        label,
        value:
          [branch ? `分支 ${branch}` : null, kind ? actionKindLabel(kind) : null]
            .filter(Boolean)
            .join(' · ') || '未记录',
        ...(branch ? { title: branch } : {}),
      })
      continue
    }
    if (key === 'findings' && Array.isArray(value)) {
      fields.push({ label, value: `${value.length} 条` })
      continue
    }
    fields.push({ label, value: compactValue(value) })
  }
  return fields
}

function actionKindLabel(kind: string): string {
  if (kind === 'push_and_pr') return '推送并创建 PR'
  if (kind === 'merge_pr') return '合并 PR'
  if (kind === 'push') return 'push'
  if (kind === 'commit') return '提交'
  return kind
}

function compactValue(value: unknown): string {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'boolean') return value ? '是' : '否'
  if (typeof value === 'number') return String(value)
  if (typeof value === 'string') {
    return value.length > 120 ? `${value.slice(0, 120)}…（共 ${value.length} 字）` : value
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '空'
    const parts = value.slice(0, 4).map((item) => compactValue(item))
    return `${value.length} 项${parts.length ? `：${parts.join('、')}` : ''}`
  }
  if (typeof value === 'object') {
    const json = JSON.stringify(value)
    return json.length > 160 ? `${json.slice(0, 160)}…` : json
  }
  return String(value)
}

function sanitizeRaw(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    return value.length > 240 ? `${value.slice(0, 240)}…（共 ${value.length} 字，已截断）` : value
  }
  if (Array.isArray(value)) {
    const next = value.slice(0, 20).map((item) => sanitizeRaw(item, depth + 1))
    if (value.length > 20) next.push(`…另有 ${value.length - 20} 项`)
    return next
  }
  if (typeof value === 'object' && value !== null) {
    if (depth >= 4) return '[深层对象已折叠]'
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        sanitizeRaw(item, depth + 1),
      ]),
    )
  }
  return value
}

export function describeTimelineEvent(
  rawType: string,
  payload: Record<string, unknown>,
  stages: readonly TicketStageRecord[],
): TimelineNarrative | null {
  const stage = findStage(payload, stages)
  const stageName = stageLabel(text(payload.stage) ?? stage?.stage)
  const attempt = numeric(payload.attempt) ?? stage?.attempt ?? null
  const base = {
    checks: [] as TimelineCheck[],
    findings: [] as string[],
    files: [] as string[],
    techRaw: sanitizeRaw(payload) as Record<string, unknown>,
  }

  if (rawType === 'ManagedTicketBound') {
    const facts: TimelineFact[] = []
    const baseline = commitFact('基线', payload.baselineCommit)
    if (baseline) facts.push(baseline)
    facts.push({ label: '交付目标', value: completionTargetLabel(payload.completionTarget) })
    const worktree = text(payload.worktreePath)
    if (worktree) {
      facts.push({
        label: '工作区',
        value: worktree.split('/').filter(Boolean).slice(-1)[0] ?? worktree,
        mono: true,
        title: worktree,
      })
    }
    return {
      ...base,
      summary: '执行环境已就绪',
      facts,
      techFields: techFieldsFor(rawType, payload, stage),
    }
  }

  if (rawType === 'ManagedTicketAttemptStarted') {
    return {
      ...base,
      summary: `开始${stageName} · 第 ${attempt ?? 1} 次尝试`,
      facts: [
        { label: '阶段', value: stageName },
        { label: '尝试', value: `第 ${attempt ?? 1} 次` },
      ],
      techFields: techFieldsFor(rawType, payload, stage),
    }
  }

  if (rawType === 'ManagedTicketStageStarted') {
    const facts = stageFacts(stage, payload, { duration: false, output: false })
    const plan =
      typeof payload.toolPlan === 'object' && payload.toolPlan !== null
        ? (payload.toolPlan as Record<string, unknown>)
        : null
    const role = text(plan?.role)
    if (role) {
      facts.push({ label: '执行方', value: roleLabel(role) })
    }
    return {
      ...base,
      summary: `开始${stageName} · 第 ${attempt ?? 1} 次尝试`,
      facts,
      techFields: techFieldsFor(rawType, payload, stage),
    }
  }

  if (rawType === 'ManagedTicketStageCompleted') {
    const checks = extractChecks(stage?.result ?? null)
    const passed = checks.filter((check) => check.passed).length
    const facts = stageFacts(stage, payload)
    const usage = usageFact(stage, payload)
    if (usage) facts.push(usage)
    const next = text(payload.nextStage)
    if (next) facts.push({ label: '下一步', value: `进入${stageLabel(next)}` })
    return {
      ...base,
      summary:
        checks.length > 0
          ? `${stageName}完成 · ${passed}/${checks.length} 项检查通过`
          : `${stageName}完成`,
      facts,
      checks,
      techFields: techFieldsFor(rawType, payload, stage),
    }
  }

  if (rawType === 'ManagedTicketStageFailed') {
    const error = humanError(text(payload.error) ?? stage?.error)
    const facts = stageFacts(stage, payload)
    const usage = usageFact(stage, payload)
    if (usage) facts.push(usage)
    return {
      ...base,
      summary: `${stageName}失败 · ${error}`,
      facts,
      techFields: techFieldsFor(rawType, payload, stage),
    }
  }

  if (rawType === 'ManagedTicketTimeoutRecovery') {
    const previousAttempt = numeric(payload.previousAttempt)
    const changedFiles = Array.isArray(payload.changedFiles)
      ? payload.changedFiles.filter((file): file is string => typeof file === 'string')
      : []
    const facts: TimelineFact[] = []
    if (attempt !== null) facts.push({ label: '当前尝试', value: `第 ${attempt} 次` })
    if (changedFiles.length > 0) {
      facts.push({ label: '保留改动', value: `${changedFiles.length} 个文件` })
    }
    if (text(payload.worktreeState)) {
      facts.push({
        label: '工作树',
        value: payload.worktreeState === 'dirty' ? '有未提交改动' : String(payload.worktreeState),
      })
    }
    return {
      ...base,
      summary: previousAttempt !== null ? `从第 ${previousAttempt} 次尝试恢复` : '超时后恢复执行',
      facts,
      files: changedFiles,
      techFields: techFieldsFor(rawType, payload, stage),
    }
  }

  if (rawType === 'ManagedTicketReworkRequested') {
    const findings = Array.isArray(payload.findings)
      ? payload.findings.filter((item): item is string => typeof item === 'string')
      : []
    const reworkCount = numeric(payload.reworkCount)
    const facts: TimelineFact[] = []
    if (reworkCount !== null) facts.push({ label: '返工', value: `第 ${reworkCount} 次` })
    if (findings.length > 0) facts.push({ label: '评审意见', value: `${findings.length} 条` })
    return {
      ...base,
      summary: `${stageName}打回 · ${findings.length} 项问题`,
      facts,
      findings,
      techFields: techFieldsFor(rawType, payload, stage),
    }
  }

  if (rawType === 'ManagedTicketCompleted') {
    const handoff =
      typeof payload.handoff === 'object' && payload.handoff !== null
        ? (payload.handoff as Record<string, unknown>)
        : null
    const branch = text(handoff?.branch)
    const intent =
      typeof handoff?.action_intent === 'object' && handoff.action_intent !== null
        ? (handoff.action_intent as Record<string, unknown>)
        : null
    const intentKind = text(intent?.kind)
    const facts: TimelineFact[] = []
    if (branch) facts.push({ label: '交付分支', value: branch, mono: true })
    const commit = commitFact('提交', payload.commit ?? handoff?.commit)
    if (commit) facts.push(commit)
    facts.push({ label: '交付目标', value: completionTargetLabel(payload.completionTarget) })
    if (intentKind && payload.completionTarget !== 'branch_ready') {
      facts.push({ label: 'PR 动作', value: `${actionKindLabel(intentKind)}（已入队受控网关）` })
    }
    return {
      ...base,
      summary: '已完成交付',
      facts,
      techFields: techFieldsFor(rawType, payload, stage),
    }
  }

  if (rawType !== 'ManagedTicketProgress') return null

  return {
    ...base,
    summary: '',
    facts: [],
    techFields: techFieldsFor(rawType, payload, stage),
  }
}

export function mergeAttemptStarts(entries: readonly TimelineEntry[]): TimelineEntry[] {
  const started = new Set<string>()
  for (const entry of entries) {
    const p = entry.payload ?? {}
    if (entry.rawType !== 'ManagedTicketStageStarted') continue
    const stage = text(p.stage)
    const attempt = numeric(p.attempt)
    if (stage && attempt !== null) started.add(`${stage}|${attempt}`)
  }
  return entries.filter((entry) => {
    if (entry.rawType !== 'ManagedTicketAttemptStarted') return true
    const p = entry.payload ?? {}
    const stage = text(p.stage)
    const attempt = numeric(p.attempt)
    if (!stage || attempt === null) return true
    return !started.has(`${stage}|${attempt}`)
  })
}

export function enrichTimelineDetails(
  entries: readonly TimelineEntry[],
  stages: readonly TicketStageRecord[],
): TimelineEntry[] {
  return entries.map((entry) => {
    const narrative = describeTimelineEvent(entry.rawType, entry.payload ?? {}, stages)
    if (!narrative) return entry
    return {
      ...entry,
      summary: narrative.summary || entry.summary,
      facts: narrative.facts,
      checks: narrative.checks,
      findings: narrative.findings,
      files: narrative.files,
      techFields: narrative.techFields,
      techRaw: narrative.techRaw,
    }
  })
}

export function eventTypeLabel(rawType: string): string {
  return eventLabel(rawType)
}
