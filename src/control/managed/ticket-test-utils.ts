import { readFileSync } from 'node:fs'
import type { PoolClient } from 'pg'
import { expect } from 'vitest'
import type { ManagedTicketStageInput, ManagedTicketStageName } from '../../contracts/managed.js'
import type { ToolPolicyDocument } from '../../execution/tool-policy.js'
import type { JstackTicketPackage } from '../../generated/managed.js'
import { sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import { ticketPackageDigest } from './ticket-protocol.js'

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
    readFileSync(new URL('../../../config/jstack-tools.json', import.meta.url), 'utf8'),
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
    independentVerify?: boolean
    execute?: string
    verify?: string
    review?: string
    land?: string
  } = {},
): JstackTicketPackage {
  const instructions = {
    route: '# route\n',
    stages: '# stages\n',
    must_stop: '# must stop\n',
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
  const stages = providers.map((provider) => ({
    stage: provider.stage,
    provider: provider.provider,
    provider_path: provider.provider_path,
    gate: `${provider.stage} gate`,
    tool_profile: {
      execute: 'developer',
      verify: 'verifier',
      review: 'reviewer',
      land: 'releaser',
    }[provider.stage] as string,
    instructions: stageText[provider.stage] ?? '',
    content_digest: sha256Text(stageText[provider.stage] ?? ''),
  })) as JstackTicketPackage['stages']
  const sourceEntries: Array<[string, string]> = [
    ['src/flow/skills/route/SKILL.md', instructions.route],
    ['src/flow/skills/route/stages.md', instructions.stages],
    ['src/flow/skills/route/must-stop.md', instructions.must_stop],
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
    tool_policy: fixtureToolPolicy(),
    must_stop: {
      content: instructions.must_stop,
      actions: [{ action: 'sudo', hook: 'sudo' }] as JstackTicketPackage['must_stop']['actions'],
      content_digest: sha256Text(instructions.must_stop),
    },
    completion_target: 'pr_ready' as const,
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
