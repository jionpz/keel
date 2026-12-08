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

export function validateTicketPackage(value: unknown): Result<ValidatedTicketPackage> {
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
  return ok({ package: ticketPackage, toolPolicy: core.value })
}

export function validateTicketStageResult(value: unknown): Result<ManagedTicketStageResult> {
  return stageResultValidator(value)
    ? ok(value)
    : err(makeError('SCHEMA_VIOLATION', ajv.errorsText(stageResultValidator.errors)))
}

/**
 * 契约允许的有界、可验证修饰性字段修复：
 * 仅处理 `status === 'completed'` 时纯展示字段（`claim` 单行 160 字限制 / `summary` 16000 字上限），
 * 严禁截断或改写 `decision`、`requested_action`、`review`、`checks`、`land` 等有语义授权或证据字段。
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
