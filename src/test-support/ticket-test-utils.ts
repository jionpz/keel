import type { PoolClient } from 'pg'
import { expect } from 'vitest'
import type { ManagedTicketStageInput, ManagedTicketStageName } from '../contracts/managed.js'
import {
  MANAGED_MIN_VERIFY_REPORTS_BY_SIZE,
  ticketPackageDigest,
} from '../control/managed/ticket-protocol.js'
import type { ToolPolicyDocument } from '../execution/tool-policy.js'
import type { JstackTicketPackage } from '../generated/managed.js'
import { sha256CanonicalJson, sha256Text } from '../shared/canonical-json.js'

/** 存量 JStack 3.1.0 导出形态的固定来源提交（仅作向后兼容夹具使用，非运行时硬锁）。 */
export const FIXTURE_LEGACY_SOURCE_COMMIT = '9e750ebdaf65b86b2b92ace4d25ba45b7c0cbb40'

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

export const TICKET_PROVIDERS = [
  {
    stage: 'execute',
    provider: 'flow:execute',
    provider_path: 'src/flow/skills/execute/SKILL.md',
  },
  {
    stage: 'verify',
    provider: 'flow:verify',
    provider_path: 'src/flow/skills/verify/SKILL.md',
  },
  {
    stage: 'review',
    provider: 'flow:review',
    provider_path: 'src/flow/skills/review/SKILL.md',
  },
  {
    stage: 'land',
    provider: 'flow:land',
    provider_path: 'src/flow/skills/land/SKILL.md',
  },
] as const

export function fixtureToolPolicy(): ToolPolicyDocument {
  const policy = {
    protocol_version: '1.0' as const,
    source_commit: FIXTURE_LEGACY_SOURCE_COMMIT,
    stages: {
      size: 'router',
      clarify: 'analyst',
      plan: 'planner',
      investigate: 'investigator',
      execute: 'developer',
      verify: 'verifier',
      review: 'reviewer',
      land: 'releaser',
      archive: 'archivist',
    },
    profiles: {
      router: {
        role: 'router',
        capabilities: ['read', 'grep', 'find', 'ls'],
        optional_capabilities: [],
      },
      analyst: {
        role: 'analyst',
        capabilities: ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash', 'delegate'],
        optional_capabilities: ['web_search', 'web_fetch'],
      },
      planner: {
        role: 'planner',
        capabilities: ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash', 'delegate'],
        optional_capabilities: ['web_search', 'web_fetch'],
      },
      developer: {
        role: 'developer',
        capabilities: ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash', 'delegate'],
        optional_capabilities: [],
      },
      verifier: {
        role: 'verifier',
        capabilities: ['read', 'grep', 'find', 'ls', 'bash'],
        optional_capabilities: [],
      },
      reviewer: {
        role: 'reviewer',
        capabilities: ['read', 'grep', 'find', 'ls', 'bash', 'delegate'],
        optional_capabilities: [],
      },
      releaser: {
        role: 'releaser',
        capabilities: ['read', 'grep', 'find', 'ls', 'bash'],
        optional_capabilities: [],
      },
      archivist: {
        role: 'archivist',
        capabilities: ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash'],
        optional_capabilities: [],
      },
      investigator: {
        role: 'investigator',
        capabilities: ['read', 'grep', 'find', 'ls', 'bash'],
        optional_capabilities: ['web_search', 'web_fetch'],
      },
      tianwen: {
        role: 'tianwen',
        capabilities: ['read', 'grep', 'find', 'ls'],
        optional_capabilities: ['web_search', 'web_fetch'],
      },
    },
    harnesses: {
      pi: {
        read: { native: ['read'] },
        grep: { native: ['grep'], fallback: 'bash' },
        find: { native: ['find'], fallback: 'bash' },
        ls: { native: ['ls'], fallback: 'bash' },
        edit: { native: ['edit'] },
        write: { native: ['write'] },
        bash: { native: ['bash'] },
        delegate: { native: ['Agent'], extension: true },
        web_search: { native: ['web_search'], extension: true },
        web_fetch: { native: ['fetch_content'], extension: true },
      },
      'claude-code': {
        read: { native: ['Read'] },
        grep: { native: ['Grep'], fallback: 'Bash' },
        find: { native: ['Glob'], fallback: 'Bash' },
        ls: { native: ['LS'], fallback: 'Bash' },
        edit: { native: ['Edit'] },
        write: { native: ['Write'] },
        bash: { native: ['Bash'] },
        delegate: { native: ['Task', 'Agent'] },
        web_search: { native: ['WebSearch'] },
        web_fetch: { native: ['WebFetch'] },
      },
    },
  }
  return {
    ...policy,
    content_digest: sha256CanonicalJson(policy),
  } as ToolPolicyDocument
}

export function fixtureAutonomousObligations(
  stages: JstackTicketPackage['stages'],
  completionTarget: 'branch_ready' | 'pr_ready' | 'merged',
): NonNullable<JstackTicketPackage['obligations']> {
  const byStage = new Map(stages.map((s) => [s.stage, s]))
  const exec = byStage.get('execute')
  const verify = byStage.get('verify')
  const review = byStage.get('review')
  const land = byStage.get('land')
  if (!exec || !verify || !review || !land) throw new Error('missing fixture stages')
  return {
    recommended_order: ['execute', 'verify', 'review', 'land'],
    author_turn: {
      stage: 'execute',
      provider: exec.provider,
      tool_profile: exec.tool_profile ?? 'developer',
      composable_capabilities: ['investigate', 'implement', 'self_test', 'self_repair'],
      settlement: 'clean_worktree_commit_in_scope',
      receipt_policy: 'optional_on_clean_commit',
    },
    independent_gates: [
      {
        stage: 'verify',
        after: ['execute'],
        provider: verify.provider,
        tool_profile: verify.tool_profile ?? 'verifier',
        gate: verify.gate,
        fresh_context: true,
        author_self_report_excluded: true,
        allow_deterministic_project_contract: true,
        required_reports_by_size: { ...MANAGED_MIN_VERIFY_REPORTS_BY_SIZE },
      },
      {
        stage: 'review',
        after: ['execute'],
        provider: review.provider,
        tool_profile: review.tool_profile ?? 'reviewer',
        gate: review.gate,
        fresh_context: true,
        author_self_report_excluded: true,
        parallel_with: ['verify'],
      },
    ],
    delivery_settlement: {
      stage: 'land',
      after: ['verify', 'review'],
      provider: land.provider,
      tool_profile: land.tool_profile ?? 'releaser',
      mode: 'deterministic_control',
      completion_target: completionTarget,
    },
  }
}

export function fixtureTicketPackage(
  overrides: {
    ticketId?: string
    ticketTitle?: string
    ticketDescription?: string
    routeSize?: JstackTicketPackage['route']['size']
    completionTarget?: 'branch_ready' | 'pr_ready' | 'merged'
    mustStopActions?: NonNullable<JstackTicketPackage['must_stop']>['actions']
    execute?: string
    verify?: string
    review?: string
    land?: string
  } = {},
): JstackTicketPackage {
  const mustStopText = '# must stop\n'
  const instructions = {
    route: '# route\n',
    stages: '# stages\n',
    must_stop: mustStopText,
  }
  const stageText: Record<string, string> = {
    execute: overrides.execute ?? 'execute instructions\n',
    verify: overrides.verify ?? 'verify instructions\n',
    review: overrides.review ?? 'review instructions\n',
    land: overrides.land ?? 'land instructions\n',
  }
  const providers = TICKET_PROVIDERS
  const profileMap: Readonly<Record<ManagedTicketStageName, string>> = {
    execute: 'developer',
    verify: 'verifier',
    review: 'reviewer',
    land: 'releaser',
  }
  const stages = providers.map((provider) => {
    return {
      stage: provider.stage,
      provider: provider.provider,
      provider_path: provider.provider_path,
      gate: `${provider.stage} gate`,
      tool_profile: profileMap[provider.stage],
      instructions: stageText[provider.stage] ?? '',
      content_digest: sha256Text(stageText[provider.stage] ?? ''),
    }
  }) as JstackTicketPackage['stages']
  const sourceEntries: Array<[string, string]> = [
    ['src/flow/skills/route/SKILL.md', instructions.route],
    ['src/flow/skills/route/stages.md', instructions.stages],
    ['src/flow/skills/route/tool-policy.json', JSON.stringify(fixtureToolPolicy())],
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
  const completionTarget = overrides.completionTarget ?? ('pr_ready' as const)
  const ticketPackage = {
    protocol_version: '2.0',
    execution_model: 'autonomous_cycle' as const,
    obligations: fixtureAutonomousObligations(stages, completionTarget),
    workflow_id: 'jstack' as const,
    mode: 'ticket' as const,
    source_commit: FIXTURE_LEGACY_SOURCE_COMMIT,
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
      content: mustStopText,
      actions: overrides.mustStopActions ?? [{ action: 'sudo', hook: 'sudo' }],
      content_digest: sha256Text(mustStopText),
    },
    completion_target: completionTarget,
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
