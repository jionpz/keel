import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { asOwner, closePool } from '../../fact/db.js'
import { sha256CanonicalJson, sha256Text } from '../../shared/canonical-json.js'
import { evaluateAutonomyMetrics, formatAutonomyMetricsText } from './autonomy-metrics.js'
import {
  formatOriginalIssueManifestMarkdown,
  formatOriginalIssueManifestText,
  reconcileOriginalIssueManifest,
} from './original-issue-metrics.js'

const BASE_COMMIT = 'a'.repeat(40)
const CONFIG_DIGEST = 'b'.repeat(64)
const PKG_DIGEST = sha256CanonicalJson({ kind: 'original-issue-metrics-test' })

async function seedRepo(remoteUrl = 'https://github.com/acme/demo.git'): Promise<string> {
  const repoId = randomUUID()
  await asOwner(async (c) => {
    await c.query(
      `INSERT INTO repo (id, provider, remote_url, default_branch)
       VALUES ($1, 'github', $2, 'main')`,
      [repoId, remoteUrl],
    )
    await c.query(
      `INSERT INTO managed_package (digest, body)
       VALUES ($1, $2::jsonb)
       ON CONFLICT (digest) DO NOTHING`,
      [PKG_DIGEST, JSON.stringify({ kind: 'original-issue-metrics-test' })],
    )
  })
  return repoId
}

async function seedWorkflowWithTask(input: {
  readonly repoId: string
  readonly externalIssue: string | null
  readonly status:
    | 'ROUTING'
    | 'READY'
    | 'RUNNING'
    | 'WAITING_HUMAN'
    | 'WAITING_GATEWAY'
    | 'PR_READY'
    | 'PAUSED'
    | 'DONE'
    | 'FAILED'
    | 'CANCELLED'
  readonly target?: 'branch_ready' | 'pr_ready' | 'merged'
  readonly specSyncStatus?: 'pending' | 'complete' | 'incomplete' | 'closed' | 'failed'
  readonly graphVersion?: number
  readonly createdAt: string
  readonly updatedAt: string
  readonly nodes?: number
  readonly archivedNodes?: number
  readonly rootVerified?: boolean
  readonly costUsd?: number | string | null
  readonly costUnavailable?: boolean
  readonly secondStageUnavailable?: boolean
  readonly hadHumanDecision?: boolean
  readonly parentWorkflowId?: string
}): Promise<string> {
  const wfId = randomUUID()
  const target = input.target ?? 'merged'
  const graphVersion = input.graphVersion ?? 1
  const nodeCount = input.nodes ?? (graphVersion === 0 ? 0 : 1)
  const archivedCount = input.archivedNodes ?? (input.status === 'DONE' ? nodeCount : 0)

  await asOwner(async (c) => {
    await c.query(
      `INSERT INTO managed_workflow (
         id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
         request, scope_paths, external_issue, completion_target, status,
         current_graph_version, spec_sync_status, created_at, updated_at
       )
       VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, '["*"]'::jsonb, $8, $9, $10,
         $11, $12, $13::timestamptz, $14::timestamptz
       )`,
      [
        wfId,
        input.repoId,
        PKG_DIGEST,
        CONFIG_DIGEST,
        BASE_COMMIT,
        `/tmp/keel-oi-${wfId}`,
        `Issue ${input.externalIssue ?? 'child'}`,
        input.externalIssue,
        target,
        input.status,
        graphVersion,
        input.specSyncStatus ?? 'complete',
        input.createdAt,
        input.updatedAt,
      ],
    )
    if (input.parentWorkflowId !== undefined) {
      await c.query(
        `INSERT INTO managed_workflow_event (workflow_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedWorkflowBound', $2::jsonb, $3::timestamptz)`,
        [wfId, JSON.stringify({ parentWorkflowId: input.parentWorkflowId }), input.createdAt],
      )
    }
    if (graphVersion >= 1) {
      const plan = { schema_version: '1.0', size: 'S', rationale: 'test', tickets: [] }
      await c.query(
        `INSERT INTO managed_workflow_graph (workflow_id, version, plan_digest, plan, status, created_at, committed_at)
         VALUES ($1, $2, $3, $4::jsonb, 'COMMITTED', $5::timestamptz, $5::timestamptz)`,
        [wfId, graphVersion, sha256CanonicalJson(plan), JSON.stringify(plan), input.createdAt],
      )
    }
    for (let i = 0; i < nodeCount; i += 1) {
      const taskId = randomUUID()
      const nodeId = randomUUID()
      const taskStatus =
        i < archivedCount
          ? target === 'merged'
            ? 'MERGED'
            : 'DONE'
          : input.status === 'WAITING_HUMAN'
            ? 'WAITING_HUMAN'
            : 'READY'
      await c.query(
        `INSERT INTO managed_ticket_task (
           id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
           worktree_path, current_stage, status, completion_target, created_at, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'land', $8, $9, $10::timestamptz, $11::timestamptz)`,
        [
          taskId,
          input.repoId,
          PKG_DIGEST,
          `T-${wfId.slice(0, 6)}-${i}`,
          `node ${i}`,
          BASE_COMMIT,
          `/tmp/keel-oi-wt-${taskId}`,
          taskStatus,
          target,
          input.createdAt,
          input.updatedAt,
        ],
      )
      await c.query(
        `INSERT INTO managed_workflow_node (
           id, workflow_id, graph_version, node_key, ticket_id, ticket_title, ticket_size,
           depends_on, scope_paths, acceptance, status, ticket_task_id, created_at, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, 'S', '[]'::jsonb, '["*"]'::jsonb, '["ok"]'::jsonb, $7, $8, $9::timestamptz, $10::timestamptz)`,
        [
          nodeId,
          wfId,
          graphVersion,
          `n${i + 1}`,
          `T-${wfId.slice(0, 6)}-${i}`,
          `node ${i}`,
          i < archivedCount ? 'ARCHIVED' : 'READY',
          taskId,
          input.createdAt,
          input.updatedAt,
        ],
      )
      if (i === 0 && (input.costUsd !== undefined || input.costUnavailable === true)) {
        const usage =
          input.costUnavailable === true
            ? { tokens_in: 100, cost_basis: 'unavailable' }
            : input.costUsd === null
              ? null
              : { tokens_in: 100, cost_usd: input.costUsd, cost_basis: 'billed' }
        await c.query(
          `INSERT INTO managed_ticket_stage (
             id, task_id, stage, attempt, status, package_digest, baseline_commit,
             input_commit, input_digest, usage, started_at, ended_at
           )
           VALUES ($1, $2, 'execute', 1, 'SUCCEEDED', $3, $4, $4, $5, $6::jsonb, $7::timestamptz, $8::timestamptz)`,
          [
            randomUUID(),
            taskId,
            PKG_DIGEST,
            BASE_COMMIT,
            'c'.repeat(64),
            usage === null ? null : JSON.stringify(usage),
            input.createdAt,
            input.updatedAt,
          ],
        )
      }
      if (i === 0 && input.secondStageUnavailable === true) {
        await c.query(
          `INSERT INTO managed_ticket_stage (
             id, task_id, stage, attempt, status, package_digest, baseline_commit,
             input_commit, input_digest, usage, started_at, ended_at
           )
           VALUES ($1, $2, 'verify', 1, 'SUCCEEDED', $3, $4, $4, $5, $6::jsonb, $7::timestamptz, $8::timestamptz)`,
          [
            randomUUID(),
            taskId,
            PKG_DIGEST,
            BASE_COMMIT,
            'e'.repeat(64),
            JSON.stringify({ tokens_in: 50, cost_basis: 'unavailable' }),
            input.createdAt,
            input.updatedAt,
          ],
        )
      }
      if (i === 0 && input.hadHumanDecision === true) {
        const reqId = randomUUID()
        await c.query(
          `INSERT INTO managed_decision_request (
             id, revision, idempotency_key, project_id, repo_id, managed_ticket_task_id,
             decision_key, kind, question, options, impact, action_category, input_digest, status, created_at
           )
           VALUES ($1, 1, $2, $3, $3, $4, 'human.gate', 'approval', '确认？',
                   '[{"id":"option-1","text":"批准"},{"id":"option-2","text":"否决"}]'::jsonb,
                   '{}'::jsonb, 'merge_pr.redline', $5, 'OPEN', $6::timestamptz)`,
          [reqId, `req:${reqId}`, input.repoId, taskId, 'd'.repeat(64), input.createdAt],
        )
        await c.query(
          `INSERT INTO managed_decision_resolution (
             id, request_id, request_revision, input_digest, disposition, answer_option_id, answer,
             rationale, evidence_grade, basis_refs, actor, authority_refs, validity_conditions,
             context_digest, resolved_at
           )
           VALUES (
             $1, $2, 1, $3, 'human_confirmed', 'option-1', '批准',
             'owner decided', 'E3', '[]'::jsonb, '{"type":"human","id":"owner"}'::jsonb,
             '[]'::jsonb, '[]'::jsonb, $3, $4::timestamptz
           )`,
          [randomUUID(), reqId, 'd'.repeat(64), input.updatedAt],
        )
        await c.query(
          `UPDATE managed_decision_request SET status = 'RESOLVED' WHERE id = $1 AND revision = 1`,
          [reqId],
        )
      }
    }
    if (input.rootVerified === true) {
      await c.query(
        `INSERT INTO managed_workflow_event (workflow_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedWorkflowRootVerificationPassed', $2::jsonb, $3::timestamptz)`,
        [
          wfId,
          JSON.stringify({
            status: 'PASSED',
            graph_version: 1,
            ledger_revision: 1,
            completion_target: target,
          }),
          input.updatedAt,
        ],
      )
    }
  })
  return wfId
}

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

describe('按原始 Issue 口径指标与固定清单对账（P0.1）', () => {
  it('重试、拆单与子工作流绝不虚增成功数，且诚实暴露未接入、证据缺口与成本缺失率', async () => {
    const repoId = await seedRepo('https://github.com/acme/alpha.git')

    // 原单 #1：先失败一次，再重试并拆成 3 个节点全部归档 + 根验收通过（含子工作流）→ 仍只计 1 单 delivered(merged)！
    await seedWorkflowWithTask({
      repoId,
      externalIssue: 'acme/alpha#1',
      status: 'FAILED',
      target: 'merged',
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:10:00.000Z',
      costUsd: 0.25,
    })
    const wf1Latest = await seedWorkflowWithTask({
      repoId,
      externalIssue: 'acme/alpha#1',
      status: 'DONE',
      target: 'merged',
      nodes: 3,
      archivedNodes: 3,
      rootVerified: true,
      createdAt: '2026-12-10T00:15:00.000Z',
      updatedAt: '2026-12-10T01:00:00.000Z',
      costUsd: 0.75,
    })
    // 挂在 wf1Latest 下的重规划子工作流（真实运行时 external_issue 为 NULL）不应单独再算一张原单，但其成本必须汇总到原单 #1
    await seedWorkflowWithTask({
      repoId,
      externalIssue: null,
      status: 'DONE',
      target: 'merged',
      rootVerified: true,
      parentWorkflowId: wf1Latest,
      costUsd: 0.5,
      createdAt: '2026-12-10T00:20:00.000Z',
      updatedAt: '2026-12-10T00:40:00.000Z',
    })

    // 原单 #2：pr_ready 完成且有人工确认决议（成本缺失），按 pr_ready 分列且不计入 unattended_delivered
    await seedWorkflowWithTask({
      repoId,
      externalIssue: 'acme/alpha#2',
      status: 'DONE',
      target: 'pr_ready',
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:30:00.000Z',
      costUnavailable: true,
      hadHumanDecision: true,
    })

    // 原单 #3：虽然被标为 DONE，但 spec_sync_status = 'incomplete' → 严禁计为 delivered，必须暴露 evidence_gaps！
    await seedWorkflowWithTask({
      repoId,
      externalIssue: 'acme/alpha#3',
      status: 'DONE',
      target: 'merged',
      specSyncStatus: 'incomplete',
      rootVerified: true,
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:20:00.000Z',
      costUsd: 0.5,
    })

    // 原单 #4：排队等待并发槽（尚未建工作流）
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo_issue_intake_status (
           repo_id, issue_number, issue_title, status, reason, blocker_numbers, first_seen_at, updated_at
         ) VALUES ($1, 4, 'queued issue', 'queued_capacity', 'slots full', '[]'::jsonb, $2::timestamptz, $2::timestamptz)`,
        [repoId, '2026-12-10T00:05:00.000Z'],
      ),
    )

    // 原单 #5：完全未接入（既无 workflow 也无 intake 投影）→ 清单对账必须报告 not_ingested

    const report = await reconcileOriginalIssueManifest(
      {
        batch_started_at: '2026-12-10T00:00:00.000Z',
        entries: [
          { repo_id: repoId, issue_number: 1, expected_completion_target: 'merged' },
          // 重复清单条目必须被去重忽略
          { remote_url: 'https://github.com/acme/alpha.git', issue_number: 1 },
          { repo_id: repoId, issue_number: 2, expected_completion_target: 'pr_ready' },
          { repo_id: repoId, issue_number: 3, expected_completion_target: 'merged' },
          { repo_id: repoId, issue_number: 4, expected_completion_target: 'merged' },
          { repo_id: repoId, issue_number: 5, expected_completion_target: 'merged' },
        ],
      },
      { now: () => '2026-12-10T02:00:00.000Z' },
    )

    expect(report.manifest_total).toBe(5)
    expect(report.duplicate_manifest_entries_ignored).toBe(1)
    expect(report.summary).toEqual({
      delivered: 2,
      delivered_by_target: { merged: 1, pr_ready: 1, branch_ready: 0 },
      unattended_delivered: 1,
      delivery_rate: 0.4,
      unattended_delivery_rate: 0.2,
      not_ingested: 1,
      queued_capacity: 1,
      blocked_dependency: 0,
      filtered_out: 0,
      in_progress: 1, // #3 因 spec_sync_incomplete 不得算 delivered
      waiting_human: 0,
      paused: 0,
      failed: 0,
      cancelled: 0,
      evidence_gaps: 1,
      spec_sync_incomplete: 1,
    })

    const item1 = report.items.find((i) => i.issue_number === 1)
    expect(item1).toMatchObject({
      disposition: 'delivered',
      workflow_count: 2,
      cost_usd: 1.5, // 0.25(首次失败) + 0.75(重试主工作流) + 0.50(external_issue=NULL 子工作流)
      duration_ms: 3_600_000,
      had_human_intervention: false,
      root_verification_passed: true,
    })
    const item3 = report.items.find((i) => i.issue_number === 3)
    expect(item3?.disposition).toBe('in_progress')
    expect(item3?.evidence_gaps).toContain('spec_sync_incomplete')
    const item5 = report.items.find((i) => i.issue_number === 5)
    expect(item5?.disposition).toBe('not_ingested')
    expect(item5?.evidence_gaps).toEqual([])
    expect(report.summary.evidence_gaps).toBe(
      report.items.filter((item) => item.evidence_gaps.length > 0).length,
    )

    expect(report.throughput).toEqual({
      wall_clock_hours: 2,
      delivered_per_hour: 1,
      merged_per_hour: 0.5,
    })
    expect(report.cost_and_latency.total_cost_usd).toBe(2)
    expect(report.cost_and_latency.issues_with_cost).toBe(2)
    expect(report.cost_and_latency.issues_missing_cost).toBe(1)
    expect(report.cost_and_latency.cost_missing_rate).toBeCloseTo(1 / 3, 4)
    expect(report.cost_and_latency.max_wait_ms).toBe(7_200_000)

    expect(formatOriginalIssueManifestText(report)).toContain('delivered: 2/5 (40.0%)')
    expect(formatOriginalIssueManifestMarkdown(report)).toContain('not_ingested=1')

    // 同时核验 evaluateAutonomyMetrics 窗口口径已包含 original_issues（分母 = 4 已发现原单）
    const autonomy = await evaluateAutonomyMetrics({
      repoId,
      since: '2026-12-09T00:00:00.000Z',
      until: '2026-12-10T02:00:00.000Z',
    })
    expect(autonomy.original_issues?.total).toBe(4)
    expect(autonomy.original_issues?.delivered).toBe(2)
    expect(autonomy.original_issues?.spec_sync_incomplete).toBe(1)
    expect(formatAutonomyMetricsText(autonomy)).toContain('original_issues: delivered=2/4')
  })

  it('严查无图 DONE 证据缺口、同单部分成本缺失并集分母、子工作流人工介入上卷与多宿主同名仓消歧', async () => {
    const githubRepoId = await seedRepo('https://github.com/acme/shared.git')
    const gheRepoId = await seedRepo('https://ghe.example.com/acme/shared.git')

    // 1) 无图无节点的空壳 DONE（graph_version=0）严禁算 delivered，必须进入 evidence_gaps
    await seedWorkflowWithTask({
      repoId: githubRepoId,
      externalIssue: 'acme/shared#10',
      status: 'DONE',
      target: 'pr_ready',
      graphVersion: 0,
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:10:00.000Z',
    })

    // 2) 单张原单同时包含：科学计数法已计费阶段(1e-2) + 成本缺失阶段(unavailable) + 子工作流人工确认决议
    //    → 成本并集分母为 1（cost_missing_rate 必须为 1.0 而非 0.5），且子工作流人工介入必须阻止计入 unattended_delivered
    const parentWf = await seedWorkflowWithTask({
      repoId: gheRepoId,
      externalIssue: 'acme/shared#11',
      status: 'DONE',
      target: 'pr_ready',
      costUsd: '1e-2',
      secondStageUnavailable: true,
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:20:00.000Z',
    })
    await seedWorkflowWithTask({
      repoId: gheRepoId,
      externalIssue: null,
      status: 'DONE',
      target: 'pr_ready',
      parentWorkflowId: parentWf,
      hadHumanDecision: true,
      createdAt: '2026-12-10T00:05:00.000Z',
      updatedAt: '2026-12-10T00:15:00.000Z',
    })

    const report = await reconcileOriginalIssueManifest(
      {
        batch_started_at: '2026-12-10T00:00:00.000Z',
        entries: [
          { repo_id: githubRepoId, issue_number: 10 },
          // 带宿主前缀可精确命中 ghe.example.com
          { external_issue: 'ghe.example.com/acme/shared#11', issue_number: 11 },
          // 同名 slug 存在两个宿主时，无宿主前缀不得静默错配给任意一仓
          { external_issue: 'acme/shared#11', issue_number: 11 },
          // 非法 UUID 与超出 int4 上限的 issue_number 不会触发 PG 类型转换异常
          { repo_id: 'not-a-uuid', issue_number: 12 },
          { repo_id: githubRepoId, issue_number: 9_999_999_999 },
        ],
      },
      { now: () => '2026-12-10T01:00:00.000Z' },
    )

    // 越界 issue_number=9_999_999_999 被过滤，剩余 4 条有效清单项
    expect(report.manifest_total).toBe(4)

    const bareDone = report.items.find((i) => i.repo_id === githubRepoId && i.issue_number === 10)
    expect(bareDone?.disposition).toBe('in_progress')
    expect(bareDone?.evidence_gaps).toContain('unarchived_nodes_on_done_workflow')

    const gheItem = report.items.find((i) => i.repo_id === gheRepoId && i.issue_number === 11)
    expect(gheItem?.disposition).toBe('delivered')
    expect(gheItem?.had_human_intervention).toBe(true)
    expect(gheItem?.cost_usd).toBeCloseTo(0.01, 6)
    expect(gheItem?.cost_missing).toBe(true)
    expect(report.summary.delivered).toBe(1)
    expect(report.summary.unattended_delivered).toBe(0)
    expect(report.cost_and_latency.issues_with_cost).toBe(1)
    expect(report.cost_and_latency.issues_missing_cost).toBe(1)
    // 并集分母 = 1（同一原单既 has_cost 又 missing_cost），缺失率必须为 1.0 而非 0.5
    expect(report.cost_and_latency.cost_missing_rate).toBe(1)

    const ambiguousItem = report.items.find(
      (i) => i.repo_id === null && i.external_issue === 'acme/shared#11',
    )
    expect(ambiguousItem?.disposition).toBe('not_ingested')
  })

  it('报告需求同步新鲜度：最老未核对时间与变更生效延迟 P50/P95/P99', async () => {
    const repoId = await seedRepo('https://github.com/acme/freshness.git')
    const wfOld = await seedWorkflowWithTask({
      repoId,
      externalIssue: 'acme/freshness#1',
      status: 'RUNNING',
      target: 'merged',
      specSyncStatus: 'complete',
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:30:00.000Z',
    })
    const wfRecent = await seedWorkflowWithTask({
      repoId,
      externalIssue: 'acme/freshness#2',
      status: 'RUNNING',
      target: 'merged',
      specSyncStatus: 'incomplete',
      createdAt: '2026-12-10T00:20:00.000Z',
      updatedAt: '2026-12-10T00:30:00.000Z',
    })

    await asOwner(async (c) => {
      await c.query(
        `UPDATE managed_workflow
         SET spec_sync_state = '{"status":"complete","last_complete_synced_at":"2026-12-10T00:10:00.000Z"}'::jsonb
         WHERE id = $1`,
        [wfOld],
      )
      // 插入 3 条规范变更生效记录，延迟分别为 10s、30s、90s
      await c.query(
        `INSERT INTO managed_spec_supplement (
           id, repo_id, workflow_id, issue_number, source_kind, comment_id,
           author_login, body, body_digest, comment_created_at, phase_applied, applied_at
         ) VALUES
           (gen_random_uuid(), $1, $2, 1, 'comment', 101, 'owner', 'c1', $4, '2026-12-10T00:15:00.000Z', 'pre_pr', '2026-12-10T00:15:10.000Z'),
           (gen_random_uuid(), $1, $2, 1, 'comment', 102, 'owner', 'c2', $5, '2026-12-10T00:20:00.000Z', 'pre_pr', '2026-12-10T00:20:30.000Z'),
           (gen_random_uuid(), $1, $3, 2, 'comment', 103, 'owner', 'c3', $6, '2026-12-10T00:25:00.000Z', 'pre_pr', '2026-12-10T00:26:30.000Z')`,
        [repoId, wfOld, wfRecent, sha256Text('c1'), sha256Text('c2'), sha256Text('c3')],
      )
    })

    const report = await reconcileOriginalIssueManifest(
      {
        batch_started_at: '2026-12-10T00:00:00.000Z',
        entries: [
          { repo_id: repoId, issue_number: 1 },
          { repo_id: repoId, issue_number: 2 },
        ],
      },
      { now: () => '2026-12-10T01:00:00.000Z' },
    )

    expect(report.spec_sync_freshness).toEqual({
      active_tracked_workflows: 2,
      incomplete_or_failed_workflows: 1,
      oldest_unverified_at: '2026-12-10T00:10:00.000Z',
      oldest_unverified_age_ms: 3_000_000,
      spec_changes_applied: 3,
      spec_change_apply_p50_ms: 30_000,
      spec_change_apply_p95_ms: 84_000,
      spec_change_apply_p99_ms: 88_800,
    })
    expect(formatOriginalIssueManifestText(report)).toContain('apply_p99_ms=88800')
    expect(formatOriginalIssueManifestMarkdown(report)).toContain('P99=88800ms')

    const autonomy = await evaluateAutonomyMetrics({
      repoId,
      since: '2026-12-10T00:00:00.000Z',
      until: '2026-12-10T01:00:00.000Z',
    })
    expect(autonomy.original_issues?.spec_sync_freshness.spec_change_apply_p99_ms).toBe(88_800)
    expect(autonomy.original_issues?.spec_sync_freshness.oldest_unverified_at).toBe(
      '2026-12-10T00:10:00.000Z',
    )
    expect(formatAutonomyMetricsText(autonomy)).toContain('spec_apply_p99_ms=88800')
  })
})
