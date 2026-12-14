import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { asOwner, closePool } from '../../fact/db.js'
import type { ProjectDecision } from '../../generated/managed.js'
import {
  answerManagedTicketDecision,
  openDecisionRequestForTicket,
  recordDelegationPolicy,
  recordProjectDecision,
  revokeProjectDecision,
  tryFulfillDecisionDeterministically,
} from './decision-store.js'
import {
  promoteHumanAnswerToProjectRule,
  queryProjectDecisionDetails,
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

  it('#553：两阶段检索不被无关 preference 规则挤出预算，且预算外冲突仍可检测并追踪审计字段', async () => {
    const { repoId } = await seedRepoAndTicket()
    const exactMatch = makeDecision(repoId, {
      decision_key: 'ticket.e2e.style',
      statement: 'E2E 文档使用中文',
      selected_option_id: 'option-1',
      options: [
        { id: 'option-1', text: '使用中文' },
        { id: 'option-2', text: '使用英文' },
      ],
      scope: {
        decision_kinds: ['preference'],
        actions: ['ticket_stage'],
        resource_selectors: ['*'],
        environments: ['local'],
        reversibilities: ['reversible'],
      },
    })
    const sameKeyDifferentEnv = makeDecision(repoId, {
      decision_key: 'ticket.e2e.style',
      version: 2,
      statement: '生产环境使用英文',
      selected_option_id: 'option-2',
      scope: {
        decision_kinds: ['preference'],
        actions: ['ticket_stage'],
        resource_selectors: ['*'],
        environments: ['production'],
        reversibilities: ['reversible'],
      },
    })
    expect((await recordProjectDecision(exactMatch)).ok).toBe(true)
    expect((await recordProjectDecision(sameKeyDifferentEnv)).ok).toBe(true)

    for (let i = 1; i <= 20; i += 1) {
      const unrelated = makeDecision(repoId, {
        decision_key: `other.rule.${i}`,
        statement: `其他排版偏好 ${i}：使用文档模板 ${i}`,
        scope: {
          decision_kinds: ['preference'],
          actions: ['ticket_stage'],
          resource_selectors: ['*'],
          environments: ['local'],
          reversibilities: ['reversible'],
        },
      })
      expect((await recordProjectDecision(unrelated)).ok).toBe(true)
    }

    const res = await retrieveActiveProjectDecisions({
      project_id: repoId,
      query: 'E2E 文档使用哪种语言\nticket.e2e.style\n文档排版偏好',
      decision_key: 'ticket.e2e.style',
      kind: 'preference',
      action_category: 'ticket_stage',
      impact: {
        environment: 'local',
        reversibility: 'reversible',
        affected_resources: ['fixture'],
      },
      options: [
        { id: 'option-1', text: '使用中文' },
        { id: 'option-2', text: '使用英文' },
      ],
      budget_entries: 8,
      budget_tokens: 4000,
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.value.escalation_reason).toBeNull()
    expect(res.value.required_decision_ids).toEqual([exactMatch.id])
    expect(res.value.decision_ids).toContain(exactMatch.id)
    expect(res.value.decision_ids).not.toContain(sameKeyDifferentEnv.id)
    expect(res.value.used_entries).toBeLessThanOrEqual(8)
    expect(res.value.omitted_count).toBeGreaterThan(0)
    expect(res.value.omitted_reasons.length).toBeGreaterThan(0)
    expect(res.value.has_conflict).toBe(false)

    // 新增同作用域冲突决定，即使预算条数只有 1，仍全量检测到冲突并记录两条依据 ID
    const conflicting = makeDecision(repoId, {
      decision_key: 'ticket.e2e.style',
      version: 3,
      statement: 'E2E 文档改用英文',
      selected_option_id: 'option-2',
      options: [
        { id: 'option-1', text: '使用中文' },
        { id: 'option-2', text: '使用英文' },
      ],
      scope: {
        decision_kinds: ['preference'],
        actions: ['ticket_stage'],
        resource_selectors: ['*'],
        environments: ['local'],
        reversibilities: ['reversible'],
      },
    })
    expect((await recordProjectDecision(conflicting)).ok).toBe(true)

    const conflictTight = await retrieveActiveProjectDecisions({
      project_id: repoId,
      query: 'E2E 文档使用哪种语言',
      decision_key: 'ticket.e2e.style',
      kind: 'preference',
      action_category: 'ticket_stage',
      impact: {
        environment: 'local',
        reversibility: 'reversible',
        affected_resources: ['fixture'],
      },
      options: [
        { id: 'option-1', text: '使用中文' },
        { id: 'option-2', text: '使用英文' },
      ],
      budget_entries: 1,
      budget_tokens: 4000,
    })
    expect(conflictTight.ok).toBe(true)
    if (!conflictTight.ok) return
    expect(conflictTight.value.has_conflict).toBe(true)
    expect(conflictTight.value.conflicting_decision_ids).toEqual(
      expect.arrayContaining([exactMatch.id, conflicting.id]),
    )
    expect(conflictTight.value.escalation_reason).not.toBeNull()
  })

  it('#558：仅本次与同范围沿用（正向/排除）、原话回查、引用追踪、替代撤销、权限与幂等恢复', async () => {
    const { repoId, taskId } = await seedRepoAndTicket()
    const task2Id = randomUUID()
    const task3Id = randomUUID()
    const digest = 'a'.repeat(64)
    await asOwner(async (c) => {
      for (const [tid, label] of [
        [task2Id, 't-2'],
        [task3Id, 't-3'],
      ] as const) {
        await c.query(
          `INSERT INTO managed_ticket_task(
            id,repo_id,package_digest,ticket_id,ticket_title,baseline_commit,
            worktree_path,current_stage,status
          ) VALUES($1,$2,$3,$4,$4,$5,'/tmp/wt','execute','WAITING_HUMAN')`,
          [tid, repoId, digest, label, 'b'.repeat(40)],
        )
      }
    })
    await recordDelegationPolicy({
      schema_version: '1.0',
      id: randomUUID(),
      policy_id: 'allow-export-558',
      version: 1,
      project_id: repoId,
      approved_by_owner: 'owner',
      approved_at: PAST,
      valid_from: PAST,
      created_at: PAST,
      rules: [
        {
          id: 'r-export-pref',
          decision_kinds: ['preference'],
          actions: ['write_file'],
          resource_selectors: ['*'],
          environments: ['local'],
          reversibility: 'reversible',
          impact_limits: {
            environments: ['local'],
            reversibilities: ['reversible'],
            max_affected_resources: 8,
          },
          budget_limits: {},
          required_evidence: [],
          required_checks: [],
          mode: 'delegated',
          default_option_id: 'option-2',
        },
      ],
    })

    // 1. 仅本次回答后，另一张同类单看不到新项目规则
    const req1 = await openDecisionRequestForTicket(
      {
        task_id: taskId,
        repo_id: repoId,
        stage: 'execute',
        attempt: 1,
        decision_key: 'export.style.once',
        kind: 'preference',
        question: '导出编码选 UTF-8 还是 GBK？',
        options: ['UTF-8', 'GBK'],
        action_category: 'write_file',
        impact: {
          environment: 'local',
          reversibility: 'reversible',
          affected_resources: ['exports/report.csv'],
        },
        workflow_digest: 'd'.repeat(64),
      },
      PAST,
    )
    expect(req1.ok).toBe(true)
    if (!req1.ok) return
    await asOwner((c) =>
      c.query(
        'UPDATE managed_ticket_task SET pending_decision_id=$2, pending_decision_revision=1 WHERE id=$1',
        [taskId, req1.value.id],
      ),
    )
    const onceAns = await answerManagedTicketDecision(req1.value.id, 1, 'option-1', NOW, {
      answerScope: 'this_time_only',
      clientRequestId: 'cli-once-1',
    })
    expect(onceAns.ok).toBe(true)
    if (!onceAns.ok) return
    expect(onceAns.value.appliedScope).toBe('this_time_only')
    expect(onceAns.value.promotionStatus).toBe('not_requested')
    const afterOnceDetails = await queryProjectDecisionDetails(repoId, {
      includeInactive: true,
      now: NOW,
    })
    expect(afterOnceDetails.ok && afterOnceDetails.value).toHaveLength(0)

    // 2. 同范围以后沿用 + 否定排除：“本项目导出一律不用旧格式 CSV”，附幂等重放与并发冲突控制
    const req2 = await openDecisionRequestForTicket(
      {
        task_id: task2Id,
        repo_id: repoId,
        stage: 'execute',
        attempt: 1,
        decision_key: 'export.format.pref',
        kind: 'preference',
        question: '导出文件采用哪种格式？',
        options: ['旧格式 CSV', '新格式 Parquet', '新格式 Arrow'],
        action_category: 'write_file',
        impact: {
          environment: 'local',
          reversibility: 'reversible',
          affected_resources: ['exports/monthly.parquet'],
        },
        workflow_digest: 'e'.repeat(64),
      },
      PAST,
    )
    expect(req2.ok).toBe(true)
    if (!req2.ok) return
    await asOwner((c) =>
      c.query(
        'UPDATE managed_ticket_task SET pending_decision_id=$2, pending_decision_revision=1 WHERE id=$1',
        [task2Id, req2.value.id],
      ),
    )

    // 旧修订版本与非法操作者不能提升
    const staleAns = await answerManagedTicketDecision(req2.value.id, 99, 'option-2', NOW, {
      answerScope: 'promote_same_scope',
    })
    expect(staleAns.ok).toBe(false)
    const nonHumanPromote = await promoteHumanAnswerToProjectRule({
      request_id: req2.value.id,
      revision: 1,
      decision_key: 'export.format.pref',
      actor: 'tianwen',
      now: NOW,
    })
    expect(nonHumanPromote.ok).toBe(false)

    // 以排除极性答复并提升（排除了 option-1 旧格式 CSV，本次仍执行 option-2 新格式 Parquet）
    const promoteExclude = await answerManagedTicketDecision(req2.value.id, 1, 'option-2', NOW, {
      answerScope: 'promote_same_scope',
      rulePolarity: 'exclude',
      excludedOptionId: 'option-1',
      statement: '本项目导出一律不用旧格式 CSV',
      actor: 'project-owner',
      clientRequestId: 'cli-promote-2',
    })
    expect(promoteExclude.ok).toBe(true)
    if (!promoteExclude.ok) return
    expect(promoteExclude.value.promotionStatus).toBe('promoted')
    const promotedDecisionId = promoteExclude.value.promotedDecision?.id ?? ''
    expect(promotedDecisionId).not.toBe('')
    expect(promoteExclude.value.promotedDecision?.scope.polarity).toBe('exclude')
    expect(promoteExclude.value.promotedDecision?.selected_option_id).toBe('option-1')

    // 同一 clientRequestId 重试：幂等返回同结果不报错；不同客户端或裸重放报 CONFLICT
    const idempotentReplay = await answerManagedTicketDecision(req2.value.id, 1, 'option-2', NOW, {
      answerScope: 'promote_same_scope',
      rulePolarity: 'exclude',
      excludedOptionId: 'option-1',
      clientRequestId: 'cli-promote-2',
    })
    expect(idempotentReplay.ok).toBe(true)
    if (idempotentReplay.ok) {
      expect(idempotentReplay.value.idempotentReplay).toBe(true)
      expect(idempotentReplay.value.promotedDecision?.id).toBe(promotedDecisionId)
    }
    const bareReplay = await answerManagedTicketDecision(req2.value.id, 1, 'option-2', NOW)
    expect(bareReplay.ok).toBe(false)
    if (!bareReplay.ok) expect(bareReplay.error.kind).toBe('CONFLICT')

    // 3. 另一张二选一同类请求：自动引用该 exclude 规则并把唯一存活业务项兑现
    const req3 = await openDecisionRequestForTicket(
      {
        task_id: task3Id,
        repo_id: repoId,
        stage: 'execute',
        attempt: 1,
        decision_key: 'export.format.pref',
        kind: 'preference',
        question: '第二张单选择导出格式？',
        options: ['旧格式 CSV', '新格式 Parquet'],
        action_category: 'write_file',
        impact: {
          environment: 'local',
          reversibility: 'reversible',
          affected_resources: ['exports/monthly.parquet'],
        },
        workflow_digest: 'f'.repeat(64),
        initial_status: 'PROCESSING',
      },
      NOW,
    )
    expect(req3.ok).toBe(true)
    if (!req3.ok) return
    await asOwner((c) =>
      c.query(
        'UPDATE managed_ticket_task SET pending_decision_id=$2, pending_decision_revision=1 WHERE id=$1',
        [task3Id, req3.value.id],
      ),
    )
    const fulfilled3 = await tryFulfillDecisionDeterministically(req3.value.id, 1, NOW)
    expect(fulfilled3.ok).toBe(true)
    expect(fulfilled3.ok && fulfilled3.value).not.toBeNull()
    if (!fulfilled3.ok || fulfilled3.value === null) return
    expect(fulfilled3.value.resolution.answer_option_id).toBe('option-2')

    // 从台账详情接口回查原话、排除项、来源与引用该决定的后续处置
    const detailsBeforeRevoke = await queryProjectDecisionDetails(repoId, { now: NOW })
    expect(detailsBeforeRevoke.ok).toBe(true)
    if (!detailsBeforeRevoke.ok) return
    const excludeDetail = detailsBeforeRevoke.value.find(
      (d) => d.decision.id === promotedDecisionId,
    )
    expect(excludeDetail?.status).toBe('active')
    expect(excludeDetail?.polarity).toBe('exclude')
    expect(excludeDetail?.target_option_text).toBe('旧格式 CSV')
    expect(excludeDetail?.decision.statement).toBe('本项目导出一律不用旧格式 CSV')
    expect(excludeDetail?.source_trace.question).toBe('导出文件采用哪种格式？')
    expect(excludeDetail?.citing_resolutions.some((c) => c.request_id === req3.value.id)).toBe(true)

    // 4. 替代规则与撤销后可继续读历史，活跃检索不再命中，且 retryScopePromotion 可恢复 partial_failed
    const supersedeReq = await openDecisionRequestForTicket(
      {
        task_id: task3Id,
        repo_id: repoId,
        stage: 'execute',
        attempt: 2,
        decision_key: 'export.format.pref',
        kind: 'preference',
        question: '确认新版默认格式？',
        options: ['旧格式 CSV', '新格式 Parquet'],
        action_category: 'write_file',
        impact: {
          environment: 'local',
          reversibility: 'reversible',
          affected_resources: ['exports/monthly.parquet'],
        },
        workflow_digest: '1'.repeat(64),
      },
      NOW,
    )
    expect(supersedeReq.ok).toBe(true)
    if (!supersedeReq.ok) return
    await asOwner((c) =>
      c.query(
        'UPDATE managed_ticket_task SET pending_decision_id=$2, pending_decision_revision=1, status=$3 WHERE id=$1',
        [task3Id, supersedeReq.value.id, 'WAITING_HUMAN'],
      ),
    )
    // 非人工 actor（如 tianwen）前置即拒绝，且不得把请求状态改写为 RESOLVED
    const nonHumanAttempt = await answerManagedTicketDecision(
      supersedeReq.value.id,
      1,
      'option-2',
      NOW,
      {
        answerScope: 'promote_same_scope',
        actor: 'tianwen',
      },
    )
    expect(nonHumanAttempt.ok).toBe(false)
    if (!nonHumanAttempt.ok) expect(nonHumanAttempt.error.kind).toBe('PERMISSION_DENIED')
    const reqStatusAfterDeny = await asOwner((c) =>
      c.query<{ status: string }>(
        'SELECT status FROM managed_decision_request WHERE id=$1 AND revision=1',
        [supersedeReq.value.id],
      ),
    )
    expect(reqStatusAfterDeny.rows[0]?.status).toBe('WAITING_HUMAN')

    // 先仅答复本次（不提升），再通过 retryScopePromotion 从已有 human_confirmed 决议补建并替代旧决定，同时检验跨环境扩权被拒绝
    const plainAns = await answerManagedTicketDecision(supersedeReq.value.id, 1, 'option-2', NOW, {
      answerScope: 'this_time_only',
    })
    expect(plainAns.ok).toBe(true)
    const retryPromote = await answerManagedTicketDecision(
      supersedeReq.value.id,
      1,
      'option-2',
      NOW,
      {
        answerScope: 'promote_same_scope',
        supersedesDecisionId: promotedDecisionId,
        statement: '统一改为新格式 Parquet',
        actor: 'project-owner',
        retryScopePromotion: true,
      },
    )
    expect(retryPromote.ok).toBe(true)
    if (!retryPromote.ok) return
    expect(retryPromote.value.promotionStatus).toBe('promoted')
    const newId = retryPromote.value.promotedDecision?.id ?? ''
    expect(newId).not.toBe('')

    // 禁止跨环境扩权
    const widenAttempt = await promoteHumanAnswerToProjectRule({
      request_id: supersedeReq.value.id,
      revision: 1,
      decision_key: 'export.format.other',
      actor: 'project-owner',
      now: NOW,
      scope: {
        decision_kinds: ['preference'],
        actions: ['write_file'],
        resource_selectors: ['exports/monthly.parquet'],
        environments: ['production'],
        reversibilities: ['reversible'],
      },
    })
    expect(widenAttempt.ok).toBe(false)

    expect((await revokeProjectDecision(newId, 'project-owner', '切回人工确认', NOW)).ok).toBe(true)
    const afterRevoke = await queryProjectDecisionDetails(repoId, {
      includeInactive: true,
      now: NOW,
    })
    expect(afterRevoke.ok).toBe(true)
    if (!afterRevoke.ok) return
    expect(afterRevoke.value.find((d) => d.decision.id === promotedDecisionId)?.status).toBe(
      'superseded',
    )
    const revokedRec = afterRevoke.value.find((d) => d.decision.id === newId)
    expect(revokedRec?.status).toBe('revoked')
    expect(revokedRec?.change_history.some((ch) => ch.change_type === 'revoked')).toBe(true)

    const activeAfterRevoke = await queryProjectDecisionDetails(repoId, {
      includeInactive: false,
      now: NOW,
    })
    expect(activeAfterRevoke.ok && activeAfterRevoke.value).toHaveLength(0)

    // approval / stop_and_wait / 受保护路径提升直接拒绝
    const approvalReq = await openDecisionRequestForTicket(
      {
        task_id: taskId,
        repo_id: repoId,
        stage: 'land',
        attempt: 1,
        decision_key: 'merge.confirm',
        kind: 'approval',
        question: '确认合入 .github/workflows/ci.yml 吗？',
        options: ['批准合入', '停止并等待人工处理'],
        action_category: 'deploy_release',
        impact: {
          environment: 'production',
          reversibility: 'irreversible',
          affected_resources: ['.github/workflows/ci.yml'],
        },
        workflow_digest: '2'.repeat(64),
      },
      NOW,
    )
    expect(approvalReq.ok).toBe(true)
    if (!approvalReq.ok) return
    await asOwner((c) =>
      c.query(
        'UPDATE managed_ticket_task SET pending_decision_id=$2, pending_decision_revision=1, status=$3 WHERE id=$1',
        [taskId, approvalReq.value.id, 'WAITING_HUMAN'],
      ),
    )
    const blockedPromote = await answerManagedTicketDecision(
      approvalReq.value.id,
      1,
      'option-1',
      NOW,
      {
        answerScope: 'promote_same_scope',
        actor: 'project-owner',
      },
    )
    expect(blockedPromote.ok).toBe(false)
    if (!blockedPromote.ok) expect(blockedPromote.error.kind).toBe('PERMISSION_DENIED')
  })
})
