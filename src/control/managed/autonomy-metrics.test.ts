/** 轻量化只读自治运行指标回归测试（真实隔离 PostgreSQL 16）。 */

import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import { asOwner, closePool } from '../../fact/db.js'
import {
  evaluateAutonomyMetrics,
  formatAutonomyMetricsMarkdown,
  formatAutonomyMetricsText,
} from './autonomy-metrics.js'

const TEST_PACKAGE_DIGEST = 'a'.repeat(64)
const TEST_BASELINE_COMMIT = '1234567890abcdef1234567890abcdef12345678'

describe('autonomy-metrics 只读运行指标汇总', () => {
  afterAll(async () => {
    await closePool()
  })

  it('空窗口诚实返回 null 比率与 null 成本，不伪造零成本或高比率', async () => {
    const repoId = randomUUID()
    await asOwner((c) =>
      c.query(
        `INSERT INTO repo (id, provider, remote_url, default_branch, issue_label)
         VALUES ($1, 'github', $2, 'main', 'keel')`,
        [repoId, `https://github.com/acme/metrics-empty-${repoId.slice(0, 8)}.git`],
      ),
    )

    const metrics = await evaluateAutonomyMetrics({
      repoId,
      since: '2026-11-01T00:00:00.000Z',
      until: '2026-12-01T00:00:00.000Z',
      now: () => '2026-12-01T00:00:00.000Z',
    })
    expect(metrics.protocol_version).toBe('keel-autonomy-metrics-v1')
    expect(metrics.tasks).toEqual({
      total: 0,
      done: 0,
      failed: 0,
      cancelled: 0,
      waiting_human: 0,
      in_progress: 0,
      matured: 0,
      unattended_done: 0,
      unattended_rate: null,
    })
    expect(metrics.interventions).toEqual({
      total_human_decisions: 0,
      tasks_with_human_intervention: 0,
      human_interventions_per_100: null,
    })
    expect(metrics.cost_and_latency).toEqual({
      total_cost_usd: null,
      tasks_with_cost: 0,
      tasks_missing_cost: 0,
      median_duration_ms: null,
    })
    expect(formatAutonomyMetricsText(metrics)).toContain('unattended=0/0 (n/a)')
    expect(formatAutonomyMetricsMarkdown(metrics)).toContain('# Keel 自治运行指标摘要')
  })

  it('准确核算成熟分母、人工确认与手工暂停排除、缺失成本诚实暴露及窗口过滤', async () => {
    const repoId = randomUUID()
    const inWin = '2026-11-15T10:00:00.000Z'
    const inWinEnd = '2026-11-15T10:10:00.000Z'
    const outWin = '2026-10-01T00:00:00.000Z'

    const tUnattendedDone = randomUUID()
    const tPrReadyDone = randomUUID()
    const tHumanConfirmedDone = randomUUID()
    const tManualPausedDone = randomUUID()
    const tFailed = randomUUID()
    const tWaitingHuman = randomUUID()
    const tCancelled = randomUUID()
    const tInProgress = randomUUID()
    const tOutOfWindow = randomUUID()
    const reqId = randomUUID()

    await asOwner(async (c) => {
      await c.query(
        `INSERT INTO repo (id, provider, remote_url, default_branch, issue_label)
         VALUES ($1, 'github', $2, 'main', 'keel')`,
        [repoId, `https://github.com/acme/metrics-full-${repoId.slice(0, 8)}.git`],
      )
      await c.query(
        `INSERT INTO managed_package (digest, body)
         VALUES ($1, '{}'::jsonb)
         ON CONFLICT (digest) DO NOTHING`,
        [TEST_PACKAGE_DIGEST],
      )

      const insertTask = async (
        id: string,
        ticketId: string,
        status: string,
        completionTarget: string,
        createdAt: string,
        updatedAt: string,
      ) => {
        await c.query(
          `INSERT INTO managed_ticket_task (
             id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
             worktree_path, current_stage, status, completion_target, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $4, $5, '/tmp/wt', 'execute', $6, $7, $8, $9)`,
          [
            id,
            repoId,
            TEST_PACKAGE_DIGEST,
            ticketId,
            TEST_BASELINE_COMMIT,
            status,
            completionTarget,
            createdAt,
            updatedAt,
          ],
        )
      }

      // 1) 纯无人完成（DONE，含自动暂停 code 字段不应剥夺无人资格）
      await insertTask(tUnattendedDone, 'T-1', 'DONE', 'branch_ready', inWin, inWinEnd)
      await c.query(
        `INSERT INTO managed_ticket_event (task_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedTicketPaused', '{"code":"HEAD_DRIFT"}'::jsonb, $2)`,
        [tUnattendedDone, inWin],
      )
      await c.query(
        `INSERT INTO managed_ticket_stage (
           id, task_id, stage, attempt, status, package_digest, baseline_commit,
           input_commit, input_digest, usage
         ) VALUES ($1, $2, 'execute', 1, 'SUCCEEDED', $3, $4, $4, $3,
           '{"tokens_in":100,"tokens_out":50,"cost_usd":0.25,"cost_basis":"billed"}'::jsonb)`,
        [randomUUID(), tUnattendedDone, TEST_PACKAGE_DIGEST, TEST_BASELINE_COMMIT],
      )

      // 2) PR_READY + completion_target='pr_ready' 计入 done & unattended_done，但缺失成本诚实计数
      await insertTask(tPrReadyDone, 'T-2', 'PR_READY', 'pr_ready', inWin, inWinEnd)
      await c.query(
        `INSERT INTO managed_ticket_stage (
           id, task_id, stage, attempt, status, package_digest, baseline_commit,
           input_commit, input_digest, usage
         ) VALUES ($1, $2, 'execute', 1, 'SUCCEEDED', $3, $4, $4, $3,
           '{"tokens_in":10,"tokens_out":10,"cost_usd":null,"cost_basis":"unavailable"}'::jsonb)`,
        [randomUUID(), tPrReadyDone, TEST_PACKAGE_DIGEST, TEST_BASELINE_COMMIT],
      )

      // 3) DONE 但经过 human_confirmed 决策：计入 done 与 matured，不计入 unattended_done
      await insertTask(tHumanConfirmedDone, 'T-3', 'DONE', 'branch_ready', inWin, inWinEnd)
      await c.query(
        `INSERT INTO managed_decision_request (
           id, revision, idempotency_key, project_id, repo_id, managed_ticket_task_id,
           decision_key, kind, question, options, impact, action_category, input_digest, status
         ) VALUES (
           $1, 1, $2, $3, $3, $4,
           'pref.test', 'preference', 'choose?',
           '[{"id":"option-1","text":"a"},{"id":"option-2","text":"b"}]'::jsonb,
           '{"environment":"local","reversibility":"reversible","affected_resources":["src"]}'::jsonb,
           'ticket_stage', $5, 'OPEN'
         )`,
        [reqId, `idem-${reqId}`, repoId, tHumanConfirmedDone, TEST_PACKAGE_DIGEST],
      )
      await c.query(
        `INSERT INTO managed_decision_resolution (
           id, request_id, request_revision, input_digest, disposition, answer_option_id, answer,
           rationale, evidence_grade, basis_refs, actor, authority_refs, validity_conditions,
           context_digest, resolved_at
         ) VALUES (
           $1, $2, 1, $3, 'human_confirmed', 'option-1', 'a',
           'owner decided', 'E3', '[]'::jsonb, '{"type":"human","id":"owner"}'::jsonb,
           '[]'::jsonb, '[]'::jsonb, $3, $4
         )`,
        [randomUUID(), reqId, TEST_PACKAGE_DIGEST, inWin],
      )
      await c.query(
        `UPDATE managed_decision_request SET status = 'RESOLVED' WHERE id = $1 AND revision = 1`,
        [reqId],
      )

      // 4) DONE 但经过手工暂停（无 code）：不计入 unattended_done
      await insertTask(tManualPausedDone, 'T-4', 'DONE', 'branch_ready', inWin, inWinEnd)
      await c.query(
        `INSERT INTO managed_ticket_event (task_id, type, payload, occurred_at)
         VALUES ($1, 'ManagedTicketPaused', '{"reason":"manual check"}'::jsonb, $2)`,
        [tManualPausedDone, inWin],
      )

      // 5) FAILED、WAITING_HUMAN（计入 matured），CANCELLED、READY（不计入 matured），窗外 DONE（不计入）
      await insertTask(tFailed, 'T-5', 'FAILED', 'branch_ready', inWin, inWinEnd)
      await insertTask(tWaitingHuman, 'T-6', 'WAITING_HUMAN', 'branch_ready', inWin, inWinEnd)
      await insertTask(tCancelled, 'T-7', 'CANCELLED', 'branch_ready', inWin, inWinEnd)
      await insertTask(tInProgress, 'T-8', 'READY', 'branch_ready', inWin, inWinEnd)
      await insertTask(tOutOfWindow, 'T-9', 'DONE', 'branch_ready', outWin, outWin)
    })

    const metrics = await evaluateAutonomyMetrics({
      repoId,
      since: '2026-11-01T00:00:00.000Z',
      until: '2026-12-01T00:00:00.000Z',
      now: () => '2026-12-01T00:00:00.000Z',
    })

    expect(metrics.tasks.total).toBe(8)
    expect(metrics.tasks.done).toBe(4)
    expect(metrics.tasks.failed).toBe(1)
    expect(metrics.tasks.waiting_human).toBe(1)
    expect(metrics.tasks.cancelled).toBe(1)
    expect(metrics.tasks.in_progress).toBe(1)
    // matured = done(4) + failed(1) + waiting_human(1) = 6
    expect(metrics.tasks.matured).toBe(6)
    // unattended_done = T-1 + T-2 = 2
    expect(metrics.tasks.unattended_done).toBe(2)
    expect(metrics.tasks.unattended_rate).toBeCloseTo(2 / 6, 4)

    expect(metrics.interventions.total_human_decisions).toBe(1)
    expect(metrics.interventions.tasks_with_human_intervention).toBe(2)
    expect(metrics.interventions.human_interventions_per_100).toBeCloseTo((1 / 6) * 100, 2)

    expect(metrics.cost_and_latency.total_cost_usd).toBe(0.25)
    expect(metrics.cost_and_latency.tasks_with_cost).toBe(1)
    expect(metrics.cost_and_latency.tasks_missing_cost).toBe(1)
    expect(metrics.cost_and_latency.median_duration_ms).toBe(600_000)

    const text = formatAutonomyMetricsText(metrics)
    expect(text).toContain('unattended=2/6')
    expect(text).toContain('missing=1')
    const md = formatAutonomyMetricsMarkdown(metrics)
    expect(md).toContain('# Keel 自治运行指标摘要')
    expect(md).toContain('$0.2500')
  })
})
