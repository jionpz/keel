import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { err, makeError, ok } from '../../contracts/errors.js'
import type { HarnessDescriptor, RunHandle } from '../../contracts/harness-adapter.js'
import { ZERO_USAGE } from '../../contracts/types.js'
import { ClaudeCodeAdapter } from '../../execution/adapters/claude-code.js'
import { createIsolatedTicketWorker } from '../../execution/isolated-ticket-worker.js'
import type { ModelRoutingSettings } from '../../execution/model-routing.js'
import { ticketWorkerFromAdapter } from '../../execution/ticket-stage-runner.js'
import { resolveTianwenReadOnlyNativeTools } from '../../execution/tool-policy.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import type {
  DecisionRequest,
  DelegationPolicyVersion,
  TianwenProposal,
} from '../../generated/managed.js'
import { createStopToken } from '../../ingress/poller.js'
import { fixtureRoutePackage } from '../../test-support/route-test-utils.js'
import { fixtureTicketPackage } from '../../test-support/ticket-test-utils.js'
import { createManagedPoolComponent } from '../service/components.js'
import {
  reconcileProactiveHotspotCoordination,
  reconcileReplanAndAdaptiveWaits,
} from './adaptive-rescue-store.js'
import { acceptDecision } from './decision-acceptor.js'
import { decisionRequestDigest } from './decision-protocol.js'
import { deduplicateOwnerDecisionCards } from './owner-decision-card.js'
import { getManagedTicket } from './ticket-runtime.js'
import { spawnControlledScopeFollowupWorkflowInTx } from './ticket-scope.js'
import { claimManagedTicketTask } from './ticket-store.js'
import {
  createManagedWorkflow,
  getManagedWorkflowProjection,
  type ManagedWorkflowWorker,
  tickManagedWorkflow,
} from './workflow-runtime.js'

vi.setConfig({ testTimeout: 30_000 })

const run = promisify(execFile)
const tempDirs: string[] = []

async function git(cwd: string, ...args: string[]): Promise<string> {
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

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterEach(async () => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
})

afterAll(closePool)

describe('Tianwen autonomy advancement, hotspot coordination & WIP-preserving failover (#428)', () => {
  it('grants read-only investigation tools to Tianwen while strictly excluding shell/edit/write (including Codex exec_command)', async () => {
    expect(
      resolveTianwenReadOnlyNativeTools('claude-code', [
        'Read',
        'Grep',
        'Glob',
        'LS',
        'Edit',
        'Write',
        'Bash',
      ]),
    ).toEqual(['Read', 'Grep', 'Glob', 'LS'])
    expect(
      resolveTianwenReadOnlyNativeTools('pi', [
        'read',
        'grep',
        'find',
        'ls',
        'edit',
        'write',
        'bash',
      ]),
    ).toEqual(['read', 'grep', 'find', 'ls'])
    expect(
      resolveTianwenReadOnlyNativeTools('omp', ['read', 'grep', 'glob', 'edit', 'write', 'bash']),
    ).toEqual(['read', 'grep', 'glob'])
    // Codex maps read/grep/find/ls to exec_command (full shell), so it MUST be filtered out!
    expect(
      resolveTianwenReadOnlyNativeTools('codex', ['exec_command', 'apply_patch', 'web_search']),
    ).toEqual([])

    let capturedAllowedTools: readonly string[] = []
    const adapter = {
      describe: (): HarnessDescriptor => ({
        harness_id: 'claude',
        version: 'fixture',
        tier: 'L2',
        capabilities: [],
        tool_inventory: ['Read', 'Grep', 'Glob', 'LS', 'Edit', 'Write', 'Bash'],
        cost_basis: 'estimated',
        limits: { max_input_bytes: null, max_wall_clock_s: null },
      }),
      startRun: async (spec: { permissions: { allowed_tools: readonly string[] } }) => {
        capturedAllowedTools = spec.permissions.allowed_tools
        return ok({ run_id: 'tw-1', harness_id: 'claude' })
      },
      awaitResult: async () =>
        ok({
          status: 'SUCCEEDED' as const,
          text: JSON.stringify({
            recommendation: 'answer',
            answer_option_id: 'opt-1',
            rationale: 'checked repo',
            basis_refs: [],
            assumptions: [],
            alternatives: [],
            unresolved_conflicts: [],
            missing_authority: [],
          }),
          proposals: [],
          session_ref: null,
          usage: ZERO_USAGE,
        }),
      interrupt: async () => ok(undefined),
      dispose: async () => ok({ session_ref_retained: false, workspace_cleaned: true }),
    }
    const res = await ticketWorkerFromAdapter(adapter as never).decide({
      attempt_id: 'tw-attempt-1',
      task_id: 'task-1',
      repo_id: 'repo-1',
      workspace_path: '/tmp',
      context: {
        context_id: 'ctx-1',
        recipe_id: 'tw',
        recipe_version: '1',
        sections: [],
        total_tokens: 0,
        dropped: [],
      },
    })
    expect(res.ok).toBe(true)
    expect(capturedAllowedTools).toEqual(['Read', 'Grep', 'Glob', 'LS'])
  })

  it('accepts authorized approve & defer recommendations and deduplicates NEEDS_OWNER cards by repo + root cause', () => {
    const projectId = '11111111-1111-4111-8111-111111111111'
    const policyId = '22222222-2222-4222-8222-222222222222'
    const now = '2026-12-09T00:00:00.000Z'
    const past = '2026-12-01T00:00:00.000Z'
    const future = '2026-12-31T00:00:00.000Z'

    const approvalReq: DecisionRequest = {
      schema_version: '1.0',
      id: '33333333-3333-4333-8333-333333333333',
      revision: 1,
      idempotency_key: 'test-approve',
      project_id: projectId,
      repo_id: projectId,
      decision_key: 'release.preview',
      kind: 'approval',
      question: '是否批准部署本地预览？',
      options: [
        { id: 'approve-preview', text: '批准预览' },
        { id: 'hold', text: '暂缓' },
      ],
      constraints: [],
      missing_information: [],
      impact: {
        environment: 'staging',
        reversibility: 'reversible',
        affected_resources: ['preview:staging'],
      },
      action_category: 'deploy_preview',
      input_digest: '',
      status: 'OPEN',
      created_at: past,
      expires_at: future,
    }
    approvalReq.input_digest = decisionRequestDigest(approvalReq)

    const policy: DelegationPolicyVersion = {
      schema_version: '1.0',
      id: policyId,
      policy_id: 'staging-preview',
      version: 1,
      project_id: projectId,
      approved_by_owner: 'owner',
      approved_at: past,
      valid_from: past,
      created_at: past,
      rules: [
        {
          id: 'staging-rule',
          decision_kinds: ['approval', 'recovery'],
          actions: ['deploy_preview'],
          resource_selectors: ['preview:staging'],
          environments: ['staging'],
          reversibility: 'reversible',
          impact_limits: {
            environments: ['staging'],
            reversibilities: ['reversible'],
            max_affected_resources: 4,
          },
          budget_limits: {},
          required_evidence: [],
          required_checks: [],
          mode: 'delegated',
          default_option_id: 'approve-preview',
        },
      ],
    }

    const approveProposal: TianwenProposal = {
      schema_version: '1.0',
      request_id: approvalReq.id,
      request_revision: 1,
      input_digest: approvalReq.input_digest,
      recommendation: 'approve',
      answer_option_id: 'approve-preview',
      rationale: '符合精确委托默认',
      claimed_evidence_grade: 'E1',
      basis_refs: [{ kind: 'delegation_policy', id: policyId, version: 1 }],
      observed_fact_refs: [],
      assumptions: [],
      alternatives: [],
      unresolved_conflicts: [],
      missing_authority: [],
    }

    const acceptedApprove = acceptDecision({
      request: approvalReq,
      proposal: approveProposal,
      resolution_id: '44444444-4444-4444-8444-444444444444',
      now,
      authenticated_caller: {
        actor_type: 'tianwen',
        authenticated_id: 'tianwen',
        source: 'model_proposal',
      },
      decisions: [],
      policy,
      control: { state: 'active', task_active: true, budget_available: true },
    })
    expect(acceptedApprove.ok && acceptedApprove.value.disposition).toBe('delegated')

    // Reject recommendation must still escalate to owner_required
    const rejectRes = acceptDecision({
      request: approvalReq,
      proposal: { ...approveProposal, recommendation: 'reject' },
      resolution_id: '55555555-5555-4555-8555-555555555555',
      now,
      authenticated_caller: {
        actor_type: 'tianwen',
        authenticated_id: 'tianwen',
        source: 'model_proposal',
      },
      decisions: [],
      policy,
      control: { state: 'active', task_active: true, budget_available: true },
    })
    expect(rejectRes.ok && rejectRes.value.disposition).toBe('owner_required')

    // Deduplicate 3 sibling escalations sharing the same root cause (different commit SHAs / PR numbers)
    const req2: DecisionRequest = {
      ...approvalReq,
      id: '66666666-6666-4666-8666-666666666666',
      question: 'PR #12 (commit abcdef123456) 命中红线需要人工确认',
      action_category: 'merge_pr.redline',
    }
    const req3: DecisionRequest = {
      ...approvalReq,
      id: '77777777-7777-4777-8777-777777777777',
      question: 'PR #19 (commit 987654fedcba) 命中红线需要人工确认',
      action_category: 'merge_pr.redline',
    }
    const cards = deduplicateOwnerDecisionCards([
      {
        request: req2,
        taskId: 'task-a',
        ticketId: 'GH-12',
        ticketTitle: 'fix a',
        recommendedOptionId: 'approve-preview',
      },
      {
        request: req3,
        taskId: 'task-b',
        ticketId: 'GH-19',
        ticketTitle: 'fix b',
      },
    ])
    expect(cards).toHaveLength(1)
    expect(cards[0]?.affected_tasks).toHaveLength(2)
    expect(cards[0]?.suppressed_duplicate_count).toBe(1)
    expect(cards[0]?.why_ai_cannot_proceed).toContain('红线')
    expect(cards[0]?.recommendation.option_id).toBe('approve-preview')
  })

  it('preserves dirty WIP and partial commits across model failover in protocol 2.0 execute turns', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'keel-v2-wip-failover-'))
    tempDirs.push(workDir)
    await run('git', ['init', '-b', 'main', workDir])
    await git(workDir, 'config', 'user.name', 'Keel Test')
    await git(workDir, 'config', 'user.email', 'keel@example.test')
    await mkdir(join(workDir, 'src'), { recursive: true })
    await writeFile(join(workDir, 'src', 'index.ts'), 'export const step = 0\n')
    await git(workDir, 'add', '-A')
    await git(workDir, 'commit', '-m', 'initial')
    const baseHead = await git(workDir, 'rev-parse', 'HEAD')

    const seenModels: string[] = []
    let backupSawContinuationPrompt = false
    let backupObservedPreservedWip = false

    vi.spyOn(ClaudeCodeAdapter.prototype, 'startRun').mockImplementation(async function (
      this: ClaudeCodeAdapter,
      spec,
    ) {
      const model = (this as unknown as { model?: string }).model ?? 'unknown'
      seenModels.push(model)
      if (model === 'primary-quota-exhausted') {
        // Primary model writes partial WIP before hitting 429 rate limit!
        await writeFile(join(workDir, 'src', 'index.ts'), 'export const step = 1 // partial WIP\n')
        return err(makeError('HARNESS_UNAVAILABLE', '429 quota exhausted mid-turn'))
      }
      backupSawContinuationPrompt = spec.context.sections.some(
        (s) => s.id === 'model_failover_continuation',
      )
      const existingContent = await readFile(join(workDir, 'src', 'index.ts'), 'utf8')
      backupObservedPreservedWip = existingContent.includes('partial WIP')
      await writeFile(
        join(workDir, 'src', 'index.ts'),
        `${existingContent}export const completedByBackup = true\n`,
      )
      await git(workDir, 'add', 'src/index.ts')
      await git(workDir, 'commit', '-m', 'feat: finish preserved WIP on backup model')
      const handle: RunHandle = { run_id: `run-${model}`, harness_id: 'claude' }
      return ok(handle)
    })
    vi.spyOn(ClaudeCodeAdapter.prototype, 'awaitResult').mockImplementation(async () => {
      const newHead = await git(workDir, 'rev-parse', 'HEAD')
      return ok({
        status: 'SUCCEEDED',
        text: JSON.stringify({
          schema_version: '1.0',
          stage: 'execute',
          status: 'completed',
          summary: 'completed from preserved WIP',
          commit: newHead,
          worktree_head: newHead,
        }),
        proposals: [],
        session_ref: null,
        usage: { tokens_in: 100, tokens_out: 50, cost_usd: 0.01, cost_basis: 'estimated' },
      })
    })
    vi.spyOn(ClaudeCodeAdapter.prototype, 'dispose').mockResolvedValue(
      ok({ session_ref_retained: false, workspace_cleaned: true }),
    )

    const routing: ModelRoutingSettings = {
      profile: 'prod',
      profiles: {
        profiles: {
          prod: {
            claude: {
              stages: {
                execute: {
                  model: 'primary-quota-exhausted',
                  fallback_models: ['backup-sonnet'],
                },
              },
            },
          },
        },
      },
      allowlist: [],
    }
    const pkgV2 = fixtureTicketPackage({ protocolVersion: '2.0' })
    const stageDef = pkgV2.stages[0]
    if (!stageDef) throw new Error('missing stage')

    const worker = createIsolatedTicketWorker({
      harness: 'claude',
      routing,
      descriptor: {
        harness_id: 'claude',
        version: 'fixture',
        tier: 'L2',
        capabilities: [],
        tool_inventory: ['Read', 'Edit', 'Write', 'Bash'],
        cost_basis: 'estimated',
        limits: { max_input_bytes: null, max_wall_clock_s: null },
      },
    })

    const outcome = await worker.run({
      attempt_id: 'wip-failover-v2',
      task_id: 'task-wip-v2',
      repo_id: 'repo-1',
      stage: 'execute',
      context: {
        context_id: 'ctx-v2',
        recipe_id: 'managed-ticket/execute',
        recipe_version: '1',
        sections: [],
        total_tokens: 10,
        dropped: [],
      },
      workspace_path: workDir,
      package: pkgV2,
      stage_definition: stageDef,
      tool_plan: {
        harness: 'claude-code',
        stage: 'execute',
        profile: 'developer',
        role: 'developer',
        native_tools: ['Read', 'Edit', 'Write', 'Bash'],
        degradations: [],
        missing_optional: [],
      },
      baseline_commit: baseHead,
      input_commit: baseHead,
      rework_notes: [],
      human_decisions: [],
    })

    expect(outcome.ok).toBe(true)
    expect(seenModels).toEqual(['primary-quota-exhausted', 'backup-sonnet'])
    expect(backupSawContinuationPrompt).toBe(true)
    expect(backupObservedPreservedWip).toBe(true)
  })

  it('proactively coordinates overlapping narrow hotspot tasks, fast-forwards on wakeup, and converges SCOPE_FOLLOWUP_WORKFLOW', async () => {
    const base = await mkdtemp(join(tmpdir(), 'keel-hotspot-coord-'))
    tempDirs.push(base)
    const bareRemote = join(base, 'remote.git')
    const repo = join(base, 'repo')
    const worktreeRoot = join(base, 'worktrees')
    await run('git', ['init', '--bare', '-b', 'main', bareRemote])
    await run('git', ['init', '-b', 'main', repo])
    await git(repo, 'config', 'user.name', 'Keel Test')
    await git(repo, 'config', 'user.email', 'keel@example.test')
    await git(repo, 'remote', 'add', 'origin', bareRemote)
    await mkdir(join(repo, 'src', 'shared'), { recursive: true })
    await writeFile(join(repo, 'src', 'shared', 'hotspot.ts'), 'export const entries = ["init"]\n')
    await git(repo, 'add', '-A')
    await git(repo, 'commit', '-m', 'initial')
    await git(repo, 'push', '-u', 'origin', 'main')

    const repoId = randomUUID()
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(id,provider,remote_url,default_branch,local_path,autonomy_preset,default_scope_paths)
         VALUES($1,'local',$2,'main',$3,'high_autonomy',$4::jsonb)`,
        [repoId, `file://${bareRemote}`, repo, JSON.stringify(['src'])],
      ),
    )
    const pkgPath = join(base, 'route-v2.json')
    await writeFile(
      pkgPath,
      JSON.stringify(
        fixtureRoutePackage({ protocolVersion: '2.0', completionTarget: 'branch_ready' }),
      ),
    )

    const wfA = await createManagedWorkflow(repoId, pkgPath, '# feat: hotspot A', {
      scopePaths: ['src/shared/hotspot.ts'],
      worktreeRoot,
    })
    const wfB = await createManagedWorkflow(repoId, pkgPath, '# feat: hotspot B', {
      scopePaths: ['src/shared/hotspot.ts'],
      worktreeRoot,
    })
    const wfC = await createManagedWorkflow(repoId, pkgPath, '# feat: independent C', {
      scopePaths: ['src'],
      worktreeRoot,
    })
    if (!wfA.ok || !wfB.ok || !wfC.ok) throw new Error('failed to create workflows')

    const noopWorker: ManagedWorkflowWorker = {
      harness: 'pi',
      toolInventory: ['read', 'edit', 'write', 'bash'],
      run: async () => {
        throw new Error('not called during intake')
      },
    }
    await tickManagedWorkflow(noopWorker, wfA.value, { inlineTicket: false })
    await tickManagedWorkflow(noopWorker, wfB.value, { inlineTicket: false })
    await tickManagedWorkflow(noopWorker, wfC.value, { inlineTicket: false })

    const projA = await getManagedWorkflowProjection(wfA.value)
    const projB = await getManagedWorkflowProjection(wfB.value)
    const projC = await getManagedWorkflowProjection(wfC.value)
    if (!projA.ok || !projB.ok || !projC.ok) throw new Error('projection failed')
    const taskAId = projA.value.nodes[0]?.ticket_task_id
    const taskBId = projB.value.nodes[0]?.ticket_task_id
    const taskCId = projC.value.nodes[0]?.ticket_task_id
    if (!taskAId || !taskBId || !taskCId) throw new Error('missing task ids')

    // Claim Task A -> now Task A is RUNNING on hotspot src/shared/hotspot.ts
    const claimA = await claimManagedTicketTask(new Date().toISOString(), taskAId)
    expect(claimA).not.toBeNull()

    // Run proactive hotspot coordination: Task B (same hotspot) must enter DEPENDENCY_WAIT, while Task C (broad 'src') stays READY!
    const coordinated = await reconcileProactiveHotspotCoordination(new Date().toISOString(), {
      repoId,
    })
    expect(coordinated).not.toBeNull()
    expect(coordinated?.taskId).toBe(taskBId)
    expect(coordinated?.action).toBe('proactive_hotspot_coordinate')

    const taskBPaused = await getManagedTicket(taskBId)
    const taskCReady = await getManagedTicket(taskCId)
    expect(taskBPaused.ok && taskBPaused.value.status).toBe('PAUSED')
    expect(taskBPaused.ok && taskBPaused.value.last_error).toContain(`DEPENDENCY_WAIT:${taskAId}`)
    expect(taskCReady.ok && taskCReady.value.status).toBe('READY')

    // Simulate Task A landing & merging a new commit onto bareRemote main!
    await writeFile(
      join(repo, 'src', 'shared', 'hotspot.ts'),
      'export const entries = ["init", "from-A"]\n',
    )
    await git(repo, 'add', 'src/shared/hotspot.ts')
    await git(repo, 'commit', '-m', 'feat: landed A')
    const mergedShaA = await git(repo, 'rev-parse', 'HEAD')
    await git(repo, 'push', 'origin', 'main')
    await asRole('keel_control', (c) =>
      c.query(
        `UPDATE managed_ticket_task SET status='DONE', lease_token=NULL, lease_until=NULL WHERE id=$1`,
        [taskAId],
      ),
    )

    // Reconcile adaptive waits: Task B wakes up to READY, fast-forwards its untouched worktree to mergedShaA, and gets priority >= 10!
    const woken = await reconcileReplanAndAdaptiveWaits(new Date().toISOString(), {
      taskId: taskBId,
    })
    expect(woken?.action).toBe('coordinate_dependency_wakeup')
    expect(woken?.status).toBe('READY')

    const taskBWoken = await getManagedTicket(taskBId)
    if (!taskBWoken.ok) throw new Error(taskBWoken.error.detail)
    expect(taskBWoken.value.status).toBe('READY')
    const worktreeBHead = await git(taskBWoken.value.worktree_path, 'rev-parse', 'HEAD')
    expect(worktreeBHead).not.toBe(taskBWoken.value.baseline_commit)
    await git(
      taskBWoken.value.worktree_path,
      'merge-base',
      '--is-ancestor',
      mergedShaA,
      worktreeBHead,
    )
    const syncedHotspotContent = await readFile(
      join(taskBWoken.value.worktree_path, 'src', 'shared', 'hotspot.ts'),
      'utf8',
    )
    expect(syncedHotspotContent).toContain('from-A')

    // Next generic claimManagedTicketTask picks Task B BEFORE Task C due to boosted scheduling_priority!
    const nextClaim = await claimManagedTicketTask(new Date().toISOString())
    expect(nextClaim?.task.id).toBe(taskBId)

    // Also verify SCOPE_FOLLOWUP_WORKFLOW inheritance + deterministic convergence when child workflow finishes DONE!
    const nowIso = new Date().toISOString()
    const scopePolicy: DelegationPolicyVersion = {
      schema_version: '1.0',
      id: randomUUID(),
      policy_id: 'scope-expand-policy',
      version: 1,
      project_id: repoId,
      approved_by_owner: 'owner',
      approved_at: new Date(Date.parse(nowIso) - 60_000).toISOString(),
      valid_from: new Date(Date.parse(nowIso) - 60_000).toISOString(),
      created_at: new Date(Date.parse(nowIso) - 60_000).toISOString(),
      rules: [
        {
          id: 'allow-src-scope',
          decision_kinds: ['design'],
          actions: ['workflow_scope_expansion'],
          resource_selectors: ['scope:src/*'],
          environments: ['local'],
          reversibility: 'partially_reversible',
          impact_limits: {
            environments: ['local'],
            reversibilities: ['reversible', 'partially_reversible'],
            max_affected_resources: 8,
          },
          budget_limits: {},
          required_evidence: [],
          required_checks: [],
          mode: 'delegated',
        },
      ],
    }
    const spawned = await asRole('keel_control', async (c) => {
      const taskC = await getManagedTicket(taskCId)
      if (!taskC.ok) throw new Error(taskC.error.detail)
      const res = await spawnControlledScopeFollowupWorkflowInTx(c, {
        task: taskC.value,
        rawPaths: ['src/extra'],
        activePolicies: [scopePolicy],
        now: nowIso,
        rationale: 'need src/extra',
      })
      if (!res.ok) throw new Error(res.error.detail)
      await c.query(`UPDATE managed_ticket_task SET status='PAUSED', last_error=$2 WHERE id=$1`, [
        taskCId,
        `SCOPE_FOLLOWUP_WORKFLOW:${res.value.childWorkflowId}`,
      ])
      await c.query(`UPDATE managed_workflow SET status='DONE' WHERE id=$1`, [
        res.value.childWorkflowId,
      ])
      return res.value
    })
    const boundEvt = await asRole('keel_control', (c) =>
      c.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM managed_workflow_event
         WHERE workflow_id=$1 AND type='ManagedWorkflowBound' LIMIT 1`,
        [spawned.childWorkflowId],
      ),
    )
    expect(boundEvt.rows[0]?.payload.replanBudgetInheritance).toMatchObject({
      root_task_id: taskCId,
      root_workflow_id: wfC.value,
    })

    const converged = await reconcileReplanAndAdaptiveWaits(new Date().toISOString(), {
      taskId: taskCId,
    })
    expect(converged?.action).toBe('replan_child_delivered')
    expect(converged?.status).toBe('CANCELLED')
    const taskCConverged = await getManagedTicket(taskCId)
    expect(taskCConverged.ok && taskCConverged.value.last_error).toContain(
      `REPLAN_SUPERSEDED_DELIVERED:${spawned.childWorkflowId}`,
    )
  })

  it('decouples coordinator phases in createManagedPoolComponent so slow workflow planning does not block decision loop', async () => {
    let releaseSlowPlan = () => {}
    const slowPlanGate = new Promise<void>((resolve) => {
      releaseSlowPlan = resolve
    })
    let workflowEntered = false
    const stopToken = createStopToken()

    // Seed a workflow stuck in slow planner while verifying independent coordinator loops run concurrently
    const base = await mkdtemp(join(tmpdir(), 'keel-pool-decouple-'))
    tempDirs.push(base)
    const repo = join(base, 'repo')
    await run('git', ['init', '-b', 'main', repo])
    await git(repo, 'config', 'user.name', 'Keel Test')
    await git(repo, 'config', 'user.email', 'keel@example.test')
    await mkdir(join(repo, 'src'), { recursive: true })
    await writeFile(join(repo, 'src', 'a.ts'), 'export const a = 1\n')
    await git(repo, 'add', '-A')
    await git(repo, 'commit', '-m', 'init')
    const repoId = randomUUID()
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo(id,provider,remote_url,default_branch,local_path)
         VALUES($1,'local',$2,'main',$3)`,
        [repoId, `file://${repo}`, repo],
      ),
    )
    const pkgPath = join(base, 'route-v1.json')
    await writeFile(pkgPath, JSON.stringify(fixtureRoutePackage({ protocolVersion: '1.0' })))
    const wf = await createManagedWorkflow(repoId, pkgPath, 'slow plan task', {
      scopePaths: ['src'],
      worktreeRoot: join(base, 'wt'),
    })
    if (!wf.ok) throw new Error(wf.error.detail)

    const slowPool = createManagedPoolComponent({
      ticketWorkers: 0,
      intervalMs: 10,
      worker: {
        harness: 'pi',
        toolInventory: ['read'],
        plan: async () => {
          workflowEntered = true
          await slowPlanGate
          return {
            ok: false,
            error: makeError('HARNESS_UNAVAILABLE', 'cancelled'),
            usage: ZERO_USAGE,
          }
        },
        run: async () => {
          throw new Error('no ticket workers')
        },
      },
    })

    const observedPhases = new Set<string>()
    const runPromise = slowPool.run?.({
      instanceId: 'test-pool-1',
      now: () => new Date().toISOString(),
      stop: stopToken,
      heartbeat: async (cp) => {
        if (cp !== undefined && typeof cp.phase === 'string') observedPhases.add(cp.phase)
      },
    })

    await expect.poll(() => workflowEntered, { timeout: 2_000 }).toBe(true)
    stopToken.request()
    releaseSlowPlan()
    await runPromise
    expect(observedPhases.has('pool')).toBe(true)
  })
})
