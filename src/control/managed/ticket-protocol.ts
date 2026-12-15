import { Ajv2020 } from 'ajv/dist/2020.js'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import {
  parseToolPolicy,
  stageNeedsHaveShell,
  type ToolPolicyDocument,
} from '../../execution/tool-policy.js'
import type { JstackTicketPackage, ManagedTicketStageResult } from '../../generated/managed.js'
import { MANAGED_SCHEMAS } from '../../generated/managed.js'
import { sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import { sliceUtf8Head, sliceUtf8Tail, utf8ByteLength } from '../../shared/fault-capsule.js'

export const TICKET_STAGE_ORDER = ['execute', 'verify', 'review', 'land'] as const

const ajv = new Ajv2020({ allErrors: true })
const packageValidator = ajv.compile<JstackTicketPackage>(MANAGED_SCHEMAS.ticket_package)
const stageResultValidator = ajv.compile<ManagedTicketStageResult>(
  MANAGED_SCHEMAS.ticket_stage_result,
)

export interface ValidatedTicketPackage {
  readonly package: JstackTicketPackage
  readonly toolPolicy: ToolPolicyDocument | null
}

type PackageStageLike = JstackTicketPackage['stages'][number]

/** 计算阶段门禁摘要；未声明 needs 时保持历史字段形状以兼容已有数据库证据。 */
export function stageGateDigest(
  stage: Pick<PackageStageLike, 'content_digest' | 'gate' | 'tool_profile' | 'needs'>,
): string {
  if (stage.needs === undefined) {
    return sha256CanonicalJson({
      content_digest: stage.content_digest,
      gate: sha256Text(stage.gate),
      tool_profile: stage.tool_profile,
    })
  }
  return sha256CanonicalJson({
    content_digest: stage.content_digest,
    gate: sha256Text(stage.gate),
    ...(stage.tool_profile === undefined ? {} : { tool_profile: stage.tool_profile }),
    needs: stage.needs,
  })
}

/** 判断阶段是否拥有 shell 执行能力；过渡期内优先消费 needs，回退兼容 tool_policy。 */
export function stageHasShellCapability(
  stage: Pick<PackageStageLike, 'tool_profile' | 'needs'>,
  toolPolicy: ToolPolicyDocument | null,
): boolean {
  if (stage.needs !== undefined) return stageNeedsHaveShell(stage.needs)
  return (
    stage.tool_profile !== undefined &&
    toolPolicy?.profiles[stage.tool_profile]?.capabilities.includes('bash') === true
  )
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
    readonly must_stop?: JstackTicketPackage['must_stop']
    readonly instructions: {
      readonly route: string
      readonly stages: string
      readonly must_stop?: string
    }
    readonly tool_policy?: unknown
    readonly sources: JstackTicketPackage['sources']
  },
  stages: readonly PackageStageLike[],
  scopePrefix = '',
): Result<ToolPolicyDocument | null> {
  if (
    pkg.must_stop !== undefined &&
    pkg.must_stop.content_digest !== sha256Text(pkg.must_stop.content)
  ) {
    return err(makeError('SCHEMA_VIOLATION', `${scopePrefix}must-stop content_digest 不一致`))
  }
  if (
    pkg.must_stop !== undefined &&
    pkg.instructions.must_stop !== undefined &&
    pkg.instructions.must_stop !== pkg.must_stop.content
  ) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `${scopePrefix}instructions.must_stop 与 must_stop.content 不一致`,
      ),
    )
  }

  let policy: ToolPolicyDocument | null = null
  if (pkg.tool_policy !== undefined) {
    const parsedPolicy = parseToolPolicy(pkg.tool_policy)
    if (!parsedPolicy.ok) return parsedPolicy
    policy = parsedPolicy.value
  }

  for (const stage of stages) {
    if (stage.content_digest !== sha256Text(stage.instructions)) {
      return err(
        makeError('SCHEMA_VIOLATION', `${scopePrefix}阶段 ${stage.stage} 的内容摘要不一致`),
      )
    }
    if (stage.tool_profile === undefined && stage.needs === undefined) {
      return err(
        makeError(
          'SCHEMA_VIOLATION',
          `${scopePrefix}阶段 ${stage.stage} 必须声明 tool_profile 或 needs`,
        ),
      )
    }
    if (stage.tool_profile !== undefined) {
      if (policy !== null && policy.stages[stage.stage] !== stage.tool_profile) {
        return err(
          makeError(
            'SCHEMA_VIOLATION',
            `${scopePrefix}阶段 ${stage.stage} 的 tool profile 与 tool_policy 不一致`,
          ),
        )
      }
      if (policy === null && stage.needs === undefined) {
        return err(
          makeError(
            'SCHEMA_VIOLATION',
            `${scopePrefix}阶段 ${stage.stage} 使用 tool_profile 时必须提供 tool_policy`,
          ),
        )
      }
    }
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

  const sourceChecks = [
    ['src/flow/skills/route/SKILL.md', pkg.instructions.route],
    ['src/flow/skills/route/stages.md', pkg.instructions.stages],
  ] as const
  for (const [path, content] of sourceChecks) {
    const source = findDigest(pkg.sources, path)
    if (source === undefined || source.sha256 !== sha256Text(content)) {
      return err(makeError('SCHEMA_VIOLATION', `${scopePrefix}固定来源 ${path} 的摘要不一致`))
    }
  }
  const mustStopSource = findDigest(pkg.sources, 'src/flow/skills/route/must-stop.md')
  if (
    mustStopSource !== undefined &&
    (pkg.instructions.must_stop === undefined ||
      mustStopSource.sha256 !== sha256Text(pkg.instructions.must_stop))
  ) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `${scopePrefix}固定来源 src/flow/skills/route/must-stop.md 的摘要不一致`,
      ),
    )
  }
  if (new Set(pkg.sources.map((source) => source.path)).size !== pkg.sources.length) {
    return err(makeError('SCHEMA_VIOLATION', `${scopePrefix}sources 路径重复`))
  }
  return ok(policy)
}

export const SUPPORTED_MANAGED_PROTOCOL_VERSIONS = ['1.0', '2.0'] as const

export function isAutonomousCyclePackage(pkg: {
  readonly protocol_version: string
  readonly execution_model?: string
}): boolean {
  return pkg.protocol_version === '2.0' && pkg.execution_model === 'autonomous_cycle'
}

export function isAdvisoryPlanningPackage(pkg: {
  readonly protocol_version: string
  readonly execution_model?: string
  readonly planning_contract?: string
}): boolean {
  return isAutonomousCyclePackage(pkg) && pkg.planning_contract === 'advisory'
}

export function checkProtocolVersionEnvelope(value: unknown, scopePrefix = ''): Result<true> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const rawVersion = (value as Record<string, unknown>).protocol_version
    if (
      typeof rawVersion === 'string' &&
      !SUPPORTED_MANAGED_PROTOCOL_VERSIONS.includes(
        rawVersion as (typeof SUPPORTED_MANAGED_PROTOCOL_VERSIONS)[number],
      )
    ) {
      return err(
        makeError(
          'SCHEMA_VIOLATION',
          `${scopePrefix}不支持的 managed 协议版本：${rawVersion}（当前 Keel 仅支持 1.0 或 2.0，拒绝静默回退）`,
        ),
      )
    }
  }
  return ok(true)
}

export function validateProtocolVersionSemantics(
  pkg: {
    readonly protocol_version: '1.0' | '2.0'
    readonly execution_model?: 'autonomous_cycle'
    readonly planning_contract?: 'strict' | 'advisory'
    readonly completion_target: 'branch_ready' | 'pr_ready' | 'merged'
    readonly obligations?: JstackTicketPackage['obligations']
    readonly direct_single_ticket_sizes?: readonly ('XS' | 'S' | 'M' | 'L' | 'XL')[]
  },
  stages: readonly PackageStageLike[],
  policy: ToolPolicyDocument | null,
  options: { readonly isRoute?: boolean; readonly scopePrefix?: string } = {},
): Result<true> {
  const scopePrefix = options.scopePrefix ?? ''
  if (pkg.protocol_version === '1.0') {
    if (
      pkg.execution_model !== undefined ||
      pkg.planning_contract !== undefined ||
      pkg.obligations !== undefined ||
      pkg.direct_single_ticket_sizes !== undefined
    ) {
      return err(
        makeError(
          'SCHEMA_VIOLATION',
          `${scopePrefix}protocol_version=1.0 不允许携带 2.0 自治契约字段（execution_model / planning_contract / obligations / direct_single_ticket_sizes）`,
        ),
      )
    }
    return ok(true)
  }

  if (pkg.execution_model !== 'autonomous_cycle' || pkg.obligations === undefined) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `${scopePrefix}protocol_version=2.0 必须显式声明 execution_model="autonomous_cycle" 与完整 obligations`,
      ),
    )
  }
  if (
    options.isRoute === true &&
    (pkg.direct_single_ticket_sizes === undefined || pkg.direct_single_ticket_sizes.length === 0)
  ) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `${scopePrefix}protocol_version=2.0 的 route 包必须声明 direct_single_ticket_sizes`,
      ),
    )
  }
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
    (execStage.tool_profile !== undefined && ob.author_turn.tool_profile !== execStage.tool_profile)
  ) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `${scopePrefix}obligations.author_turn 与 execute 阶段 provider/tool_profile 不一致`,
      ),
    )
  }

  const gateStages = new Set<string>()
  for (const gate of ob.independent_gates) {
    if (gateStages.has(gate.stage)) {
      return err(makeError('SCHEMA_VIOLATION', `${scopePrefix}重复声明独立门禁：${gate.stage}`))
    }
    gateStages.add(gate.stage)
    const def = byStage.get(gate.stage)
    if (
      def === undefined ||
      gate.provider !== def.provider ||
      gate.gate !== def.gate ||
      (def.tool_profile !== undefined && gate.tool_profile !== def.tool_profile)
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
    if (def.needs?.includes('edit')) {
      return err(
        makeError(
          'SCHEMA_VIOLATION',
          `${scopePrefix}独立门禁 ${gate.stage} 的 needs 不得包含作者写权限`,
        ),
      )
    }
    const prof = policy?.profiles[gate.tool_profile]
    if (
      prof !== undefined &&
      (prof.capabilities.includes('edit') || prof.capabilities.includes('write'))
    ) {
      return err(
        makeError(
          'SCHEMA_VIOLATION',
          `${scopePrefix}独立门禁 ${gate.stage} 的 tool_profile (${gate.tool_profile}) 不得包含作者写权限`,
        ),
      )
    }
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
    (landDef.tool_profile !== undefined &&
      ob.delivery_settlement.tool_profile !== landDef.tool_profile) ||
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

export function ticketStageIndex(stage: string): number {
  return TICKET_STAGE_ORDER.indexOf(stage as (typeof TICKET_STAGE_ORDER)[number])
}

export function ticketStageAt(index: number): (typeof TICKET_STAGE_ORDER)[number] | null {
  return TICKET_STAGE_ORDER[index] ?? null
}

export { canonicalJson } from '../../shared/canonical-json.js'
