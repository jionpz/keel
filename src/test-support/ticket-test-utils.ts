import { readFileSync } from 'node:fs'
import type { PoolClient } from 'pg'
import { expect } from 'vitest'
import type { ManagedTicketStageInput, ManagedTicketStageName } from '../contracts/managed.js'
import { ticketPackageDigest } from '../control/managed/ticket-protocol.js'
import type { StageNeed, ToolPolicyDocument } from '../execution/tool-policy.js'
import type { JstackTicketPackage } from '../generated/managed.js'
import { sha256CanonicalJson, sha256Text } from '../shared/canonical-json.js'

export type PackageCapabilityMode = 'legacy' | 'transitional' | 'needs-only'

export const DEFAULT_STAGE_NEEDS: Readonly<Record<ManagedTicketStageName, readonly StageNeed[]>> = {
  execute: ['read', 'edit', 'shell'],
  verify: ['read', 'shell'],
  review: ['read', 'shell'],
  land: ['read', 'shell', 'network'],
}

export async function waitForTicketLockWaiter(locker: PoolClient): Promise<void> {
  await expect
    .poll(
      async () => {
        await locker.query('SELECT pg_stat_clear_snapshot()')
        const result = await locker.query(
          `SELECT pid FROM pg_stat_activity
           WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))
             AND query LIKE '%managed_ticket_task%FOR UPDATE%'`,
        )
        return result.rowCount
      },
      { timeout: 5000 },
    )
    .toBe(1)
}

interface RawToolPolicy {
  readonly protocol_version: '1.0'
  readonly stages: Readonly<Record<string, string>>
  readonly profiles: Readonly<Record<string, unknown>>
  readonly harnesses: Readonly<Record<string, unknown>>
}

export const TICKET_PROVIDERS = [
  {
    stage: 'execute',
    provider: 'flow:execute',
    provider_path: 'src/flow/skills/execute/SKILL.md',
  },
  {
    stage: 'verify',
    provider: 'pstack:principle-prove-it-works',
    provider_path: 'plugins/pstack/skills/principle-prove-it-works/SKILL.md',
  },
  {
    stage: 'review',
    provider: 'flow:review',
    provider_path: 'src/flow/skills/review/SKILL.md',
  },
  {
    stage: 'land',
    provider: 'pstack:poteto-mode/playbooks/opening-a-pr.md',
    provider_path: 'plugins/pstack/skills/poteto-mode/playbooks/opening-a-pr.md',
  },
] as const

export function fixtureToolPolicy(): ToolPolicyDocument {
  const raw = JSON.parse(
    readFileSync(new URL('../../config/jstack-tools.json', import.meta.url), 'utf8'),
  ) as RawToolPolicy
  const policy = {
    protocol_version: '1.0' as const,
    source_commit: 'fixture',
    stages: raw.stages,
    profiles: raw.profiles,
    harnesses: raw.harnesses,
  }
  return {
    ...policy,
    content_digest: sha256CanonicalJson(policy),
  } as ToolPolicyDocument
}

export function fixtureTicketPackage(
  overrides: {
    ticketId?: string
    ticketTitle?: string
    ticketDescription?: string
    routeSize?: JstackTicketPackage['route']['size']
    completionTarget?: 'branch_ready' | 'pr_ready' | 'merged'
    independentVerify?: boolean
    capabilityMode?: PackageCapabilityMode
    includeMustStop?: boolean
    includeMustStopSource?: boolean
    mustStopActions?: NonNullable<JstackTicketPackage['must_stop']>['actions']
    stageNeeds?: Partial<Readonly<Record<ManagedTicketStageName, readonly StageNeed[]>>>
    execute?: string
    verify?: string
    review?: string
    land?: string
  } = {},
): JstackTicketPackage {
  const capabilityMode = overrides.capabilityMode ?? 'legacy'
  const includeMustStop = overrides.includeMustStop ?? capabilityMode !== 'needs-only'
  const includeMustStopSource =
    overrides.includeMustStopSource ?? (includeMustStop && capabilityMode === 'legacy')
  const mustStopText = '# must stop\n'
  const instructions = {
    route: '# route\n',
    stages: '# stages\n',
    ...(includeMustStop ? { must_stop: mustStopText } : {}),
  }
  const stageText: Record<string, string> = {
    execute: overrides.execute ?? 'execute instructions\n',
    verify: overrides.verify ?? 'verify instructions\n',
    review: overrides.review ?? 'review instructions\n',
    land: overrides.land ?? 'land instructions\n',
  }
  const providers = TICKET_PROVIDERS.map((provider) =>
    provider.stage === 'verify' && overrides.independentVerify
      ? {
          stage: provider.stage,
          provider: 'flow:verify',
          provider_path: 'src/flow/skills/verify/SKILL.md',
        }
      : provider,
  )
  const profileMap: Readonly<Record<ManagedTicketStageName, string>> = {
    execute: 'developer',
    verify: 'verifier',
    review: 'reviewer',
    land: 'releaser',
  }
  const stages = providers.map((provider) => {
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
  }) as JstackTicketPackage['stages']
  const sourceEntries: Array<[string, string]> = [
    ['src/flow/skills/route/SKILL.md', instructions.route],
    ['src/flow/skills/route/stages.md', instructions.stages],
    ...(includeMustStopSource
      ? ([['src/flow/skills/route/must-stop.md', mustStopText]] as Array<[string, string]>)
      : []),
    ...providers.map((provider): [string, string] => [
      provider.provider_path,
      stageText[provider.stage] ?? '',
    ]),
  ]
  const sources = sourceEntries.map(([path, content]) => ({
    path,
    sha256: sha256Text(content),
    bytes: Buffer.byteLength(content),
  }))
  const ticketPackage = {
    protocol_version: '1.0' as const,
    workflow_id: 'jstack' as const,
    mode: 'ticket' as const,
    source_commit: 'fixture',
    ticket: {
      id: overrides.ticketId ?? 'JT-TEST',
      title: overrides.ticketTitle ?? 'fixture ticket',
      ...(overrides.ticketDescription === undefined
        ? {}
        : { description: overrides.ticketDescription }),
    },
    route: {
      size: overrides.routeSize ?? 'S',
      stages: ['execute', 'verify', 'review', 'land'] as JstackTicketPackage['route']['stages'],
    },
    stages,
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
              JstackTicketPackage['must_stop']
            >['actions'],
            content_digest: sha256Text(mustStopText),
          },
        }
      : {}),
    completion_target: overrides.completionTarget ?? ('pr_ready' as const),
    sources,
  }
  const digest = ticketPackageDigest({
    ...ticketPackage,
    content_digest: '',
  } as unknown as JstackTicketPackage)
  return {
    ...ticketPackage,
    content_digest: digest,
  } as unknown as JstackTicketPackage
}

/** 一次阶段执行的最小入参：固定包、空上下文、只放行 read。 */
export function fixtureStageInput(stage: ManagedTicketStageName): ManagedTicketStageInput {
  const ticketPackage = fixtureTicketPackage()
  const definition = ticketPackage.stages.find((entry) => entry.stage === stage)
  if (definition === undefined) throw new Error(`fixture 缺 ${stage} 阶段`)
  return {
    attempt_id: 'a',
    task_id: 't',
    repo_id: 'r',
    stage,
    context: {
      context_id: 'fixture',
      recipe_id: 'fixture',
      recipe_version: '1.0',
      sections: [],
      total_tokens: 0,
      dropped: [],
    },
    workspace_path: '/tmp/workspace',
    package: ticketPackage,
    stage_definition: definition,
    tool_plan: {
      harness: 'pi',
      stage,
      role: 'developer',
      profile: 'developer',
      native_tools: ['read'],
      degradations: [],
      missing_optional: [],
    },
    baseline_commit: 'a'.repeat(40),
    input_commit: 'a'.repeat(40),
    rework_notes: [],
    human_decisions: [],
  }
}
