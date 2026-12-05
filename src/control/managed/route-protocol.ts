import { Ajv2020 } from 'ajv/dist/2020.js'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type { ToolPolicyDocument } from '../../execution/tool-policy.js'
import type {
  JstackRoutePackage,
  JstackRoutePlan,
  JstackTicketPackage,
} from '../../generated/managed.js'
import { MANAGED_SCHEMAS } from '../../generated/managed.js'
import { sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import { isRelativeScopePath, stripScopePathTrailingSlashes } from '../../shared/scope-paths.js'
import {
  TICKET_STAGE_ORDER,
  ticketPackageDigest,
  validateManagedPackageCore,
  validateTicketPackage,
} from './ticket-protocol.js'

const ajv = new Ajv2020({ allErrors: true })
const routePackageValidator = ajv.compile<JstackRoutePackage>(MANAGED_SCHEMAS.route_package)
const routePlanValidator = ajv.compile<JstackRoutePlan>(MANAGED_SCHEMAS.route_plan)

const SIZE_ORDER = ['XS', 'S', 'M', 'L', 'XL'] as const
const PER_TICKET_SIZES = new Set(['XS', 'S', 'M'])

export interface ValidatedRoutePackage {
  readonly package: JstackRoutePackage
  readonly toolPolicy: ToolPolicyDocument | null
}

export type RouteSize = (typeof SIZE_ORDER)[number]

export interface ValidatedRoutePlan {
  readonly plan: JstackRoutePlan
  readonly digest: string
}

export function routePackageDigest(value: JstackRoutePackage): string {
  const { content_digest: ignored, ...body } = value
  void ignored
  return sha256CanonicalJson(body)
}

export function routePlanDigest(value: JstackRoutePlan): string {
  return sha256CanonicalJson(value)
}

function sourceFor(
  sources: JstackRoutePackage['sources'],
  path: string,
): JstackRoutePackage['sources'][number] | undefined {
  return sources.find((source) => source.path === path)
}

function validateRouteRules(rules: JstackRoutePackage['route_rules']): Result<true> {
  const seen = new Set<string>()
  for (const rule of rules) {
    if (seen.has(rule.size))
      return err(makeError('SCHEMA_VIOLATION', `route 规模重复：${rule.size}`))
    seen.add(rule.size)
    if (rule.min_tickets > rule.max_tickets) {
      return err(
        makeError('SCHEMA_VIOLATION', `route ${rule.size} 的 min_tickets 大于 max_tickets`),
      )
    }
    if (rule.stage_path.join(',') !== TICKET_STAGE_ORDER.join(',')) {
      return err(
        makeError(
          'SCHEMA_VIOLATION',
          `route ${rule.size} 的 stage_path 必须是 execute→verify→review→land`,
        ),
      )
    }
  }
  const missing = SIZE_ORDER.filter((size) => !seen.has(size))
  if (missing.length > 0)
    return err(makeError('SCHEMA_VIOLATION', `route 缺少规模：${missing.join(',')}`))
  return ok(true)
}

export function validateRoutePackage(value: unknown): Result<ValidatedRoutePackage> {
  if (!routePackageValidator(value)) {
    return err(makeError('SCHEMA_VIOLATION', ajv.errorsText(routePackageValidator.errors)))
  }
  const routePackage = value
  if (routePackageDigest(routePackage) !== routePackage.content_digest) {
    return err(makeError('SCHEMA_VIOLATION', 'route package content_digest 不一致'))
  }
  const rules = validateRouteRules(routePackage.route_rules)
  if (!rules.ok) return rules
  if (
    routePackage.stage_templates.map((stage) => stage.stage).join(',') !==
    TICKET_STAGE_ORDER.join(',')
  ) {
    return err(makeError('SCHEMA_VIOLATION', 'route stage_templates 缺失、重复或顺序不兼容'))
  }
  const core = validateManagedPackageCore(routePackage, routePackage.stage_templates, 'route ')
  if (!core.ok) return core
  const planSource = sourceFor(routePackage.sources, 'src/managed/plan.md')
  if (
    planSource === undefined ||
    planSource.sha256 !== sha256Text(routePackage.instructions.plan)
  ) {
    return err(makeError('SCHEMA_VIOLATION', 'route plan 指令来源摘要不一致'))
  }
  return ok({ package: routePackage, toolPolicy: core.value })
}

function scopeContains(scope: string, path: string): boolean {
  if (scope === '*') return true
  return path === scope || path.startsWith(`${scope}/`)
}

function cycleNodes(plan: JstackRoutePlan): readonly string[] {
  const deps = new Map(plan.tickets.map((ticket) => [ticket.key, [...ticket.depends_on]]))
  const remaining = new Set(deps.keys())
  const removed = new Set<string>()
  let progress = true
  while (progress) {
    progress = false
    for (const key of [...remaining]) {
      const blockers = deps.get(key) ?? []
      if (blockers.every((blocker) => removed.has(blocker))) {
        remaining.delete(key)
        removed.add(key)
        progress = true
      }
    }
  }
  return [...remaining]
}

function nonLinearConvergence(
  plan: JstackRoutePlan,
): { readonly key: string; readonly dependencies: readonly string[] } | null {
  const depsByKey = new Map(plan.tickets.map((ticket) => [ticket.key, ticket.depends_on]))
  const ancestorsCache = new Map<string, ReadonlySet<string>>()

  const ancestorsOf = (key: string): ReadonlySet<string> => {
    const cached = ancestorsCache.get(key)
    if (cached !== undefined) return cached
    const set = new Set<string>()
    for (const dep of depsByKey.get(key) ?? []) {
      set.add(dep)
      for (const ancestor of ancestorsOf(dep)) {
        set.add(ancestor)
      }
    }
    ancestorsCache.set(key, set)
    return set
  }

  for (const ticket of plan.tickets) {
    const uniqueDeps = [...new Set(ticket.depends_on)]
    if (uniqueDeps.length <= 1) continue
    const maximal = uniqueDeps.filter(
      (dep) => !uniqueDeps.some((other) => other !== dep && ancestorsOf(other).has(dep)),
    )
    if (maximal.length > 1) {
      return { key: ticket.key, dependencies: maximal }
    }
  }
  return null
}

export function validateRoutePlan(
  value: unknown,
  routePackage: JstackRoutePackage,
  allowedScopePaths: readonly string[],
): Result<ValidatedRoutePlan> {
  if (!routePlanValidator(value)) {
    return err(makeError('SCHEMA_VIOLATION', ajv.errorsText(routePlanValidator.errors)))
  }
  const plan = structuredClone(value)
  const rule = routePackage.route_rules.find((entry) => entry.size === plan.route_size)
  if (rule === undefined)
    return err(makeError('SCHEMA_VIOLATION', `route 包没有规模 ${plan.route_size}`))
  if (plan.tickets.length < rule.min_tickets || plan.tickets.length > rule.max_tickets) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `route ${plan.route_size} 需要 ${rule.min_tickets}..${rule.max_tickets} 个 ticket，实际 ${plan.tickets.length}`,
      ),
    )
  }
  if (allowedScopePaths.length === 0)
    return err(makeError('SCHEMA_VIOLATION', 'workflow 未绑定允许的 scope_paths'))
  const keys = new Set<string>()
  const ticketIds = new Set<string>()
  const issues = new Set<string>()
  for (const ticket of plan.tickets) {
    if (keys.has(ticket.key))
      return err(makeError('SCHEMA_VIOLATION', `ticket key 重复：${ticket.key}`))
    keys.add(ticket.key)
    if (ticketIds.has(ticket.ticket_id))
      return err(makeError('SCHEMA_VIOLATION', `ticket_id 重复：${ticket.ticket_id}`))
    ticketIds.add(ticket.ticket_id)
    if (ticket.external_issue !== undefined) {
      if (issues.has(ticket.external_issue))
        return err(makeError('SCHEMA_VIOLATION', `external_issue 重复：${ticket.external_issue}`))
      issues.add(ticket.external_issue)
    }
    if (!PER_TICKET_SIZES.has(ticket.size)) {
      return err(makeError('SCHEMA_VIOLATION', `ticket ${ticket.key} 必须拆到 XS/S/M`))
    }
    if (plan.route_size === 'XS' || plan.route_size === 'S') {
      if (ticket.size !== plan.route_size)
        return err(
          makeError(
            'SCHEMA_VIOLATION',
            `route ${plan.route_size} 的 ticket 必须同为 ${plan.route_size}`,
          ),
        )
    } else if (SIZE_ORDER.indexOf(ticket.size) > SIZE_ORDER.indexOf(plan.route_size)) {
      return err(makeError('SCHEMA_VIOLATION', `ticket ${ticket.key} 大于整体路线规模`))
    }
    const scopePaths = new Set<string>()
    for (const rawPath of ticket.scope_paths) {
      const path = stripScopePathTrailingSlashes(rawPath)
      if (!isRelativeScopePath(path) || (path === '*' && rawPath !== '*')) {
        return err(
          makeError('SCHEMA_VIOLATION', `ticket ${ticket.key} 含非法 scope path：${rawPath}`),
        )
      }
      if (!allowedScopePaths.some((scope) => scopeContains(scope, path))) {
        return err(
          makeError(
            'SCHEMA_VIOLATION',
            `ticket ${ticket.key} 的 scope 越出 workflow 范围：${rawPath}`,
          ),
        )
      }
      scopePaths.add(path)
    }
    if ((ticket.depends_on as readonly string[]).includes(ticket.key))
      return err(makeError('SCHEMA_VIOLATION', `ticket ${ticket.key} 不能依赖自身`))
    ticket.scope_paths.splice(0, ticket.scope_paths.length, ...scopePaths)
  }
  for (const ticket of plan.tickets) {
    for (const dependency of ticket.depends_on) {
      if (!keys.has(dependency))
        return err(makeError('SCHEMA_VIOLATION', `ticket ${ticket.key} 依赖不存在的 ${dependency}`))
    }
  }
  const cyclic = cycleNodes(plan)
  if (cyclic.length > 0)
    return err(makeError('SCHEMA_VIOLATION', `ticket 依赖存在循环：${cyclic.join(',')}`))
  const roots = plan.tickets.filter((ticket) => ticket.depends_on.length === 0)
  if (roots.length === 0) return err(makeError('SCHEMA_VIOLATION', 'ticket 图没有可启动的根节点'))
  const badConvergence = nonLinearConvergence(plan)
  if (badConvergence !== null) {
    return err(
      makeError(
        'SCHEMA_VIOLATION',
        `ticket ${badConvergence.key} 同时依赖无法提供共同线性基线的分支节点（${badConvergence.dependencies.join('、')}）；当前仅沿线性基线推进、不隐式合并分支，请改写为串行链或移除分叉汇合依赖`,
      ),
    )
  }
  return ok({ plan, digest: routePlanDigest(plan) })
}

export function buildTicketPackageForNode(
  routePackage: JstackRoutePackage,
  ticket: JstackRoutePlan['tickets'][number],
): Result<JstackTicketPackage> {
  const ticketPackage = {
    protocol_version: '1.0' as const,
    workflow_id: 'jstack' as const,
    mode: 'ticket' as const,
    source_commit: routePackage.source_commit,
    ticket: {
      id: ticket.ticket_id,
      title: ticket.title,
      ...(ticket.description === undefined ? {} : { description: ticket.description }),
    },
    route: {
      size: ticket.size,
      stages: [...TICKET_STAGE_ORDER] as JstackTicketPackage['route']['stages'],
    },
    stages: routePackage.stage_templates,
    instructions: {
      route: routePackage.instructions.route,
      stages: routePackage.instructions.stages,
      ...(routePackage.instructions.must_stop === undefined
        ? {}
        : { must_stop: routePackage.instructions.must_stop }),
    },
    ...(routePackage.tool_policy === undefined ? {} : { tool_policy: routePackage.tool_policy }),
    ...(routePackage.must_stop === undefined ? {} : { must_stop: routePackage.must_stop }),
    completion_target: routePackage.completion_target,
    sources: routePackage.sources,
    content_digest: '',
  }
  ticketPackage.content_digest = ticketPackageDigest(ticketPackage)
  const validated = validateTicketPackage(ticketPackage)
  return validated.ok ? ok(ticketPackage) : err(makeError('PROTOCOL_ERROR', validated.error.detail))
}
