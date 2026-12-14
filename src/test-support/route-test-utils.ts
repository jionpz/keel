import type { ManagedTicketStageName } from '../contracts/managed.js'
import { type RouteSize, routePackageDigest } from '../control/managed/route-protocol.js'
import type { StageNeed } from '../execution/tool-policy.js'
import type { JstackRoutePackage, JstackRoutePlan } from '../generated/managed.js'
import { sha256Text } from '../shared/canonical-json.js'
import {
  DEFAULT_STAGE_NEEDS,
  fixtureAutonomousObligations,
  fixtureToolPolicy,
  type PackageCapabilityMode,
  TICKET_PROVIDERS,
} from './ticket-test-utils.js'

const ROUTE_RULES: readonly {
  readonly size: RouteSize
  readonly min_tickets: number
  readonly max_tickets: number
  readonly description: string
}[] = [
  { size: 'XS', min_tickets: 1, max_tickets: 1, description: 'single tiny ticket' },
  { size: 'S', min_tickets: 1, max_tickets: 1, description: 'single small ticket' },
  { size: 'M', min_tickets: 1, max_tickets: 3, description: 'one to three tickets' },
  { size: 'L', min_tickets: 2, max_tickets: 12, description: 'dependency graph' },
  { size: 'XL', min_tickets: 2, max_tickets: 20, description: 'large dependency graph' },
]

export function fixtureRoutePackage(
  overrides: {
    readonly protocolVersion?: '1.0' | '2.0'
    readonly planningContract?: 'strict' | 'advisory'
    readonly completionTarget?: 'branch_ready' | 'pr_ready' | 'merged'
    readonly archiveGate?: string
    readonly capabilityMode?: PackageCapabilityMode
    readonly includeMustStop?: boolean
    readonly includeMustStopSource?: boolean
    readonly mustStopActions?: NonNullable<JstackRoutePackage['must_stop']>['actions']
    readonly stageNeeds?: Partial<Readonly<Record<ManagedTicketStageName, readonly StageNeed[]>>>
  } = {},
): JstackRoutePackage {
  const protocolVersion = overrides.protocolVersion ?? '1.0'
  const planningContract = overrides.planningContract
  const isAdvisory = protocolVersion === '2.0' && planningContract === 'advisory'
  const capabilityMode = overrides.capabilityMode ?? 'legacy'
  const includeMustStop = overrides.includeMustStop ?? capabilityMode !== 'needs-only'
  const includeMustStopSource =
    overrides.includeMustStopSource ?? (includeMustStop && capabilityMode === 'legacy')
  const mustStopText = '# must stop\n'
  const instructions = {
    route: '# route\n',
    stages: '# stages\n',
    plan: '# plan\n',
    ...(includeMustStop ? { must_stop: mustStopText } : {}),
  }
  const stageText: Record<string, string> = {
    execute: 'execute instructions\n',
    verify: 'verify instructions\n',
    review: 'review instructions\n',
    land: 'land instructions\n',
  }
  const profileMap: Readonly<Record<ManagedTicketStageName, string>> = {
    execute: 'developer',
    verify: 'verifier',
    review: 'reviewer',
    land: 'releaser',
  }
  const stageTemplates = TICKET_PROVIDERS.map((provider) => {
    const needs = overrides.stageNeeds?.[provider.stage] ?? DEFAULT_STAGE_NEEDS[provider.stage]
    return {
      stage: provider.stage,
      provider: provider.provider,
      provider_path: provider.provider_path,
      gate: `${provider.stage} gate`,
      ...(capabilityMode === 'needs-only' ? {} : { tool_profile: profileMap[provider.stage] }),
      ...(capabilityMode === 'legacy' && overrides.stageNeeds?.[provider.stage] === undefined
        ? {}
        : { needs: [...needs] }),
      instructions: stageText[provider.stage] ?? '',
      content_digest: sha256Text(stageText[provider.stage] ?? ''),
    }
  }) as JstackRoutePackage['stage_templates']
  const sourceEntries: Array<[string, string]> = [
    ['src/flow/skills/route/SKILL.md', instructions.route],
    ['src/flow/skills/route/stages.md', instructions.stages],
    ...(includeMustStopSource
      ? ([['src/flow/skills/route/must-stop.md', mustStopText]] as Array<[string, string]>)
      : []),
    [
      'src/managed/plan.md'.replace('plan.md', isAdvisory ? 'plan-advisory.md' : 'plan.md'),
      instructions.plan,
    ],
    ...TICKET_PROVIDERS.map((provider): [string, string] => [
      provider.provider_path,
      stageText[provider.stage] ?? '',
    ]),
  ]
  const completionTarget = overrides.completionTarget ?? ('pr_ready' as const)
  const routePackage = {
    protocol_version: protocolVersion,
    ...(protocolVersion === '2.0'
      ? {
          execution_model: 'autonomous_cycle' as const,
          ...(planningContract === undefined ? {} : { planning_contract: planningContract }),
          direct_single_ticket_sizes: isAdvisory
            ? (['XS', 'S', 'M', 'L', 'XL'] as const)
            : (['XS', 'S'] as const),
          obligations: fixtureAutonomousObligations(stageTemplates, completionTarget),
        }
      : {}),
    workflow_id: 'jstack' as const,
    mode: 'route' as const,
    source_commit: 'fixture',
    completion_target: completionTarget,
    route_rules: ROUTE_RULES.map((rule) => ({
      ...rule,
      ...(isAdvisory ? { min_tickets: 1, max_tickets: 20 } : {}),
      stage_path: ['execute', 'verify', 'review', 'land'],
    })) as JstackRoutePackage['route_rules'],
    stage_templates: stageTemplates,
    instructions,
    ...(capabilityMode === 'needs-only' ? {} : { tool_policy: fixtureToolPolicy() }),
    ...(includeMustStop
      ? {
          must_stop: {
            content: mustStopText,
            actions: (overrides.mustStopActions ??
              (capabilityMode === 'transitional'
                ? []
                : [{ action: 'sudo', hook: 'sudo' }])) as NonNullable<
              JstackRoutePackage['must_stop']
            >['actions'],
            content_digest: sha256Text(mustStopText),
          },
        }
      : {}),
    archive_gate: overrides.archiveGate ?? 'archive requires all stage evidence',
    sources: sourceEntries.map(([path, content]) => ({
      path,
      sha256: sha256Text(content),
      bytes: Buffer.byteLength(content),
    })),
  }
  return {
    ...routePackage,
    content_digest: routePackageDigest({
      ...routePackage,
      content_digest: '',
    } as unknown as JstackRoutePackage),
  } as unknown as JstackRoutePackage
}

export function fixtureRoutePlan(routeSize: RouteSize, ticketCount: number): JstackRoutePlan {
  const ticketSize = routeSize === 'XS' || routeSize === 'S' ? routeSize : 'S'
  const tickets = Array.from({ length: ticketCount }, (_, index) => ({
    key: `ticket-${index + 1}`,
    ticket_id: `JT-TEST-${index + 1}`,
    title: `ticket ${index + 1}`,
    size: ticketSize,
    depends_on: index === 0 ? [] : [`ticket-${index}`],
    scope_paths: ['src'],
    acceptance: ['tests pass'],
  }))
  return {
    schema_version: '1.0',
    route_size: routeSize,
    summary: 'fixture route plan',
    tickets,
  } as unknown as JstackRoutePlan
}
