import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { ManagedTicketStageRunner } from '../contracts/managed.js'
import { ZERO_USAGE } from '../contracts/types.js'
import { stageGateDigest, validateTicketPackage } from '../control/managed/ticket-protocol.js'
import {
  createManagedTicketTask,
  type ManagedTicketWorker,
} from '../control/managed/ticket-runtime.js'
import { claimManagedTicketTask } from '../control/managed/ticket-store.js'
import { diffDigest } from '../control/managed/ticket-workspace.js'
import { asOwner, asRole } from '../fact/db.js'
import type { ManagedTicketStageResult, RepoVerificationContract } from '../generated/managed.js'
import { sha256CanonicalJson, sha256Text } from '../shared/canonical-json.js'
import { fixtureTicketPackage } from './ticket-test-utils.js'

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

export async function commitFile(cwd: string, name: string, body: string): Promise<string> {
  await writeFile(join(cwd, name), body)
  await git(cwd, 'add', name)
  await git(cwd, 'commit', '-m', `update ${name}`)
  return head(cwd)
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
  handler: (input: Parameters<ManagedTicketStageRunner>[0]) => Promise<ManagedTicketStageResult>,
): ManagedTicketWorker {
  return {
    harness: 'pi',
    toolInventory: workerTools,
    run: async (input) => ({
      ok: true,
      value: { output: await handler(input), usage: ZERO_USAGE },
    }),
  }
}

export function success(
  stage: ManagedTicketStageResult['stage'],
  extra: Partial<ManagedTicketStageResult> = {},
): ManagedTicketStageResult {
  return {
    schema_version: '1.0',
    stage,
    status: 'completed',
    summary: `${stage} completed`,
    ...extra,
  }
}

export async function seed(
  options: {
    readonly contract?: RepoVerificationContract
    readonly files?: Readonly<Record<string, string>>
    readonly ticketPackage?: ReturnType<typeof fixtureTicketPackage>
  } = {},
): Promise<{
  repoId: string
  root: string
  base: string
  packagePath: string
  taskId: string
}> {
  const base = await mkdtemp(join(tmpdir(), 'keel-ticket-'))
  const root = join(base, 'repo')
  await run('git', ['init', '-b', 'main', root])
  await git(root, 'config', 'user.name', 'Keel Test')
  await git(root, 'config', 'user.email', 'keel@example.test')
  await writeFile(join(root, 'README.md'), '# fixture\n')
  for (const [path, body] of Object.entries(options.files ?? {})) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), body)
  }
  await git(root, 'add', '-A')
  await git(root, 'commit', '-m', 'initial')
  await git(root, 'checkout', '-b', 'ai/ticket-test')
  const repoId = randomUUID()
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(id,provider,remote_url,default_branch,local_path,verification_contract)
       VALUES($1,'local',$2,'main',$3,$4::jsonb)`,
      [repoId, `file://${root}`, root, JSON.stringify(options.contract ?? null)],
    ),
  )
  const packagePath = join(base, 'ticket-package.json')
  await writeFile(packagePath, JSON.stringify(options.ticketPackage ?? fixtureTicketPackage()))
  const created = await createManagedTicketTask(repoId, packagePath, root)
  if (!created.ok) throw new Error(created.error.detail)
  return { repoId, root, base, packagePath, taskId: created.value }
}

export async function simulatePreflightPause(
  taskId: string,
  code: 'WORKSPACE_ERROR' | 'WORKTREE_DRIFT',
  detail: string,
): Promise<number> {
  const preflight = await claimManagedTicketTask(new Date().toISOString(), taskId)
  if (preflight === null) throw new Error('expected ticket preflight claim')
  await asOwner(async (c) => {
    await c.query(
      `UPDATE managed_ticket_task SET status='PAUSED',last_error=$2,
         lease_token=NULL,lease_until=NULL,updated_at=now() WHERE id=$1`,
      [taskId, `${code}: ${detail}`],
    )
    await c.query(
      `INSERT INTO managed_ticket_event(task_id,type,payload)
       VALUES($1,'ManagedTicketPaused',$2::jsonb)`,
      [taskId, JSON.stringify({ code, detail })],
    )
    await c.query(
      `UPDATE managed_ticket_task SET status='READY',last_error=NULL,
         lease_token=NULL,lease_until=NULL,updated_at=now() WHERE id=$1`,
      [taskId],
    )
  })
  return preflight.attempt
}

export function happyWorker(root: string): ManagedTicketWorker {
  return workerWith(async (input) => {
    if (input.stage === 'execute') {
      const commit = await commitFile(root, 'feature.txt', 'implemented\n')
      return success('execute', { commit, worktree_head: commit })
    }
    const current = await head(root)
    if (input.stage === 'verify') {
      return success('verify', {
        worktree_head: current,
        checks: [
          {
            command: 'git status --porcelain',
            exit_code: 0,
            passed: true,
            output_digest: '0'.repeat(64),
            output_excerpt: 'clean',
          },
        ],
      })
    }
    if (input.stage === 'review') {
      const digest = await diffDigest(root, input.baseline_commit, current)
      if (!digest.ok) throw new Error(digest.error.detail)
      return success('review', {
        review: {
          reviewed_commit: current,
          diff_digest: digest.value,
          findings: [
            {
              id: 'f-1',
              severity: 'low',
              summary: 'fixture finding',
              disposition: 'dismissed',
              reason: 'fixture is intentional',
            },
          ],
        },
      })
    }
    return success('land', {
      land: {
        branch: 'ai/ticket-test',
        commit: current,
        action_intent: {
          kind: 'push_and_pr',
          remote: 'origin',
          pr_title: 'fixture ticket',
          pr_body: 'fixture body',
        },
      },
    })
  })
}

export async function bindWorkflowIssue(
  repoId: string,
  taskId: string,
  externalIssue: string,
  scopePaths: readonly string[] = ['*'],
  workflowSize?: 'L' | 'XL',
  workflowScopePaths: readonly string[] = scopePaths,
  acceptance: readonly string[] = ['fixture'],
  options?: {
    readonly completionTarget?: 'branch_ready' | 'pr_ready' | 'merged'
    readonly nodeExternalIssue?: string | null
  },
): Promise<void> {
  const workflowId = randomUUID()
  const nodeId = randomUUID()
  await asOwner(async (c) => {
    const task = (
      await c.query<{
        package_digest: string
        baseline_commit: string
        worktree_path: string
        ticket_id: string
        ticket_title: string
      }>(
        `SELECT package_digest,baseline_commit,worktree_path,ticket_id,ticket_title
         FROM managed_ticket_task WHERE id=$1`,
        [taskId],
      )
    ).rows[0]
    if (task === undefined) throw new Error('fixture ticket task 不存在')
    await c.query(`UPDATE repo SET remote_url='https://github.com/jionpz/keel.git' WHERE id=$1`, [
      repoId,
    ])
    await c.query(
      `INSERT INTO managed_workflow(
        id,repo_id,package_digest,repo_config_digest,baseline_commit,worktree_root,
        request,scope_paths,external_issue,completion_target,status,current_graph_version
      ) VALUES($1,$2,$3,$4,$5,$6,'fixture workflow',$8::jsonb,$7,$9,'READY',1)`,
      [
        workflowId,
        repoId,
        task.package_digest,
        'a'.repeat(64),
        task.baseline_commit,
        task.worktree_path,
        externalIssue,
        JSON.stringify(workflowScopePaths),
        options?.completionTarget ?? 'pr_ready',
      ],
    )
    await c.query(
      `INSERT INTO managed_workflow_graph(workflow_id,version,plan_digest,plan)
       VALUES($1,1,$2,$3::jsonb)`,
      [workflowId, 'b'.repeat(64), JSON.stringify({ route_size: workflowSize })],
    )
    await c.query(
      `INSERT INTO managed_workflow_node(
        id,workflow_id,graph_version,node_key,ticket_id,external_issue,ticket_title,
        ticket_size,depends_on,scope_paths,acceptance,status,ticket_task_id
      ) VALUES($1,$2,1,'ticket',$3,$8,$4,'S','[]'::jsonb,$6::jsonb,
        $7::jsonb,'RUNNING',$5)`,
      [
        nodeId,
        workflowId,
        task.ticket_id,
        task.ticket_title,
        taskId,
        JSON.stringify(scopePaths),
        JSON.stringify(acceptance),
        options?.nodeExternalIssue ?? null,
      ],
    )
  })
}

export async function seedPendingReverify(root: string, taskId: string) {
  const worktreePath = await realpath(root)
  const branch = await git(root, 'rev-parse', '--abbrev-ref', 'HEAD')
  const commit = await head(root)
  await asRole('keel_control', async (c) => {
    const task = (
      await c.query<{ package_digest: string; baseline_commit: string; attempts: number }>(
        'SELECT package_digest, baseline_commit, attempts FROM managed_ticket_task WHERE id=$1',
        [taskId],
      )
    ).rows[0]
    if (task === undefined) throw new Error('missing task for reverify fixture')
    const pkgRow = (
      await c.query<{ body: unknown }>('SELECT body FROM managed_package WHERE digest=$1', [
        task.package_digest,
      ])
    ).rows[0]
    const parsedPkg = validateTicketPackage(pkgRow?.body)
    if (!parsedPkg.ok) throw new Error(parsedPkg.error.detail)
    const verifyDef = parsedPkg.value.package.stages.find((s) => s.stage === 'verify')
    if (verifyDef === undefined) throw new Error('missing verify stage definition')
    const gate = stageGateDigest(verifyDef)
    const stageId = randomUUID()
    const attempt = Number(task.attempts) + 1
    const res: ManagedTicketStageResult = { ...verifyFailure(), worktree_head: commit }
    const binding = {
      commit,
      packageDigest: task.package_digest,
      workspace: sha256CanonicalJson({
        path: worktreePath,
        branch,
        baseline: task.baseline_commit,
        gate,
      }),
    }
    const evidence = {
      git: {
        baseline_commit: task.baseline_commit,
        input_commit: commit,
        output_commit: commit,
        branch,
        clean: true,
        diff_digest: null,
      },
      checks: res.checks ?? [],
      recovery: {
        binding,
        failure: { kind: 'environment', fingerprint: 'env-flake', evidenceRef: stageId },
        selection: {
          action: 'reverify',
          reason: 'verify_same_commit',
          evidenceRef: stageId,
          budget: 'verification',
        },
      },
    }
    await c.query(
      `INSERT INTO managed_ticket_stage(
         id,task_id,stage,attempt,status,package_digest,baseline_commit,input_commit,
         input_digest,output_commit,output_digest,evidence_digest,result,evidence,usage,
         gate_digest,error,ended_at
       ) VALUES($1,$2,'verify',$3,'FAILED',$4,$5,$6,$7,$6,$8,$9,$10::jsonb,$11::jsonb,$12::jsonb,$13,'VERIFICATION_FAILED',now())`,
      [
        stageId,
        taskId,
        attempt,
        task.package_digest,
        task.baseline_commit,
        commit,
        sha256CanonicalJson({ seeded: true }),
        sha256CanonicalJson(res),
        sha256CanonicalJson(evidence),
        JSON.stringify(res),
        JSON.stringify(evidence),
        JSON.stringify(ZERO_USAGE),
        gate,
      ],
    )
    await c.query(
      `UPDATE managed_ticket_task
       SET attempts=$2, status='READY', current_stage='verify', last_error='VERIFICATION_FAILED'
       WHERE id=$1`,
      [taskId, attempt],
    )
  })
}

export function verifyFailure(): ManagedTicketStageResult {
  return success('verify', {
    checks: [
      {
        command: 'fixture project check',
        exit_code: 1,
        passed: false,
        output_digest: sha256Text('fixture check failure'),
        output_excerpt: 'fixture check failure',
      },
    ],
  })
}
