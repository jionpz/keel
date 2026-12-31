import { Ajv2020 } from 'ajv/dist/2020.js'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import {
  parseToolPolicy,
  type ToolCapability,
  type ToolPolicyDocument,
} from '../../execution/tool-policy.js'
import type { JstackTicketPackage, ManagedTicketStageResult } from '../../generated/managed.js'
import { MANAGED_SCHEMAS } from '../../generated/managed.js'
import { sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import { sliceUtf8Head, sliceUtf8Tail, utf8ByteLength } from '../../shared/fault-capsule.js'

export const TICKET_STAGE_ORDER = ['execute', 'verify', 'review', 'land'] as const
export const MANAGED_PROTOCOL_VERSION_RE = /^2\.\d+$/

/** 独立验证最低报告份数下界（控制面硬约束，外部包只允许调高不允许削弱）。 */
export const MANAGED_MIN_VERIFY_REPORTS_BY_SIZE = {
  XS: 1,
  S: 1,
  M: 1,
  L: 2,
  XL: 2,
} as const

const ALL_CAPABILITIES: readonly ToolCapability[] = [
  'read',
  'grep',
  'find',
  'ls',
  'edit',
  'write',
  'bash',
  'delegate',
  'web_search',
  'web_fetch',
]

/** 控制面各阶段工具能力天花板（同时约束 capabilities 与 optional_capabilities）。 */
export const MANAGED_STAGE_CAPABILITY_CEILINGS: Readonly<
  Record<'plan' | 'execute' | 'verify' | 'review' | 'land', ReadonlySet<ToolCapability>>
> = {
  plan: new Set<ToolCapability>(ALL_CAPABILITIES),
  execute: new Set<ToolCapability>(ALL_CAPABILITIES),
  verify: new Set<ToolCapability>(['read', 'grep', 'find', 'ls', 'bash', 'delegate']),
  review: new Set<ToolCapability>(['read', 'grep', 'find', 'ls', 'bash', 'delegate']),
  land: new Set<ToolCapability>(['read', 'grep', 'find', 'ls', 'bash']),
}

/** 控制面只读辅助角色工具能力天花板（严禁 edit/write/bash/delegate）。 */
export const MANAGED_READONLY_ROLE_CEILINGS: Readonly<
  Record<'tianwen' | 'router', ReadonlySet<ToolCapability>>
> = {
  tianwen: new Set<ToolCapability>(['read', 'grep', 'find', 'ls', 'web_search', 'web_fetch']),
  router: new Set<ToolCapability>(['read', 'grep', 'find', 'ls']),
}

const VERIFY_REPORT_SIZES = ['XS', 'S', 'M', 'L', 'XL'] as const

function checkProfileCeiling(
  profileName: string,
  profile: ToolPolicyDocument['profiles'][string] | undefined,
  ceiling: ReadonlySet<ToolCapability>,
  subject: string,
  scopePrefix: string,
): Result<true> {
  if (profile === undefined) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `${scopePrefix}${subject} 引用的 profile 不存在：${profileName}`,
      ),
    )
  }
  for (const cap of [...profile.capabilities, ...profile.optional_capabilities]) {
    if (!ceiling.has(cap)) {
      return err(
        makeError(
          'SCHEMA_VIOLATION',
          `${scopePrefix}${subject} 的 tool_profile (${profileName}) 含能力 ${cap}，超出控制面权限天花板`,
        ),
      )
    }
  }
  return ok(true)
}

const ajv = new Ajv2020({ allErrors: true })
const packageValidator = ajv.compile<JstackTicketPackage>(MANAGED_SCHEMAS.ticket_package)
const stageResultValidator = ajv.compile<ManagedTicketStageResult>(
  MANAGED_SCHEMAS.ticket_stage_result,
)

export interface ValidatedTicketPackage {
  readonly package: JstackTicketPackage
  readonly toolPolicy: ToolPolicyDocument
}

type PackageStageLike = JstackTicketPackage['stages'][number]
type IndependentGate = JstackTicketPackage['obligations']['independent_gates'][number]

export function managedVerifyPolicy(gate: IndependentGate | undefined) {
  return {
    allow_deterministic_project_contract: gate?.allow_deterministic_project_contract ?? null,
    required_reports_by_size: gate?.required_reports_by_size ?? null,
  }
}

export function stageGateDigest(
  stage: Pick<PackageStageLike, 'content_digest' | 'gate' | 'tool_profile'>,
): string {
  return sha256CanonicalJson({
    content_digest: stage.content_digest,
    gate: sha256Text(stage.gate),
    tool_profile: stage.tool_profile,
  })
}

export function stageHasShellCapability(
  stage: Pick<PackageStageLike, 'tool_profile'>,
  toolPolicy: ToolPolicyDocument,
): boolean {
  return toolPolicy.profiles[stage.tool_profile]?.capabilities.includes('bash') === true
}

export function ticketPackageDigest(value: JstackTicketPackage): string {
  const { content_digest: ignored, ...body } = value
  void ignored
  return sha256CanonicalJson(body)
}

function findDigest(
  sources: JstackTicketPackage['sources'],
  path: string,
): JstackTicketPackage['sources'][number] | undefined {
  return sources.find((source) => source.path === path)
}

/** 校验 route/ticket 托管包共用的 must_stop、tool_policy、阶段能力声明与固定来源摘要。 */
export function validateManagedPackageCore(
  pkg: {
    readonly must_stop: JstackTicketPackage['must_stop']
    readonly instructions: {
      readonly route: string
      readonly stages: string
      readonly must_stop: string
    }
    readonly tool_policy: unknown
    readonly sources: JstackTicketPackage['sources']
  },
  stages: readonly PackageStageLike[],
  scopePrefix = '',
): Result<ToolPolicyDocument> {
  if (pkg.must_stop.content_digest !== sha256Text(pkg.must_stop.content)) {
    return err(makeError('SCHEMA_VIOLATION', `${scopePrefix}must-stop content_digest 不一致`))
  }
  if (pkg.instructions.must_stop !== pkg.must_stop.content) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `${scopePrefix}instructions.must_stop 与 must_stop.content 不一致`,
      ),
    )
  }

  const parsedPolicy = parseToolPolicy(pkg.tool_policy)
  if (!parsedPolicy.ok) return parsedPolicy
  const policy = parsedPolicy.value

  for (const stage of stages) {
    if (stage.content_digest !== sha256Text(stage.instructions)) {
      return err(
        makeError('SCHEMA_VIOLATION', `${scopePrefix}阶段 ${stage.stage} 的内容摘要不一致`),
      )
    }
    if (policy.stages[stage.stage] !== stage.tool_profile) {
      return err(
        makeError(
          'SCHEMA_VIOLATION',
          `${scopePrefix}阶段 ${stage.stage} 的 tool profile 与 tool_policy 不一致`,
        ),
      )
    }
    const ceilingCheck = checkProfileCeiling(
      stage.tool_profile,
      policy.profiles[stage.tool_profile],
      MANAGED_STAGE_CAPABILITY_CEILINGS[stage.stage],
      `阶段 ${stage.stage}`,
      scopePrefix,
    )
    if (!ceilingCheck.ok) return ceilingCheck
    const source = findDigest(pkg.sources, stage.provider_path)
    if (source === undefined || source.sha256 !== stage.content_digest) {
      return err(
        makeError(
          'SCHEMA_VIOLATION',
          `${scopePrefix}阶段 ${stage.stage} 缺少绑定的 provider 来源摘要`,
        ),
      )
    }
  }

  for (const [roleName, ceiling] of Object.entries(MANAGED_READONLY_ROLE_CEILINGS)) {
    const profile = policy.profiles[roleName]
    if (profile === undefined) continue
    const roleCheck = checkProfileCeiling(
      roleName,
      profile,
      ceiling,
      `只读角色 ${roleName}`,
      scopePrefix,
    )
    if (!roleCheck.ok) return roleCheck
  }

  for (const [label, content] of [
    ['route', pkg.instructions.route],
    ['stages', pkg.instructions.stages],
  ] as const) {
    const expectedDigest = sha256Text(content)
    if (!pkg.sources.some((source) => source.sha256 === expectedDigest)) {
      return err(
        makeError('SCHEMA_VIOLATION', `${scopePrefix}instructions.${label} 缺少匹配的固定来源摘要`),
      )
    }
  }
  if (new Set(pkg.sources.map((source) => source.path)).size !== pkg.sources.length) {
    return err(makeError('SCHEMA_VIOLATION', `${scopePrefix}sources 路径重复`))
  }
  return ok(policy)
}

export function isAdvisoryPlanningPackage(pkg: { readonly planning_contract?: string }): boolean {
  return pkg.planning_contract === 'advisory'
}

export function checkProtocolVersionEnvelope(value: unknown, scopePrefix = ''): Result<true> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const pkg = value as Record<string, unknown>
    if (
      typeof pkg.protocol_version === 'string' &&
      !MANAGED_PROTOCOL_VERSION_RE.test(pkg.protocol_version)
    ) {
      return err(
        makeError(
          'SCHEMA_VIOLATION',
          `${scopePrefix}不支持的 managed 协议版本：${pkg.protocol_version}，当前运行时仅支持 protocol_version 2.x（autonomous_cycle）`,
        ),
      )
    }
  }
  return ok(true)
}

export function validateProtocolVersionSemantics(
  pkg: {
    readonly planning_contract?: 'strict' | 'advisory'
    readonly completion_target: 'branch_ready' | 'pr_ready' | 'merged'
    readonly obligations: JstackTicketPackage['obligations']
    readonly direct_single_ticket_sizes?: readonly ('XS' | 'S' | 'M' | 'L' | 'XL')[]
  },
  stages: readonly PackageStageLike[],
  policy: ToolPolicyDocument,
  options: { readonly isRoute?: boolean; readonly scopePrefix?: string } = {},
): Result<true> {
  const scopePrefix = options.scopePrefix ?? ''
  if (
    options.isRoute === true &&
    pkg.planning_contract !== 'advisory' &&
    pkg.direct_single_ticket_sizes?.some((size) => size === 'L' || size === 'XL') === true
  ) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `${scopePrefix}未声明 planning_contract="advisory" 时 direct_single_ticket_sizes 只接受 XS/S/M`,
      ),
    )
  }

  const ob = pkg.obligations
  if (ob.recommended_order.join(',') !== TICKET_STAGE_ORDER.join(',')) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `${scopePrefix}obligations.recommended_order 必须与工程阶段表一致`,
      ),
    )
  }
  const byStage = new Map(stages.map((s) => [s.stage, s]))
  const execStage = byStage.get('execute')
  if (
    execStage === undefined ||
    ob.author_turn.provider !== execStage.provider ||
    ob.author_turn.tool_profile !== execStage.tool_profile
  ) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `${scopePrefix}obligations.author_turn 与 execute 阶段 provider/tool_profile 不一致`,
      ),
    )
  }

  if (options.isRoute === true) {
    const planProfileName = policy.stages.plan
    if (planProfileName === undefined) {
      return err(
        makeError('SCHEMA_VIOLATION', `${scopePrefix}tool_policy.stages 缺少 plan 阶段映射`),
      )
    }
    const planCheck = checkProfileCeiling(
      planProfileName,
      policy.profiles[planProfileName],
      MANAGED_STAGE_CAPABILITY_CEILINGS.plan,
      '阶段 plan',
      scopePrefix,
    )
    if (!planCheck.ok) return planCheck
  }
  const gateStages = new Set<string>()
  for (const gate of ob.independent_gates) {
    if (gateStages.has(gate.stage)) {
      return err(makeError('SCHEMA_VIOLATION', `${scopePrefix}重复声明独立门禁：${gate.stage}`))
    }
    if (gate.stage === 'verify') {
      const requiredReports = gate.required_reports_by_size
      if (requiredReports === undefined) {
        return err(
          makeError(
            'SCHEMA_VIOLATION',
            `${scopePrefix}独立验证门禁必须声明 required_reports_by_size（XS/S/M/L/XL）`,
          ),
        )
      }
      for (const size of VERIFY_REPORT_SIZES) {
        const count = requiredReports[size]
        const minCount = MANAGED_MIN_VERIFY_REPORTS_BY_SIZE[size]
        if (typeof count !== 'number' || !Number.isInteger(count) || count < minCount) {
          return err(
            makeError(
              'SCHEMA_VIOLATION',
              `${scopePrefix}独立验证门禁 ${size} 所需报告份数（${String(count)}）低于控制面下界 ${minCount}`,
            ),
          )
        }
      }
    }
    gateStages.add(gate.stage)
    const def = byStage.get(gate.stage)
    if (
      def === undefined ||
      gate.provider !== def.provider ||
      gate.gate !== def.gate ||
      gate.tool_profile !== def.tool_profile
    ) {
      return err(
        makeError('SCHEMA_VIOLATION', `${scopePrefix}独立门禁 ${gate.stage} 与阶段模板定义不一致`),
      )
    }
    if (!gate.after.includes('execute')) {
      return err(
        makeError('SCHEMA_VIOLATION', `${scopePrefix}独立门禁 ${gate.stage} 必须依赖 execute 产出`),
      )
    }
    const gateCheck = checkProfileCeiling(
      gate.tool_profile,
      policy.profiles[gate.tool_profile],
      MANAGED_STAGE_CAPABILITY_CEILINGS[gate.stage],
      `独立门禁 ${gate.stage}`,
      scopePrefix,
    )
    if (!gateCheck.ok) return gateCheck
  }
  if (!gateStages.has('verify') || !gateStages.has('review')) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `${scopePrefix}obligations.independent_gates 必须同时包含独立 verify 与 review 义务`,
      ),
    )
  }

  const landDef = byStage.get('land')
  if (
    landDef === undefined ||
    ob.delivery_settlement.provider !== landDef.provider ||
    ob.delivery_settlement.tool_profile !== landDef.tool_profile ||
    !ob.delivery_settlement.after.includes('verify') ||
    !ob.delivery_settlement.after.includes('review') ||
    ob.delivery_settlement.completion_target !== pkg.completion_target
  ) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `${scopePrefix}obligations.delivery_settlement 缺少前置独立门禁或与 completion_target 不一致`,
      ),
    )
  }
  return ok(true)
}

export function validateTicketPackage(value: unknown): Result<ValidatedTicketPackage> {
  const versionEnv = checkProtocolVersionEnvelope(value, 'ticket ')
  if (!versionEnv.ok) return versionEnv
  if (!packageValidator(value)) {
    return err(makeError('SCHEMA_VIOLATION', ajv.errorsText(packageValidator.errors)))
  }
  const ticketPackage = value
  if (ticketPackageDigest(ticketPackage) !== ticketPackage.content_digest) {
    return err(makeError('SCHEMA_VIOLATION', 'ticket package content_digest 不一致'))
  }
  if (ticketPackage.route.stages.join(',') !== TICKET_STAGE_ORDER.join(',')) {
    return err(
      makeError('SCHEMA_VIOLATION', 'ticket route 阶段顺序必须是 execute→verify→review→land'),
    )
  }
  if (ticketPackage.stages.map((stage) => stage.stage).join(',') !== TICKET_STAGE_ORDER.join(',')) {
    return err(makeError('SCHEMA_VIOLATION', 'ticket stages 缺失、重复或顺序不兼容'))
  }

  const core = validateManagedPackageCore(ticketPackage, ticketPackage.stages)
  if (!core.ok) return core
  const sem = validateProtocolVersionSemantics(ticketPackage, ticketPackage.stages, core.value, {
    scopePrefix: 'ticket ',
  })
  if (!sem.ok) return sem
  return ok({ package: ticketPackage, toolPolicy: core.value })
}

const OPTIONAL_STAGE_RESULT_NULLABLE_KEYS = [
  'claim',
  'commit',
  'worktree_head',
  'checks',
  'obligation_verifications',
  'review',
  'land',
] as const

function formatStageResultValidationErrors(errors: typeof stageResultValidator.errors): string {
  const base = ajv.errorsText(errors)
  if (!Array.isArray(errors) || errors.length === 0) return base
  const hints: string[] = []
  for (const e of errors) {
    if (e.keyword === 'additionalProperties') {
      const prop = (e.params as { additionalProperty?: unknown } | undefined)?.additionalProperty
      if (typeof prop === 'string' && prop !== '') {
        hints.push(`[${e.instancePath || '/'}: additionalProperty=${prop}]`)
      }
    }
  }
  return hints.length > 0 ? `${base} ${hints.join(' ')}` : base
}

export function validateTicketStageResult(value: unknown): Result<ManagedTicketStageResult> {
  return stageResultValidator(value)
    ? ok(value)
    : err(
        makeError(
          'SCHEMA_VIOLATION',
          formatStageResultValidationErrors(stageResultValidator.errors),
        ),
      )
}

/**
 * 契约允许的有界、可验证修饰性字段修复：
 * 仅处理 `status === 'completed'` 时纯展示字段（`claim` 单行 160 字限制 / `summary` 16000 字上限）
 * 以及已知可选字段显式写为 `null` 的情形；严禁静默丢弃未知字段，严禁改写
 * `decision`、`requested_action`、`review`、`checks`、`land` 等有语义授权或证据字段。
 */
export function tryRepairCosmeticStageReceipt(
  value: unknown,
): { readonly repaired: ManagedTicketStageResult; readonly repairs: readonly string[] } | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (raw.status !== 'completed') return null
  if ('decision' in raw || 'requested_action' in raw) return null

  const candidate: Record<string, unknown> = { ...raw }
  const repairs: string[] = []

  for (const key of OPTIONAL_STAGE_RESULT_NULLABLE_KEYS) {
    if (key in raw && raw[key] === null) {
      delete candidate[key]
      repairs.push(`removed_null_optional(${key})`)
    }
  }

  if (typeof raw.claim === 'string') {
    const singleLine = raw.claim
      .replace(/[\r\n]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (singleLine === '') {
      delete candidate.claim
      repairs.push('removed_blank_claim')
    } else if (singleLine !== raw.claim || singleLine.length > 160) {
      candidate.claim = singleLine.length > 160 ? `${singleLine.slice(0, 159)}…` : singleLine
      repairs.push(`normalized_claim(${raw.claim.length}->${String(candidate.claim).length})`)
    }
  }

  if (
    typeof raw.summary === 'string' &&
    (raw.summary.length > 16000 || utf8ByteLength(raw.summary) > 16000)
  ) {
    const marker = '\n...[cosmetic summary bounded]...\n'
    const head = sliceUtf8Head(raw.summary, 7800)
    const tail = sliceUtf8Tail(raw.summary, 7800)
    candidate.summary = `${head}${marker}${tail}`
    repairs.push(`bounded_summary(${raw.summary.length}->${String(candidate.summary).length})`)
  }

  if (repairs.length === 0) return null
  if (!stageResultValidator(candidate)) return null
  return { repaired: candidate, repairs }
}

const FULL_GIT_SHA_RE = /^[a-f0-9]{40}$/
const HEX_REF_RE = /^[a-f0-9]{7,64}$/

function boundedHexEditDistance(left: string, right: string, maxDist: number): number {
  const n = left.length
  const m = right.length
  if (Math.abs(n - m) > maxDist) return maxDist + 1
  let prev = new Array<number>(m + 1)
  let curr = new Array<number>(m + 1)
  for (let j = 0; j <= m; j++) prev[j] = j
  for (let i = 1; i <= n; i++) {
    curr[0] = i
    let rowMin = curr[0]
    const ch = left.charCodeAt(i - 1)
    for (let j = 1; j <= m; j++) {
      const cost = ch === right.charCodeAt(j - 1) ? 0 : 1
      const del = (prev[j] ?? maxDist + 1) + 1
      const ins = (curr[j - 1] ?? maxDist + 1) + 1
      const sub = (prev[j - 1] ?? maxDist + 1) + cost
      const val = Math.min(del, ins, sub)
      curr[j] = val
      if (val < rowMin) rowMin = val
    }
    if (rowMin > maxDist) return maxDist + 1
    ;[prev, curr] = [curr, prev]
  }
  return prev[m] ?? maxDist + 1
}

export interface CommitRefNormalizationRecord {
  readonly field: 'worktree_head' | 'review.reviewed_commit'
  readonly raw_reported: string
  readonly normalized_to: string
  readonly reason: string
}

/**
 * 当阶段结束时工作树已验证干净且 `HEAD === verifiedHeadSha`（实际零漂移）时，
 * 对模型因抄写残缺产生的非 40 位 hex（如 7..39 位前缀，或 38 位中间漏抄 1-3 位字符）自动对齐为真实 40 位 SHA；
 * 对合法 40 位且不同的旧 SHA 返回 `null`（交由上层门禁按陈旧证据拒绝或协议重试，绝不掩盖真实提交漂移）。
 */
export function tryNormalizeMalformedCommitRef(
  reported: string | undefined,
  verifiedHeadSha: string,
): {
  readonly normalized: string
  readonly rawReported: string
  readonly reason: string
} | null {
  if (!FULL_GIT_SHA_RE.test(verifiedHeadSha) || typeof reported !== 'string') return null
  const raw = reported.trim().toLowerCase()
  if (raw === '' || raw === verifiedHeadSha) return null
  if (!HEX_REF_RE.test(raw) || raw.length === 40) return null

  if (raw.length >= 7 && raw.length < 40 && verifiedHeadSha.startsWith(raw)) {
    return {
      normalized: verifiedHeadSha,
      rawReported: reported,
      reason: `prefix_match(len=${raw.length})`,
    }
  }
  if (raw.length >= 35 && raw.length <= 43) {
    const dist = boundedHexEditDistance(raw, verifiedHeadSha, 3)
    if (dist <= 3) {
      return {
        normalized: verifiedHeadSha,
        rawReported: reported,
        reason: `typo_edit_distance(d=${dist},len=${raw.length})`,
      }
    }
  }
  return null
}

/**
 * 在已核实工作树干净且 `afterHead === inputCommit` 的前提下，批量归一化 `verify` / `review` 输出中的残缺提交引用并记录审计明细。
 */
export function normalizeStageResultCommitRefsForCleanHead(
  result: ManagedTicketStageResult,
  verifiedHeadSha: string,
): {
  readonly result: ManagedTicketStageResult
  readonly normalizations: readonly CommitRefNormalizationRecord[]
} {
  if (!FULL_GIT_SHA_RE.test(verifiedHeadSha)) {
    return { result, normalizations: [] }
  }
  let nextResult = result
  const normalizations: CommitRefNormalizationRecord[] = []

  if (nextResult.worktree_head !== undefined) {
    const repairedHead = tryNormalizeMalformedCommitRef(nextResult.worktree_head, verifiedHeadSha)
    if (repairedHead !== null) {
      nextResult = { ...nextResult, worktree_head: repairedHead.normalized }
      normalizations.push({
        field: 'worktree_head',
        raw_reported: repairedHead.rawReported,
        normalized_to: repairedHead.normalized,
        reason: repairedHead.reason,
      })
    }
  }

  if (nextResult.review !== undefined) {
    const repairedReview = tryNormalizeMalformedCommitRef(
      nextResult.review.reviewed_commit,
      verifiedHeadSha,
    )
    if (repairedReview !== null) {
      nextResult = {
        ...nextResult,
        review: {
          ...nextResult.review,
          reviewed_commit: repairedReview.normalized,
        },
      }
      normalizations.push({
        field: 'review.reviewed_commit',
        raw_reported: repairedReview.rawReported,
        normalized_to: repairedReview.normalized,
        reason: repairedReview.reason,
      })
    }
  }

  return { result: nextResult, normalizations }
}

export function ticketStageIndex(stage: string): number {
  return TICKET_STAGE_ORDER.indexOf(stage as (typeof TICKET_STAGE_ORDER)[number])
}

export function ticketStageAt(index: number): (typeof TICKET_STAGE_ORDER)[number] | null {
  return TICKET_STAGE_ORDER[index] ?? null
}

export { canonicalJson } from '../../shared/canonical-json.js'
