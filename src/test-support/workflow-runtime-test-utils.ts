import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { ManagedTicketStageRunner, ManagedWorkflowTickResult } from '../contracts/managed.js'
import { ZERO_USAGE } from '../contracts/types.js'
import { extractStageObligationSnapshot } from '../control/managed/requirement-obligations.js'
import type { ManagedTicketWorker } from '../control/managed/ticket-runtime.js'
import { diffDigest } from '../control/managed/ticket-workspace.js'
import {
  commitManagedWorkflowPlan,
  createManagedWorkflow,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from '../control/managed/workflow-runtime.js'
import { asOwner, asRole } from '../fact/db.js'
import type { DelegationPolicyVersion, JstackRoutePlan } from '../generated/managed.js'
import { sha256Text } from '../shared/canonical-json.js'
import { fixtureRoutePackage } from './route-test-utils.js'

export const run = promisify(execFile)

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await run('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
  })
  return result.stdout.trim()
}

export async function head(cwd: string): Promise<string> {
  return git(cwd, 'rev-parse', 'HEAD')
}

export async function commitFile(cwd: string, path: string, body: string): Promise<string> {
  await mkdir(dirname(join(cwd, path)), { recursive: true })
  await writeFile(join(cwd, path), body)
  await git(cwd, 'add', path)
  await git(cwd, 'commit', '-m', `update ${path}`)
  return head(cwd)
}

export function success(
  stage: 'execute' | 'verify' | 'review' | 'land',
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schema_version: '1.0',
    stage,
    status: 'completed',
    summary: `${stage} completed`,
    ...extra,
  }
}

export const workerTools = [
  'read',
  'grep',
  'find',
  'ls',
  'edit',
  'write',
  'bash',
  'Agent',
  'web_search',
  'fetch_content',
]

export function workerWith(
  handler: (input: Parameters<ManagedTicketStageRunner>[0]) => Promise<Record<string, unknown>>,
): ManagedTicketWorker {
  return {
    harness: 'pi',
    toolInventory: workerTools,
    run: async (input) => ({
      ok: true,
      value: {
        output: (await handler(input)) as never,
        usage: ZERO_USAGE,
      },
    }),
  }
}

export function happyWorker(reworkRound = 0): ManagedTicketWorker {
  return obligationVerifyingWorker(stageWorker(reworkRound))
}

export function stageWorker(reworkRound = 0): ManagedTicketWorker {
  return workerWith(async (input) => {
    if (input.stage === 'execute') {
      const safe = input.package.ticket.id.replace(/[^A-Za-z0-9._-]/g, '-')
      const suffix = reworkRound === 0 ? '' : `-rework-${reworkRound}`
      const commit = await commitFile(
        input.workspace_path,
        `src/${safe}${suffix}.txt`,
        `${safe}${suffix}\n`,
      )
      return success('execute', { commit, worktree_head: commit })
    }
    const current = await head(input.workspace_path)
    if (input.stage === 'verify') {
      return success('verify', {
        worktree_head: current,
        checks: [
          {
            command: 'git status --porcelain',
            exit_code: 0,
            passed: true,
            output_digest: sha256Text('clean'),
            output_excerpt: 'clean',
          },
        ],
      })
    }
    if (input.stage === 'review') {
      const digest = await diffDigest(input.workspace_path, input.baseline_commit, current)
      if (!digest.ok) throw new Error(digest.error.detail)
      return success('review', {
        review: {
          reviewed_commit: current,
          diff_digest: digest.value,
          findings: [],
        },
      })
    }
    const branch = await git(input.workspace_path, 'rev-parse', '--abbrev-ref', 'HEAD')
    return success('land', {
      land: {
        branch,
        commit: current,
        action_intent: {
          kind: 'push_and_pr',
          remote: 'origin',
          pr_title: `workflow ${input.package.ticket.id}`,
          pr_body: 'workflow fixture',
        },
      },
      requested_action: {
        action: 'push fixture branch to origin and open a pull request',
        reason: 'provider still describes the pr_ready handoff',
      },
    })
  })
}

export function obligationVerifyingWorker(
  base: ManagedTicketWorker,
  checkCommand = 'git status --porcelain',
): ManagedTicketWorker {
  return {
    ...base,
    run: async (input) => {
      const res = await base.run(input)
      if (!res.ok) return res
      if (input.stage !== 'verify' && input.stage !== 'review') return res
      const snap = extractStageObligationSnapshot(input.context)
      if (snap.obligations.length === 0) return res
      const out = res.value.output as unknown as Record<string, unknown>
      if (out.obligation_verifications !== undefined) return res
      return {
        ...res,
        value: {
          ...res.value,
          output: {
            ...out,
            obligation_verifications: snap.obligations.map((o) =>
              input.stage === 'verify'
                ? {
                    obligation_id: o.obligation_id,
                    status: 'satisfied',
                    basis: `verified obligation ${o.obligation_id} at stage check`,
                    check_commands: [checkCommand],
                  }
                : {
                    obligation_id: o.obligation_id,
                    status: 'satisfied',
                    basis: `reviewed obligation ${o.obligation_id} against diff`,
                  },
            ),
          } as never,
        },
      }
    },
  }
}

export interface SeededWorkflow {
  readonly workflowId: string
  readonly repoId: string
  readonly repo: string
  readonly worktreeRoot: string
}

export function fixtureDeliveryPolicy(repoId: string): DelegationPolicyVersion {
  const at = new Date().toISOString()
  return {
    schema_version: '1.0',
    id: randomUUID(),
    policy_id: 'fixture-delivery',
    version: 1,
    project_id: repoId,
    approved_by_owner: 'owner',
    approved_at: at,
    valid_from: at,
    created_at: at,
    rules: [
      {
        id: 'push-pr',
        decision_kinds: ['approval'],
        actions: ['push_and_pr'],
        resource_selectors: ['*'],
        environments: ['production'],
        reversibility: 'reversible',
        impact_limits: {
          environments: ['production'],
          reversibilities: ['reversible'],
          max_affected_resources: 8,
        },
        budget_limits: {},
        required_evidence: [],
        required_checks: ['test'],
        mode: 'delegated',
      },
    ],
  }
}

export async function seedWorkflow(
  plan: JstackRoutePlan,
  options: {
    readonly completionTarget?: 'branch_ready' | 'pr_ready' | 'merged'
    readonly externalIssue?: string
    readonly importPlan?: boolean
  } = {},
): Promise<SeededWorkflow> {
  const base = await mkdtemp(join(tmpdir(), 'keel-workflow-'))
  const repo = join(base, 'repo')
  const worktreeRoot = join(base, 'worktrees')
  await run('git', ['init', '-b', 'main', repo])
  await git(repo, 'config', 'user.name', 'Keel Test')
  await git(repo, 'config', 'user.email', 'keel@example.test')
  await mkdir(join(repo, 'src'), { recursive: true })
  await writeFile(join(repo, 'src', 'README.md'), '# fixture\n')
  await git(repo, 'add', '-A')
  await git(repo, 'commit', '-m', 'initial')
  const repoId = randomUUID()
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(id,provider,remote_url,default_branch,local_path)
       VALUES($1,'local',$2,'main',$3)`,
      [repoId, `file://${repo}`, repo],
    ),
  )
  const routePackagePath = join(base, 'route-package.json')
  await writeFile(
    routePackagePath,
    JSON.stringify(
      fixtureRoutePackage(
        options.completionTarget === undefined
          ? {}
          : { completionTarget: options.completionTarget },
      ),
    ),
  )
  const created = await createManagedWorkflow(
    repoId,
    routePackagePath,
    options.importPlan === false ? '[Epic] deliver fixture' : 'deliver fixture',
    {
      scopePaths: ['src'],
      worktreeRoot,
      ...(options.externalIssue === undefined ? {} : { externalIssue: options.externalIssue }),
    },
  )
  if (!created.ok) throw new Error(created.error.detail)
  if (options.importPlan !== false) {
    const committed = await commitManagedWorkflowPlan(created.value, plan)
    if (!committed.ok) throw new Error(committed.error.detail)
  }
  return { workflowId: created.value, repoId, repo, worktreeRoot }
}

export async function tickUntil(
  workflowId: string,
  worker: ManagedWorkflowWorker,
  predicate: (result: ManagedWorkflowTickResult) => boolean,
  maxTicks = 40,
  options: { readonly now?: string } = {},
): Promise<ManagedWorkflowTickResult[]> {
  const results: ManagedWorkflowTickResult[] = []
  for (let index = 0; index < maxTicks; index += 1) {
    const ticked = await tickManagedWorkflow(worker, workflowId, options)
    if (!ticked.ok) throw new Error(ticked.error.detail)
    if (ticked.value === null) break
    results.push(ticked.value)
    if (predicate(ticked.value)) break
  }
  return results
}

export async function nodeRow(
  workflowId: string,
  nodeKey: string,
): Promise<{
  id: string
  status: string
  ticket_task_id: string
  scope_paths: string[]
  acceptance: string[]
}> {
  const row = await asRole('keel_control', (c) =>
    c.query(
      `SELECT id,status,ticket_task_id,scope_paths,acceptance
       FROM managed_workflow_node WHERE workflow_id=$1 AND node_key=$2`,
      [workflowId, nodeKey],
    ),
  )
  return row.rows[0] as never
}

export async function seedRemoteMirrorFixture(
  tempRoots: string[],
  stubEnv: (name: string, value: string) => void,
  options: { readonly attachLocalPath?: boolean } = {},
) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'keel-wf-mirror-')))
  tempRoots.push(base)
  const keelHome = join(base, 'keel-home')
  await mkdir(keelHome, { recursive: true })
  stubEnv('KEEL_HOME', keelHome)

  const originBare = join(base, 'origin.git')
  const seed1 = join(base, 'seed1')
  const seed2 = join(base, 'seed2')
  const localRepo = join(base, 'repo')
  const worktreeRoot = join(base, 'worktrees')

  await run('git', ['init', '--bare', '-b', 'main', originBare])
  await run('git', ['clone', originBare, seed1])
  await git(seed1, 'config', 'user.name', 'Keel Test')
  await git(seed1, 'config', 'user.email', 'keel@example.test')
  await git(seed1, 'config', 'commit.gpgsign', 'false')
  const c1 = await commitFile(seed1, 'src/README.md', '# c1\n')
  await git(seed1, 'push', 'origin', 'main')

  await run('git', ['clone', originBare, localRepo])
  await git(localRepo, 'config', 'user.name', 'Keel Test')
  await git(localRepo, 'config', 'user.email', 'keel@example.test')
  await git(localRepo, 'config', 'commit.gpgsign', 'false')
  await git(localRepo, 'checkout', '-b', 'feature/wip')
  await commitFile(localRepo, 'src/LOCAL_ONLY.md', 'wip\n')
  await writeFile(join(localRepo, 'dirty.txt'), 'uncommitted wip\n')

  await run('git', ['clone', originBare, seed2])
  await git(seed2, 'config', 'user.name', 'Keel Test')
  await git(seed2, 'config', 'user.email', 'keel@example.test')
  await git(seed2, 'config', 'commit.gpgsign', 'false')
  const c2 = await commitFile(seed2, 'src/NEW.md', 'remote c2\n')
  await git(seed2, 'push', 'origin', 'main')

  const repoId = randomUUID()
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(id,provider,remote_url,default_branch,local_path)
         VALUES($1,'local',$2,'main',$3)`,
      [repoId, `file://${originBare}`, options.attachLocalPath === false ? null : localRepo],
    ),
  )

  const routePackagePath = join(base, 'route-package.json')
  await writeFile(
    routePackagePath,
    JSON.stringify(fixtureRoutePackage({ completionTarget: 'branch_ready' })),
  )

  return { base, keelHome, originBare, localRepo, worktreeRoot, routePackagePath, repoId, c1, c2 }
}
