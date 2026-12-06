import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { asOwner, closePool } from '../../fact/db.js'
import type { ProjectDecision } from '../../generated/managed.js'
import {
  answerManagedTicketDecision,
  openDecisionRequestForTicket,
  recordProjectDecision,
  revokeProjectDecision,
} from './decision-store.js'
import {
  promoteHumanAnswerToProjectRule,
  retrieveActiveProjectDecisions,
} from './project-decision-query.js'

const PAST = '2026-11-01T00:00:00.000Z'
const NOW = '2026-11-11T00:00:00.000Z'
const FUTURE = '2027-12-01T00:00:00.000Z'

beforeEach(async () => {
  await asOwner((c) => c.query('TRUNCATE repo, managed_package RESTART IDENTITY CASCADE'))
})

afterAll(closePool)

async function seedRepoAndTicket(): Promise<{ readonly repoId: string; readonly taskId: string }> {
  const repoId = randomUUID()
  const taskId = randomUUID()
  const digest = 'a'.repeat(64)
  await asOwner(async (c) => {
    await c.query(
      `INSERT INTO repo(id,provider,remote_url,default_branch) VALUES($1,'local',$2,'main')`,
      [repoId, `file:///tmp/${repoId}`],
    )
    await c.query(`INSERT INTO managed_package(digest,body) VALUES($1,'{}'::jsonb)`, [digest])
    await c.query(
      `INSERT INTO managed_ticket_task(
        id,repo_id,package_digest,ticket_id,ticket_title,baseline_commit,
        worktree_path,current_stage,status
      ) VALUES($1,$2,$3,'t-1','test ticket',$4,'/tmp/wt','execute','WAITING_HUMAN')`,
      [taskId, repoId, digest, 'b'.repeat(40)],
    )
  })
  return { repoId, taskId }
}

function makeDecision(projectId: string, over: Partial<ProjectDecision> = {}): ProjectDecision {
  return {
    schema_version: '1.0',
    id: randomUUID(),
    project_id: projectId,
    decision_key: 'report.language',
    version: 1,
    statement: '报告使用中文。',
    selected_option_id: 'option-1',
    options: [
      { id: 'option-1', text: '中文' },
      { id: 'option-2', text: '英文' },
    ],
    scope: {
      decision_kinds: ['preference'],
      actions: ['write_file'],
      resource_selectors: ['docs/*'],
      environments: ['local'],
      reversibilities: ['reversible'],
    },
    source_type: 'owner_confirmed',
    source_ref: `owner:${randomUUID()}`,
    created_by: 'owner',
    valid_from: PAST,
    created_at: PAST,
    ...over,
  }
}

describe('project-decision-query', () => {
  it('直接查询有效规则，排除已撤销、未生效与已过期规则并施加预算上限', async () => {
    const { repoId } = await seedRepoAndTicket()
    const active = makeDecision(repoId, {
      decision_key: 'report.language',
      statement: '使用中文报告',
    })
    const revoked = makeDecision(repoId, { decision_key: 'revoked.rule', statement: '已撤销规则' })
    const future = makeDecision(repoId, {
      decision_key: 'future.rule',
      valid_from: FUTURE,
      statement: '未来规则',
    })
    const expired = makeDecision(repoId, {
      decision_key: 'expired.rule',
      valid_until: '2026-11-05T00:00:00.000Z',
      statement: '已过期规则',
    })

    for (const d of [active, revoked, future, expired]) {
      const rec = await recordProjectDecision(d)
      expect(rec.ok).toBe(true)
    }
    const rev = await revokeProjectDecision(revoked.id, 'owner', 'no longer valid', NOW)
    expect(rev.ok).toBe(true)

    const retrieved = await retrieveActiveProjectDecisions({
      project_id: repoId,
      query: 'report language docs',
      decision_key: 'report.language',
      kind: 'preference',
      action_category: 'write_file',
      impact: {
        environment: 'local',
        reversibility: 'reversible',
        affected_resources: ['docs/guide.md'],
      },
      budget_entries: 4,
      budget_tokens: 4000,
    })

    expect(retrieved.ok).toBe(true)
    if (!retrieved.ok) return
    expect(retrieved.value.escalation_reason).toBeNull()
    expect(retrieved.value.decision_ids).toEqual([active.id])
    expect(retrieved.value.entries[0]?.applicable).toBe(true)
    expect(retrieved.value.entries[0]?.match_reason).toBe('exact_key')

    // 关键规则超出 token 预算时触发 escalation，不静默截断
    const tight = await retrieveActiveProjectDecisions({
      project_id: repoId,
      query: 'report',
      decision_key: 'report.language',
      budget_tokens: 10,
    })
    expect(tight.ok).toBe(true)
    if (tight.ok) expect(tight.value.escalation_reason).toContain('超出预算')
  })

  it('人工确认答案可幂等提升为项目规则且冲突 key 报错', async () => {
    const { repoId, taskId } = await seedRepoAndTicket()
    const opened = await openDecisionRequestForTicket(
      {
        task_id: taskId,
        repo_id: repoId,
        stage: 'execute',
        attempt: 1,
        decision_key: 'docs.style',
        kind: 'preference',
        question: '选择文档风格',
        options: ['简洁', '详细'],
        action_category: 'write_file',
        impact: {
          environment: 'local',
          reversibility: 'reversible',
          affected_resources: ['docs/a.md'],
        },
        workflow_digest: 'c'.repeat(64),
      },
      PAST,
    )
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    await asOwner((c) =>
      c.query(
        `UPDATE managed_ticket_task SET pending_decision_id=$2, pending_decision_revision=1 WHERE id=$1`,
        [taskId, opened.value.id],
      ),
    )
    const answered = await answerManagedTicketDecision(opened.value.id, 1, 'option-1', NOW)
    expect(answered.ok).toBe(true)

    const promoted = await promoteHumanAnswerToProjectRule({
      request_id: opened.value.id,
      revision: 1,
      decision_key: 'docs.style',
      actor: 'local-operator',
      now: NOW,
    })
    expect(promoted.ok).toBe(true)
    if (!promoted.ok) return
    expect(promoted.value.selected_option_id).toBe('option-1')
    expect(promoted.value.statement).toBe('简洁')

    const replay = await promoteHumanAnswerToProjectRule({
      request_id: opened.value.id,
      revision: 1,
      decision_key: 'docs.style',
      actor: 'local-operator',
      now: NOW,
    })
    expect(replay.ok && replay.value.id).toBe(promoted.value.id)

    const conflict = await promoteHumanAnswerToProjectRule({
      request_id: opened.value.id,
      revision: 1,
      decision_key: 'docs.other',
      actor: 'local-operator',
      now: NOW,
    })
    expect(conflict.ok).toBe(false)
    if (!conflict.ok) expect(conflict.error.kind).toBe('CONFLICT')
  })
})
