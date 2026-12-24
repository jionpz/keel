import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { err, makeError, ok, type Result } from '../../contracts/errors.js'
import type { PullRequestInfo } from '../../contracts/git-provider.js'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { parsePullRequestMergeQueue } from '../../fact/github-merge-queue-read.js'
import type { DelegationPolicyVersion } from '../../generated/managed.js'
import { fixtureTicketPackage } from '../../test-support/ticket-test-utils.js'
import { reconcileAction, runActionGatewayOnce } from './action-gateway.js'
import { enqueueActionIntent, enqueueMergeActionIntent } from './action-store.js'
import { recordDelegationPolicy } from './decision-store.js'
import { nativeMergeQueueAttempt } from './merge-attempt-mode.js'
import { listReadyMergeCandidates } from './merge-controller.js'
import { createManagedTicketTask } from './ticket-runtime.js'
import { diffDigest } from './ticket-workspace.js'

const tempDirs: string[] = []
const NOW = '2026-12-23T12:00:00.000Z'
const HEAD_A = 'a'.repeat(40)
const HEAD_B = 'b'.repeat(40)
const TREE_SHA = 'd'.repeat(40)

function makeGitRepoWithWorkflow(hasMergeGroup: boolean): {
  readonly root: string
  readonly remote: string
  readonly baseSha: string
  readonly headSha: string
} {
  const base = mkdtempSync(join(tmpdir(), 'keel-causal-mq-'))
  tempDirs.push(base)
  const remote = join(base, 'remote.git')
  const root = join(base, 'repo')
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Keel Test',
        GIT_AUTHOR_EMAIL: 'keel@example.com',
        GIT_COMMITTER_NAME: 'Keel Test',
        GIT_COMMITTER_EMAIL: 'keel@example.com',
      },
    }).trim()
  execFileSync('git', ['init', '--bare', remote])
  execFileSync('git', ['init', '-b', 'main', root])
  mkdirSync(join(root, '.github', 'workflows'), { recursive: true })
  writeFileSync(
    join(root, '.github', 'workflows', 'ci.yml'),
    hasMergeGroup ? 'on:\n  pull_request:\n  merge_group:\n' : 'on:\n  pull_request:\n',
    'utf8',
  )
  git(root, 'add', '-A')
  git(root, 'commit', '-m', 'chore: init')
  const baseSha = git(root, 'rev-parse', 'HEAD')
  git(root, 'checkout', '-b', 'ai/mq-test')
  writeFileSync(join(root, 'feature.txt'), 'ok\n', 'utf8')
  git(root, 'add', '-A')
  git(root, 'commit', '-m', 'feat: change')
  const headSha = git(root, 'rev-parse', 'HEAD')
  return { root, remote: `file://${remote}`, baseSha, headSha }
}

async function seedMergingTask(opts: { readonly hasMergeGroupWorkflow?: boolean } = {}) {
  const repo = makeGitRepoWithWorkflow(opts.hasMergeGroupWorkflow ?? true)
  const repoId = randomUUID()
  const pkgDir = mkdtempSync(join(tmpdir(), 'keel-causal-pkg-'))
  tempDirs.push(pkgDir)
  const pkgPath = join(pkgDir, 'ticket.json')
  writeFileSync(
    pkgPath,
    JSON.stringify(fixtureTicketPackage({ ticketId: 'CMQ-1', completionTarget: 'merged' })),
  )
  await asOwner((c) =>
    c.query(
      `INSERT INTO repo(id, provider, remote_url, default_branch, local_path, autonomy_preset)
       VALUES($1, 'github', $2, 'main', $3, 'high_autonomy')`,
      [repoId, 'https://github.com/acme/widget.git', repo.root],
    ),
  )
  const created = await createManagedTicketTask(repoId, pkgPath, repo.root)
  if (!created.ok) throw new Error(created.error.detail)
  const taskId = created.value
  const intentId = randomUUID()
  const outboxId = randomUUID()
  const permitId = randomUUID()
  const policyId = randomUUID()
  const recorded = await recordDelegationPolicy({
    schema_version: '1.0',
    id: policyId,
    policy_id: 'pol-mq',
    version: 1,
    project_id: repoId,
    approved_by_owner: 'owner',
    approved_at: '2026-12-01T00:00:00.000Z',
    valid_from: '2026-12-01T00:00:00.000Z',
    rules: [
      {
        id: 'push-pr-and-merge',
        decision_kinds: ['approval'],
        actions: ['push_and_pr', 'merge_pr'],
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
        required_checks: ['ci'],
        mode: 'delegated',
      },
    ],
    created_at: '2026-12-01T00:00:00.000Z',
  } as unknown as DelegationPolicyVersion)
  if (!recorded.ok) throw new Error(recorded.error.detail)
  await asOwner(async (c) => {
    await c.query(
      `UPDATE managed_ticket_task SET status='MERGING', current_stage='land', lease_token=NULL, lease_until=NULL WHERE id=$1`,
      [taskId],
    )
    await c.query(
      `INSERT INTO managed_action_intent(
         id, task_id, project_id, repo_id, action, remote_url, base_branch, head_branch,
         head_sha, base_sha, integration_tree_sha, diff_digest, environment, reversibility,
         affected_resources, pr_number, pr_title, pr_body, merge_method, delete_branch,
         idempotency_key, created_at
       ) VALUES(
         $1,$2,$3,$3,'merge_pr','https://github.com/acme/widget.git','main','ai/mq-test',
         $4,$5,$6,$7,'production','reversible',
         '["https://github.com/acme/widget.git"]'::jsonb,42,'feat: test','body','squash',true,
         $8,$9
       )`,
      [
        intentId,
        taskId,
        repoId,
        repo.headSha,
        repo.baseSha,
        TREE_SHA,
        'e'.repeat(64),
        `k-${intentId}`,
        NOW,
      ],
    )
    await c.query(
      `INSERT INTO managed_execution_permit(
         id, action_intent_id, project_id, repo_id, action, authorization_kind, authorization_id,
         authorization_version, authorization_rule_id, authorization_digest, expected_sha, diff_digest, target_digest,
         required_checks, environment, idempotency_key, status, fencing_token, authorization_epoch,
         task_control_generation, issued_at, expires_at
       ) VALUES(
         $1,$2,$3,$3,'merge_pr','delegation_policy',$4,1,'push-pr-and-merge',$5,$6,$7,$5,
         '["ci"]'::jsonb,'production',$8,'VALID',1,1,0,$9,$10
       )`,
      [
        permitId,
        intentId,
        repoId,
        policyId,
        'f'.repeat(64),
        repo.headSha,
        'e'.repeat(64),
        `pm-${permitId}`,
        NOW,
        '2026-12-24T12:00:00.000Z',
      ],
    )
    await c.query(
      `INSERT INTO managed_action_outbox(
         id, action_intent_id, status, remote_url, permit_id, fence, attempts, result, next_attempt_at, created_at, updated_at
       ) VALUES($1,$2,'UNCERTAIN','https://github.com/acme/widget/pull/42',$3,1,1,$4::jsonb,$5,$5,$5)`,
      [
        outboxId,
        intentId,
        permitId,
        JSON.stringify({
          ...nativeMergeQueueAttempt({
            action_intent_id: intentId,
            id: permitId,
            fencing_token: 1,
          }),
          queue_observation: { membership: 'queued', rollup_state: 'PENDING', total_count: 0 },
        }),
        NOW,
      ],
    )
  })
  return { repoId, taskId, intentId, outboxId, permitId, policyId, ...repo }
}

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

afterAll(closePool)

describe('PR 4: 因果合并队列分流、push_and_pr 滞后与 PR_READY_STALLED 换证', () => {
  it('parsePullRequestMergeQueue 解析 RemovedFromMergeQueueEvent 并兼容缺少 timelineItems 的旧响应', () => {
    const withRemoval = parsePullRequestMergeQueue(
      {
        data: {
          repository: {
            nameWithOwner: 'acme/widget',
            pullRequest: {
              number: 42,
              state: 'OPEN',
              headRefOid: HEAD_A,
              baseRefName: 'main',
              isMergeQueueEnabled: true,
              isInMergeQueue: false,
              mergeQueueEntry: null,
              timelineItems: {
                nodes: [
                  {
                    __typename: 'RemovedFromMergeQueueEvent',
                    createdAt: '2026-12-23T11:55:00.000Z',
                    reason: 'CHECKS_TIMED_OUT',
                  },
                  {
                    __typename: 'RemovedFromMergeQueueEvent',
                    createdAt: '2026-12-23T11:59:00.000Z',
                    reason: 'FAILED_CHECKS',
                  },
                ],
              },
            },
          },
        },
      },
      { repository: 'https://github.com/acme/widget.git', slug: 'acme/widget', number: 42 },
    )
    expect(withRemoval.ok).toBe(true)
    if (!withRemoval.ok || withRemoval.value.state !== 'observed') return
    expect(withRemoval.value.latestRemoval).toEqual({
      createdAt: '2026-12-23T11:59:00.000Z',
      reason: 'FAILED_CHECKS',
    })

    const legacy = parsePullRequestMergeQueue(
      {
        data: {
          repository: {
            nameWithOwner: 'acme/widget',
            pullRequest: {
              number: 42,
              state: 'OPEN',
              headRefOid: HEAD_B,
              baseRefName: 'main',
              isMergeQueueEnabled: true,
              isInMergeQueue: false,
              mergeQueueEntry: null,
            },
          },
        },
      },
      { repository: 'https://github.com/acme/widget.git', slug: 'acme/widget', number: 42 },
    )
    expect(legacy.ok).toBe(true)
    if (!legacy.ok || legacy.value.state !== 'observed') return
    expect(legacy.value.latestRemoval).toBeUndefined()
  })

  it('FAILED_CHECKS 出队直接进 PR_CHECKS_FAILED（CHECK_RED），绝不自动 requeue_pr_ready（#687-3）', async () => {
    const seeded = await seedMergingTask({ hasMergeGroupWorkflow: true })
    const res = await reconcileAction(seeded.outboxId, {
      push: {
        inspect: async () => ok({ state: 'present', headSha: seeded.headSha }),
        push: async () => err(makeError('PERMISSION_DENIED', 'readonly')),
      },
      pullRequests: {
        findExistingPullRequest: async () => ok(null),
        createPullRequest: async () => err(makeError('PERMISSION_DENIED', 'readonly')),
      },
      pullRequestStates: {
        getPullRequest: async () =>
          ok({
            number: 42,
            url: 'https://github.com/acme/widget/pull/42',
            state: 'open',
            merged: false,
            mergedAt: null,
            mergeSha: null,
            closedAt: null,
            headSha: seeded.headSha,
            baseSha: seeded.baseSha,
            headBranch: 'ai/mq-test',
            baseBranch: 'main',
            mergeable: true,
            mergeableState: 'clean',
          }),
        readPullRequestMergeQueue: async () =>
          ok({
            repository: 'https://github.com/acme/widget.git',
            number: 42,
            state: 'observed',
            headSha: seeded.headSha,
            baseBranch: 'main',
            branchCapability: 'enabled',
            membership: { state: 'not_queued' },
            mergeGroup: { state: 'group_unknown', reason: 'no_exact_group_binding' },
            latestRemoval: { createdAt: NOW, reason: 'FAILED_CHECKS' },
          }),
      },
      now: () => NOW,
    })
    expect(res.ok).toBe(true)
    const task = (
      await asOwner((c) =>
        c.query<{ status: string; last_error: string }>(
          `SELECT status, last_error FROM managed_ticket_task WHERE id=$1`,
          [seeded.taskId],
        ),
      )
    ).rows[0]
    expect(task?.status).toBe('PR_CHECKS_FAILED')
    expect(task?.last_error).toContain('FAILED_CHECKS')
    const ct = (
      await asOwner((c) =>
        c.query<{ failure_kind: string }>(
          `SELECT failure_kind FROM managed_check_target WHERE task_id=$1`,
          [seeded.taskId],
        ),
      )
    ).rows[0]
    expect(ct?.failure_kind).toBe('CHECK_RED')
  })

  it('MERGE_CONFLICT 出队标 PR_CONFLICT（不标 CHECK_RED），避免消耗 CI_REWORK_LIMIT（#686-4）', async () => {
    const seeded = await seedMergingTask({ hasMergeGroupWorkflow: true })
    const res = await reconcileAction(seeded.outboxId, {
      push: {
        inspect: async () => ok({ state: 'present', headSha: seeded.headSha }),
        push: async () => err(makeError('PERMISSION_DENIED', 'readonly')),
      },
      pullRequests: {
        findExistingPullRequest: async () => ok(null),
        createPullRequest: async () => err(makeError('PERMISSION_DENIED', 'readonly')),
      },
      pullRequestStates: {
        getPullRequest: async () =>
          ok({
            number: 42,
            url: 'https://github.com/acme/widget/pull/42',
            state: 'open',
            merged: false,
            mergedAt: null,
            mergeSha: null,
            closedAt: null,
            headSha: seeded.headSha,
            baseSha: seeded.baseSha,
            headBranch: 'ai/mq-test',
            baseBranch: 'main',
            mergeable: false,
            mergeableState: 'dirty',
          }),
        readPullRequestMergeQueue: async () =>
          ok({
            repository: 'https://github.com/acme/widget.git',
            number: 42,
            state: 'observed',
            headSha: seeded.headSha,
            baseBranch: 'main',
            branchCapability: 'enabled',
            membership: { state: 'not_queued' },
            mergeGroup: { state: 'group_unknown', reason: 'no_exact_group_binding' },
            latestRemoval: { createdAt: NOW, reason: 'MERGE_CONFLICT' },
          }),
      },
      now: () => NOW,
    })
    expect(res.ok).toBe(true)
    const task = (
      await asOwner((c) =>
        c.query<{ status: string; last_error: string }>(
          `SELECT status, last_error FROM managed_ticket_task WHERE id=$1`,
          [seeded.taskId],
        ),
      )
    ).rows[0]
    expect(task?.status).toBe('PR_CHECKS_FAILED')
    expect(task?.last_error).toContain('PR_CONFLICT:')
    const ct = (
      await asOwner((c) =>
        c.query<{ failure_kind: string }>(
          `SELECT failure_kind FROM managed_check_target WHERE task_id=$1`,
          [seeded.taskId],
        ),
      )
    ).rows[0]
    expect(ct?.failure_kind).toBe('PR_CONFLICT')
  })

  it('中性出队执行 60s/180s 退避且 24h 内达 2 次上限后暂停，绝不误诊 merge_group_trigger_missing（#686-9）', async () => {
    const seeded = await seedMergingTask({ hasMergeGroupWorkflow: true })
    const mqStates = {
      getPullRequest: async () =>
        ok({
          number: 42,
          url: 'https://github.com/acme/widget/pull/42',
          state: 'open' as const,
          merged: false,
          mergedAt: null,
          mergeSha: null,
          closedAt: null,
          headSha: seeded.headSha,
          baseSha: seeded.baseSha,
          headBranch: 'ai/mq-test',
          baseBranch: 'main',
          mergeable: true,
          mergeableState: 'clean',
        }),
      readPullRequestMergeQueue: async () =>
        ok({
          repository: 'https://github.com/acme/widget.git',
          number: 42,
          state: 'observed' as const,
          headSha: seeded.headSha,
          baseBranch: 'main',
          branchCapability: 'enabled' as const,
          membership: { state: 'not_queued' as const },
          mergeGroup: {
            state: 'group_unknown' as const,
            reason: 'no_exact_group_binding' as const,
          },
          latestRemoval: { createdAt: NOW, reason: 'CHECKS_TIMED_OUT' },
        }),
    }
    const res1 = await reconcileAction(seeded.outboxId, {
      push: {
        inspect: async () => ok({ state: 'present', headSha: seeded.headSha }),
        push: async () => err(makeError('PERMISSION_DENIED', 'readonly')),
      },
      pullRequests: {
        findExistingPullRequest: async () => ok(null),
        createPullRequest: async () => err(makeError('PERMISSION_DENIED', 'readonly')),
      },
      pullRequestStates: mqStates,
      now: () => NOW,
    })
    expect(res1.ok).toBe(true)
    const afterRequeue = (
      await asOwner((c) =>
        c.query<{ status: string }>(`SELECT status FROM managed_ticket_task WHERE id=$1`, [
          seeded.taskId,
        ]),
      )
    ).rows[0]
    expect(afterRequeue?.status).toBe('PR_READY')

    // 退避未到期时 listReadyMergeCandidates 不会选中它
    await asOwner((c) =>
      c.query(
        `INSERT INTO managed_check_target(
           id, action_intent_id, permit_id, task_id, project_id, repo_id, remote_url,
           base_branch, head_branch, head_sha, diff_digest, authorization_id, authorization_version,
           pr_number, pr_url, required_checks, status, evidence_digest, last_observed_at, deadline_at, created_at, updated_at
         ) VALUES($1,$2,$3,$4,$5,$5,'https://github.com/acme/widget.git','main','ai/mq-test',$6,$7,$8,1,42,'https://github.com/acme/widget/pull/42','["ci"]'::jsonb,'READY',$7,$9,$10,$9,$9)`,
        [
          randomUUID(),
          seeded.intentId,
          seeded.permitId,
          seeded.taskId,
          seeded.repoId,
          seeded.headSha,
          'e'.repeat(64),
          seeded.policyId,
          NOW,
          '2026-12-23T13:00:00.000Z',
        ],
      ),
    )
    const duringBackoff = await asRole('keel_control', (c) =>
      listReadyMergeCandidates(c, seeded.taskId, '2026-12-23T12:00:30.000Z'),
    )
    expect(duringBackoff).toHaveLength(0)
    const afterBackoff = await asRole('keel_control', (c) =>
      listReadyMergeCandidates(c, seeded.taskId, '2026-12-23T12:01:01.000Z'),
    )
    expect(afterBackoff).toHaveLength(1)

    // 已达 2 次上限后再收到中性出队 -> pause_requeue_limit（不伪造 merge_group_trigger_missing）
    const seededLimit = await seedMergingTask({ hasMergeGroupWorkflow: true })
    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task
         SET handoff = jsonb_set(COALESCE(handoff,'{}'::jsonb), '{merge_queue_eviction}', $2::jsonb)
         WHERE id=$1`,
        [
          seededLimit.taskId,
          JSON.stringify({
            count: 2,
            head_sha: seededLimit.headSha,
            base_sha: seededLimit.baseSha,
            recent_evicted_at: ['2026-12-23T11:30:00.000Z', '2026-12-23T11:50:00.000Z'],
          }),
        ],
      ),
    )
    const res3 = await reconcileAction(seededLimit.outboxId, {
      push: {
        inspect: async () => ok({ state: 'present', headSha: seededLimit.headSha }),
        push: async () => err(makeError('PERMISSION_DENIED', 'readonly')),
      },
      pullRequests: {
        findExistingPullRequest: async () => ok(null),
        createPullRequest: async () => err(makeError('PERMISSION_DENIED', 'readonly')),
      },
      pullRequestStates: {
        getPullRequest: async () =>
          ok({
            number: 42,
            url: 'https://github.com/acme/widget/pull/42',
            state: 'open' as const,
            merged: false,
            mergedAt: null,
            mergeSha: null,
            closedAt: null,
            headSha: seededLimit.headSha,
            baseSha: seededLimit.baseSha,
            headBranch: 'ai/mq-test',
            baseBranch: 'main',
            mergeable: true,
            mergeableState: 'clean',
          }),
        readPullRequestMergeQueue: async () =>
          ok({
            repository: 'https://github.com/acme/widget.git',
            number: 42,
            state: 'observed' as const,
            headSha: seededLimit.headSha,
            baseBranch: 'main',
            branchCapability: 'enabled' as const,
            membership: { state: 'not_queued' as const },
            mergeGroup: {
              state: 'group_unknown' as const,
              reason: 'no_exact_group_binding' as const,
            },
            latestRemoval: { createdAt: NOW, reason: 'CHECKS_TIMED_OUT' },
          }),
      },
      now: () => NOW,
    })
    expect(res3.ok).toBe(true)
    const paused = (
      await asOwner((c) =>
        c.query<{ status: string; last_error: string }>(
          `SELECT status, last_error FROM managed_ticket_task WHERE id=$1`,
          [seededLimit.taskId],
        ),
      )
    ).rows[0]
    expect(paused?.status).toBe('PAUSED')
    expect(paused?.last_error).toContain('MERGE_QUEUE_REQUEUE_LIMIT:')
  })

  it('tryRearmBlockedAutonomousMergeInTx 允许在旧 merge_pr 已持许可但明确 FAILED（未触达远端）后换证重入（#686-10）', async () => {
    const seeded = await seedMergingTask()
    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_action_outbox SET status='FAILED', result='{"remoteEffectUnknown":false}'::jsonb WHERE id=$1`,
        [seeded.outboxId],
      )
      await c.query(`UPDATE managed_ticket_task SET status='PR_READY' WHERE id=$1`, [seeded.taskId])
    })
    const rearmed = await asRole('keel_control', (c) =>
      enqueueMergeActionIntent(c, {
        task_id: seeded.taskId,
        project_id: seeded.repoId,
        repo_id: seeded.repoId,
        remote_url: 'https://github.com/acme/widget.git',
        base_branch: 'main',
        head_branch: 'ai/mq-test',
        head_sha: seeded.headSha,
        base_sha: seeded.baseSha,
        integration_tree_sha: TREE_SHA,
        diff_digest: 'e'.repeat(64),
        environment: 'production',
        reversibility: 'reversible',
        affected_resources: ['https://github.com/acme/widget.git'],
        pr_number: 42,
        pr_title: 'feat: test',
        pr_body: 'body',
        merge_method: 'squash',
        delete_branch: true,
        review_evidence_digest: '1'.repeat(64),
        check_evidence_digest: '2'.repeat(64),
        created_at: NOW,
      }),
    )
    expect(rearmed.intentId).not.toBe(seeded.intentId)
  })

  it('push_and_pr 遇到旧 PR head 为新提交严格祖先的 CONFLICT 时短退避重试并落 UNCERTAIN 而非 FAILED（#686-3）', async () => {
    const seeded = await seedMergingTask()
    // createManagedTicketTask 记录了 baseline_commit=seeded.headSha；再推进一个提交以保留严格祖先关系且不改写不可变列
    writeFileSync(join(seeded.root, 'lag.txt'), 'lag\n', 'utf8')
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Keel Test',
      GIT_AUTHOR_EMAIL: 'keel@example.com',
      GIT_COMMITTER_NAME: 'Keel Test',
      GIT_COMMITTER_EMAIL: 'keel@example.com',
    }
    execFileSync('git', ['-C', seeded.root, 'add', '-A'], { env: gitEnv })
    execFileSync('git', ['-C', seeded.root, 'commit', '-m', 'feat: lag'], { env: gitEnv })
    const newHeadSha = execFileSync('git', ['-C', seeded.root, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim()
    const baseline = (
      await asOwner((c) =>
        c.query<{ baseline_commit: string }>(
          `SELECT baseline_commit FROM managed_ticket_task WHERE id=$1`,
          [seeded.taskId],
        ),
      )
    ).rows[0]?.baseline_commit
    if (!baseline) throw new Error('missing baseline_commit')
    const realDiff = await diffDigest(seeded.root, baseline, newHeadSha)
    if (!realDiff.ok) throw new Error(realDiff.error.detail)
    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_ticket_task SET status='RUNNING', current_stage='land' WHERE id=$1`,
        [seeded.taskId],
      )
      await c.query(
        `UPDATE managed_action_outbox SET status='FAILED', result='{"remoteEffectUnknown":false}'::jsonb WHERE id=$1`,
        [seeded.outboxId],
      )
      await enqueueActionIntent(c, {
        task_id: seeded.taskId,
        project_id: seeded.repoId,
        repo_id: seeded.repoId,
        remote_url: 'https://github.com/acme/widget.git',
        base_branch: 'main',
        head_branch: 'ai/mq-test',
        head_sha: newHeadSha,
        diff_digest: realDiff.value,
        environment: 'production',
        reversibility: 'reversible',
        affected_resources: ['https://github.com/acme/widget.git'],
        pr_title: 'feat: lag',
        pr_body: 'body',
        created_at: NOW,
      })
    })
    const createPr = vi.fn(
      async (): Promise<Result<PullRequestInfo>> =>
        err(
          makeError('CONFLICT', `open PR #42 head ${seeded.headSha} does not match ${newHeadSha}`),
        ),
    )
    const gw = await runActionGatewayOnce({
      push: {
        inspect: async () => ok({ state: 'present', headSha: newHeadSha }),
        push: async () => ok({ headSha: newHeadSha, created: false }),
      },
      pullRequests: {
        findExistingPullRequest: async () => ok(null),
        createPullRequest: createPr,
      },
      prReadAfterWriteBackoffMs: [0, 0],
      now: () => NOW,
    })
    expect(gw.ok).toBe(true)
    if (!gw.ok || gw.value === null) return
    expect(gw.value.status).toBe('UNCERTAIN')
    expect(createPr).toHaveBeenCalledTimes(3)
  })

  it('parsePullRequestMergeQueue 按 enqueuedAt 过滤历史移出事件且兼容回退查询', () => {
    const filtered = parsePullRequestMergeQueue(
      {
        data: {
          repository: {
            nameWithOwner: 'acme/widget',
            pullRequest: {
              number: 42,
              state: 'OPEN',
              headRefOid: 'a'.repeat(40),
              baseRefName: 'main',
              isMergeQueueEnabled: true,
              isInMergeQueue: false,
              mergeQueueEntry: null,
              timelineItems: {
                nodes: [
                  {
                    __typename: 'RemovedFromMergeQueueEvent',
                    createdAt: '2026-12-23T10:00:00.000Z',
                    reason: 'FAILED_CHECKS',
                  },
                ],
              },
            },
          },
        },
      },
      {
        repository: 'https://github.com/acme/widget.git',
        slug: 'acme/widget',
        number: 42,
        enqueuedAt: '2026-12-23T11:00:00.000Z',
      },
    )
    expect(
      filtered.ok && filtered.value.state === 'observed'
        ? filtered.value.latestRemoval
        : 'unexpected',
    ).toBeUndefined()
  })

  it('push_and_pr 在 CONFLICT 诊断不含 SHA 时经 pullRequestStates 实时回查识别读写滞后（#686-3）', async () => {
    const seeded = await seedMergingTask()
    writeFileSync(join(seeded.root, 'lag-live.txt'), 'lag-live\n', 'utf8')
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Keel Test',
      GIT_AUTHOR_EMAIL: 'keel@example.com',
      GIT_COMMITTER_NAME: 'Keel Test',
      GIT_COMMITTER_EMAIL: 'keel@example.com',
    }
    execFileSync('git', ['-C', seeded.root, 'add', '-A'], { env: gitEnv })
    execFileSync('git', ['-C', seeded.root, 'commit', '-m', 'feat: lag live'], { env: gitEnv })
    const realNewHead = execFileSync('git', ['-C', seeded.root, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim()
    const baseline = (
      await asOwner((c) =>
        c.query<{ baseline_commit: string }>(
          `SELECT baseline_commit FROM managed_ticket_task WHERE id=$1`,
          [seeded.taskId],
        ),
      )
    ).rows[0]?.baseline_commit
    if (!baseline) throw new Error('missing baseline_commit')
    const realDiff = await diffDigest(seeded.root, baseline, realNewHead)
    if (!realDiff.ok) throw new Error(realDiff.error.detail)
    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_ticket_task SET status='RUNNING', current_stage='land' WHERE id=$1`,
        [seeded.taskId],
      )
      await c.query(
        `UPDATE managed_action_outbox SET status='FAILED', result='{"remoteEffectUnknown":false}'::jsonb WHERE id=$1`,
        [seeded.outboxId],
      )
      await enqueueActionIntent(c, {
        task_id: seeded.taskId,
        project_id: seeded.repoId,
        repo_id: seeded.repoId,
        remote_url: 'https://github.com/acme/widget.git',
        base_branch: 'main',
        head_branch: 'ai/mq-test',
        head_sha: realNewHead,
        diff_digest: realDiff.value,
        environment: 'production',
        reversibility: 'reversible',
        affected_resources: ['https://github.com/acme/widget.git'],
        pr_title: 'feat: lag live',
        pr_body: 'body',
        created_at: NOW,
      })
    })
    const createPr = vi
      .fn()
      .mockResolvedValue(err(makeError('CONFLICT', '开放 PR #42 的 head 与 intent 不一致')))
    const gw = await runActionGatewayOnce({
      push: {
        inspect: async () => ok({ state: 'present', headSha: realNewHead }),
        push: async () => ok({ headSha: realNewHead, created: false }),
      },
      pullRequests: {
        findExistingPullRequest: async () => ok(null),
        createPullRequest: createPr,
      },
      pullRequestStates: {
        getPullRequest: async () =>
          ok({
            number: 42,
            url: 'https://github.com/acme/widget/pull/42',
            state: 'open',
            merged: false,
            mergedAt: null,
            mergeSha: null,
            closedAt: null,
            headSha: seeded.headSha,
            baseSha: null,
            headBranch: 'ai/mq-test',
            baseBranch: 'main',
            mergeable: true,
            mergeableState: 'clean',
          }),
      },
      prReadAfterWriteBackoffMs: [0, 0],
      now: () => NOW,
    })
    expect(gw.ok).toBe(true)
    if (!gw.ok || gw.value === null) return
    expect(gw.value.status).toBe('UNCERTAIN')
    expect(createPr).toHaveBeenCalledTimes(3)
  })

  it('MANUALLY_REMOVED 出队不触发自动重新入队且不误诊 merge_group_trigger_missing（#686-9）', async () => {
    const seeded = await seedMergingTask({ hasMergeGroupWorkflow: false })
    const mqStates = {
      getPullRequest: async () =>
        ok({
          number: 42,
          url: 'https://github.com/acme/widget/pull/42',
          state: 'open' as const,
          merged: false,
          mergedAt: null,
          mergeSha: null,
          closedAt: null,
          headSha: seeded.headSha,
          baseSha: seeded.baseSha,
          headBranch: 'ai/mq-test',
          baseBranch: 'main',
          mergeable: true,
          mergeableState: 'clean',
        }),
      readPullRequestMergeQueue: async () =>
        ok({
          repository: 'https://github.com/acme/widget.git',
          number: 42,
          state: 'observed' as const,
          headSha: seeded.headSha,
          baseBranch: 'main',
          branchCapability: 'enabled' as const,
          membership: { state: 'not_queued' as const },
          mergeGroup: {
            state: 'group_unknown' as const,
            reason: 'no_exact_group_binding' as const,
          },
          latestRemoval: { createdAt: NOW, reason: 'MANUALLY_REMOVED' },
        }),
    }
    const res = await reconcileAction(seeded.outboxId, {
      push: {
        inspect: async () => ok({ state: 'present', headSha: seeded.headSha }),
        push: async () => err(makeError('PERMISSION_DENIED', 'readonly')),
      },
      pullRequests: {
        findExistingPullRequest: async () => ok(null),
        createPullRequest: async () => err(makeError('PERMISSION_DENIED', 'readonly')),
      },
      pullRequestStates: mqStates,
      now: () => NOW,
    })
    expect(res.ok).toBe(true)
    const row = (
      await asOwner((c) =>
        c.query<{ status: string; last_error: string | null }>(
          `SELECT status, last_error FROM managed_ticket_task WHERE id=$1`,
          [seeded.taskId],
        ),
      )
    ).rows[0]
    expect(row?.status).toBe('PAUSED')
    expect(row?.last_error ?? '').not.toContain('merge_group')
  })
})
