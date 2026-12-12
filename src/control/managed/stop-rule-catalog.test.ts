import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { asOwner, asRole, closePool } from '../../fact/db.js'
import { sha256Text } from '../../shared/canonical-json.js'
import { openDecisionRequestForTicket } from './decision-store.js'
import { evaluateHumanReevalTrigger, type HumanEscalationReevalState } from './escalation-policy.js'
import { projectManagedTicketLifecycle, projectManagedWorkflowLifecycle } from './state-machine.js'
import { STOP_RULE_CATALOG, summarizeStopRuleCatalog } from './stop-rule-catalog.js'
import { resetSupervisorScanCursor, selectAnomalyCandidates } from './supervisor-scanner.js'

const NOW = '2026-12-12T10:00:00.000Z'

beforeEach(async () => {
  resetSupervisorScanCursor()
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

describe('停机规则全量台账与双端遮挡/假阳性复现 (#500)', () => {
  it('每条规则来源路径真实存在、ID 唯一且无未归属悬空项', () => {
    const ids = new Set<string>()
    for (const entry of STOP_RULE_CATALOG) {
      expect(ids.has(entry.id)).toBe(false)
      ids.add(entry.id)
      expect(entry.consumers.length).toBeGreaterThan(0)
      for (const consumer of entry.consumers) {
        const fullPath = resolve(process.cwd(), consumer.file)
        expect(existsSync(fullPath), `${entry.id} 引用文件不存在: ${consumer.file}`).toBe(true)
      }
      if (entry.status === 'assigned_to_step') {
        expect(entry.assignedStep).toBeGreaterThanOrEqual(502)
        expect(entry.assignedStep).toBeLessThanOrEqual(513)
      } else if (entry.status === 'pending_step_16') {
        expect(entry.assignedStep).toBe(514)
      } else if (entry.status === 'proven_in_498') {
        expect(entry.assignedStep).toBe(498)
      } else {
        expect(entry.status).toBe('display_only_excluded')
      }
    }

    const summary = summarizeStopRuleCatalog()
    expect(summary.total).toBeGreaterThanOrEqual(17)
    expect(summary.unassigned).toBe(0)
    expect(summary.provenIn498).toBe(4)
    expect(summary.displayOnlyExcluded).toBe(1)
  })

  it('双端遮挡复现（SR-002）：SQL pushdown 与锁内策略必须协同，单端未放开仍会拦截', async () => {
    const prior: HumanEscalationReevalState = {
      request_id: '00000000-0000-4000-8000-000000000001',
      last_evaluated_revision: 1,
      repo_config_tag: 'repo-1',
      policy_epoch_tag: 'pol-1',
      fact_epoch_tag: 'fact-1',
      sql_epoch_tag: 'stale-sql-epoch',
      reeval_count: 3,
      deterministic_recheck_count: 10,
      last_evaluated_at: '2026-12-12T00:00:00.000Z',
      last_deterministic_recheck_at: '2026-12-12T00:00:00.000Z',
      recheck_after: null,
      last_attribution: 'missing_or_denied_authority',
      last_owner_only: false,
      last_reason: 'missing authority',
    }

    // 1. 仅 SQL 选中但锁内策略按 conservative（或未放开计数）求值时，依然返回 none
    expect(
      evaluateHumanReevalTrigger({
        prior,
        requestId: prior.request_id,
        repoConfigTag: 'repo-1',
        policyEpochTag: 'pol-1',
        factEpochTag: 'fact-2',
        nowIso: NOW,
        highAutonomy: false,
      }),
    ).toBe('none')

    // 2. 高自治且两端同步放开时可复查；同一事实与人工已确认保护反例仍被拦截
    expect(
      evaluateHumanReevalTrigger({
        prior,
        requestId: prior.request_id,
        repoConfigTag: 'repo-1',
        policyEpochTag: 'pol-1',
        factEpochTag: 'fact-2',
        nowIso: NOW,
        highAutonomy: true,
      }),
    ).toBe('deterministic_fact_recheck')
    expect(
      evaluateHumanReevalTrigger({
        prior,
        requestId: prior.request_id,
        repoConfigTag: 'repo-1',
        policyEpochTag: 'pol-1',
        factEpochTag: 'fact-2',
        nowIso: NOW,
        highAutonomy: true,
        hasHumanConfirmed: true,
      }),
    ).toBe('none')

    // 3. 在真实 PostgreSQL 验证 selectAnomalyCandidates SQL pushdown 对 high_autonomy vs conservative 的双向筛查
    const seedTask = async (preset: 'high_autonomy' | 'conservative', slug: string) =>
      asOwner(async (c) => {
        const repoId = randomUUID()
        const taskId = randomUUID()
        const digest = sha256Text(`pkg-${slug}`)
        await c.query(
          `INSERT INTO repo(id, provider, remote_url, default_branch, local_path, autonomy_preset)
           VALUES($1, 'github', $2, 'main', $3, $4)`,
          [repoId, `https://github.com/test/${slug}.git`, `/tmp/stop-catalog-${slug}`, preset],
        )
        await c.query(`INSERT INTO managed_package(digest, body) VALUES($1, '{}'::jsonb)`, [digest])
        await c.query(
          `INSERT INTO managed_ticket_task(
             id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
             worktree_path, current_stage, status, completion_target,
             attempts, max_attempts, handoff
           ) VALUES($1, $2, $3, $4, $5, $6, $7, 'land', 'WAITING_HUMAN', 'branch_ready', 1, 30, '{}'::jsonb)`,
          [
            taskId,
            repoId,
            digest,
            `JT-${slug}`,
            `SQL 遮挡验证 ${slug}`,
            'a'.repeat(40),
            `/tmp/stop-catalog-wt-${slug}`,
          ],
        )
        const opened = await openDecisionRequestForTicket(
          {
            task_id: taskId,
            repo_id: repoId,
            stage: 'land',
            attempt: 1,
            decision_key: 'ticket.land.approval',
            kind: 'approval',
            question: '需要确认',
            options: ['approve', 'reject'],
            action_category: 'merge_pr',
            impact: {
              environment: 'production',
              reversibility: 'reversible',
              affected_resources: ['src/a.ts'],
            },
            workflow_digest: digest,
            initial_status: 'WAITING_HUMAN',
          },
          '2026-12-12T00:00:00.000Z',
          c,
        )
        if (!opened.ok) throw opened.error
        await c.query(
          `UPDATE managed_ticket_task
           SET pending_decision_id=$2, pending_decision_revision=$3,
               handoff=$4::jsonb
           WHERE id=$1`,
          [
            taskId,
            opened.value.id,
            opened.value.revision,
            JSON.stringify({
              supervision: {
                human_reeval: {
                  request_id: opened.value.id,
                  last_evaluated_revision: opened.value.revision,
                  reeval_count: 3,
                  deterministic_recheck_count: 10,
                  sql_epoch_tag: 'stale-sql-epoch',
                  last_deterministic_recheck_at: '2026-12-12T00:00:00.000Z',
                },
              },
            }),
          ],
        )
        return { repoId, taskId }
      })

    const high = await seedTask('high_autonomy', 'sr002-high')
    const cons = await seedTask('conservative', 'sr002-cons')

    const [highScan, consScan] = await asRole('keel_control', async (c) => {
      const stubDeps = {
        now: () => NOW,
        decide: async () => {
          throw new Error('unused')
        },
      }
      const h = await selectAnomalyCandidates(c, stubDeps, {
        repoId: high.repoId,
        taskId: high.taskId,
      })
      const co = await selectAnomalyCandidates(c, stubDeps, {
        repoId: cons.repoId,
        taskId: cons.taskId,
      })
      return [h, co] as const
    })

    expect(highScan.candidates.map((c) => c.task.id)).toEqual([high.taskId])
    expect(consScan.candidates).toEqual([])
  })

  it('只读展示层投影剔除假阳性（SR-017）：技术冷却 PAUSED 归类为 WAITING 而非停机', () => {
    const cooldownView = projectManagedTicketLifecycle({
      status: 'PAUSED',
      completionTarget: 'merged',
      lastError: 'ADAPTIVE_RESCUE_COOLDOWN: waiting rate limit reset',
    })
    expect(cooldownView.lifecycle).toBe('WAITING')
    expect(cooldownView.responsibleParty).toBe('tianwen_supervisor')

    const manualPauseView = projectManagedTicketLifecycle({
      status: 'PAUSED',
      completionTarget: 'merged',
      lastError: 'PAUSED_BY_USER',
      hasOperatorPause: true,
    })
    expect(manualPauseView.lifecycle).toBe('PAUSED')
    expect(manualPauseView.responsibleParty).toBe('owner')

    const budgetView = projectManagedTicketLifecycle({
      status: 'PAUSED',
      completionTarget: 'merged',
      lastError: 'OWNER_BUDGET_EXHAUSTED: max_cost_usd',
    })
    expect(budgetView.lifecycle).toBe('NEEDS_OWNER')
    expect(budgetView.responsibleParty).toBe('owner')

    const wfWaiting = projectManagedWorkflowLifecycle('PAUSED', 'REPLAN_CHILD_WORKFLOW:child-1')
    expect(wfWaiting.lifecycle).toBe('WAITING')
  })
})
