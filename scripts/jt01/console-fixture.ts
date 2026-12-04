import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PoolClient } from 'pg'
import { asOwnerTx, closePool } from '../../src/fact/db.js'
import { sha256CanonicalJson } from '../../src/shared/canonical-json.js'

const DATABASE_PATTERN = /^keel_jt01_console_[a-z0-9_]+$/
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])
const REQUIRED_TABLES = [
  'repo',
  'managed_package',
  'managed_delegation_policy',
  'managed_workflow',
  'managed_workflow_graph',
  'managed_workflow_node',
  'managed_ticket_task',
  'managed_ticket_stage',
  'managed_ticket_event',
  'managed_decision_request',
  'managed_tianwen_proposal',
  'managed_action_intent',
  'managed_execution_permit',
  'managed_action_outbox',
  'managed_check_target',
  'managed_workflow_evidence',
  'repo_issue_intake_status',
]

const SAMPLE_PATCH = `diff --git a/src/export/date-range.ts b/src/export/date-range.ts
--- a/src/export/date-range.ts
+++ b/src/export/date-range.ts
@@ -6,3 +6,5 @@
 export function normalizeDateRange(range: ExportRange): ExportRange {
-  return range
+  const from = range.from ? new Date(range.from).toISOString() : undefined
+  const to = range.to ? new Date(range.to).toISOString() : undefined
+  return { from, to }
 }
`

function fail(message: string): never {
  throw new Error(message)
}

function databaseTarget(): string {
  const raw = process.env.KEEL_DATABASE_URL
  if (raw === undefined || raw === '') {
    fail('KEEL_DATABASE_URL 未设置；本脚本拒绝回退到 DATABASE_URL 或默认 keel_dev')
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    fail('KEEL_DATABASE_URL 不是合法 URL')
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    fail('KEEL_DATABASE_URL 必须是 postgres:// 或 postgresql://')
  }
  if (url.search !== '' || url.hash !== '') {
    fail('KEEL_DATABASE_URL 不允许 query 或 hash')
  }
  if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    fail('KEEL_DATABASE_URL 必须指向 localhost')
  }
  const database = url.pathname.replace(/^\//, '')
  if (!DATABASE_PATTERN.test(database)) {
    fail('数据库名必须是 keel_jt01_console_*，且不得使用 keel_dev / keel_test')
  }
  return database
}

function repositoryTarget(): { branch: string; baselineCommit: string } {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
  const branch = execFileSync('git', ['-C', root, 'rev-parse', '--abbrev-ref', 'HEAD'], {
    encoding: 'utf8',
  }).trim()
  const commit = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim()
  return {
    branch: branch && branch !== 'HEAD' ? branch : 'main',
    baselineCommit: /^[a-f0-9]{40}$/.test(commit) ? commit : 'a'.repeat(40),
  }
}

async function insertTicketEvent(
  c: PoolClient,
  taskId: string,
  type: string,
  payload: Record<string, unknown>,
  occurredAt: string,
): Promise<void> {
  await c.query(
    `INSERT INTO managed_ticket_event (task_id, type, payload, occurred_at)
     VALUES ($1, $2, $3::jsonb, $4)`,
    [taskId, type, JSON.stringify(payload), occurredAt],
  )
}

async function seedBoundPrTarget(
  c: PoolClient,
  input: {
    readonly taskId: string
    readonly repoId: string
    readonly policyId: string
    readonly remoteUrl: string
    readonly baseBranch: string
    readonly headBranch: string
    readonly headSha: string
    readonly diffDigest: string
    readonly prNumber: number
    readonly prUrl: string
    readonly targetStatus: 'PENDING' | 'CHECKING' | 'READY' | 'FAILED'
    readonly failureKind?: 'CHECK_RED' | 'CHECK_TIMEOUT' | 'BLOCKED' | null
    readonly lastError?: string | null
    readonly now: string
    readonly deadlineAt: string
  },
): Promise<{ readonly intentId: string; readonly permitId: string; readonly targetId: string }> {
  const intentId = randomUUID()
  const permitId = randomUUID()
  const outboxId = randomUUID()
  const targetId = randomUUID()
  const requiredChecks = JSON.stringify(['ci/unit', 'ci/typecheck'])

  await c.query(
    `INSERT INTO managed_action_intent (
       id, task_id, project_id, repo_id, action, remote_url, base_branch, head_branch,
       head_sha, diff_digest, environment, reversibility, affected_resources, pr_title, pr_body,
       idempotency_key, created_at
     ) VALUES ($1,$2,$3,$3,'push_and_pr',$4,$5,$6,$7,$8,'production','reversible','["repo"]'::jsonb,
               $9,'Managed fixture PR body',$10,$11)`,
    [
      intentId,
      input.taskId,
      input.repoId,
      input.remoteUrl,
      input.baseBranch,
      input.headBranch,
      input.headSha,
      input.diffDigest,
      `feat: fixture PR #${input.prNumber}`,
      `intent:${intentId}`,
      input.now,
    ],
  )

  await c.query(
    `INSERT INTO managed_execution_permit (
       id, action_intent_id, project_id, repo_id, action, authorization_kind,
       authorization_id, authorization_version, authorization_rule_id, authorization_digest,
       authorization_epoch, task_control_generation, budget, expected_sha, diff_digest, target_digest,
       required_checks, environment, status, idempotency_key, issued_at, expires_at
     ) VALUES ($1,$2,$3,$3,'push_and_pr','delegation_policy',$4,1,'rule-default',$5,
               0,0,'{}'::jsonb,$6,$7,$8,$9::jsonb,'production','CONSUMED',$10,$11,$12)`,
    [
      permitId,
      intentId,
      input.repoId,
      input.policyId,
      '1'.repeat(64),
      input.headSha,
      input.diffDigest,
      '2'.repeat(64),
      requiredChecks,
      `permit:${permitId}`,
      input.now,
      input.deadlineAt,
    ],
  )

  await c.query(
    `INSERT INTO managed_action_outbox (
       id, action_intent_id, status, permit_id, remote_kind, remote_id, remote_url, result,
       created_at, updated_at
     ) VALUES ($1,$2,'SUCCEEDED',$3,'pull_request',$4,$5,$6::jsonb,$7,$7)`,
    [
      outboxId,
      intentId,
      permitId,
      String(input.prNumber),
      input.prUrl,
      JSON.stringify({ prNumber: input.prNumber, prUrl: input.prUrl, headSha: input.headSha }),
      input.now,
    ],
  )

  await c.query(
    `INSERT INTO managed_check_target (
       id, action_intent_id, permit_id, task_id, project_id, repo_id, remote_url,
       base_branch, head_branch, head_sha, diff_digest, authorization_id, authorization_version,
       pr_number, pr_url, required_checks, status, failure_kind, last_error,
       evidence_digest, deadline_at, created_at, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$5,$6,$7,$8,$9,$10,$11,1,$12,$13,$14::jsonb,$15,$16,$17,$18,$19,$20,$20)`,
    [
      targetId,
      intentId,
      permitId,
      input.taskId,
      input.repoId,
      input.remoteUrl,
      input.baseBranch,
      input.headBranch,
      input.headSha,
      input.diffDigest,
      input.policyId,
      input.prNumber,
      input.prUrl,
      requiredChecks,
      input.targetStatus,
      input.failureKind ?? null,
      input.lastError ?? null,
      input.targetStatus === 'READY' ? '3'.repeat(64) : null,
      input.deadlineAt,
      input.now,
    ],
  )

  return { intentId, permitId, targetId }
}

async function seed(
  database: string,
  repoInfo: { branch: string; baselineCommit: string },
): Promise<void> {
  const baseMs = Date.now() - 90 * 60 * 1000
  const at = (minutes: number): string => new Date(baseMs + minutes * 60 * 1000).toISOString()

  const repoId = randomUUID()
  const policyId = randomUUID()
  const pkgDigest = 'c'.repeat(64)
  const configDigest = 'd'.repeat(64)
  const remoteUrl = 'https://github.com/acme/keel-demo.git'

  // 场景 ID 规划
  const wfRunningId = randomUUID()
  const nodeRunningId = randomUUID()
  const taskRunningId = randomUUID()

  const wfDecisionId = randomUUID()
  const nodeDecisionId = randomUUID()
  const taskDecisionId = randomUUID()
  const decisionReqId = randomUUID()

  const wfRedlineId = randomUUID()
  const nodeRedlineId = randomUUID()
  const taskRedlineId = randomUUID()
  const redlineReqId = randomUUID()

  const wfPausedId = randomUUID()
  const nodePausedPrId = randomUUID()
  const nodeFailedId = randomUUID()
  const taskPausedPrId = randomUUID()
  const taskFailedNodeId = randomUUID()

  const wfChecksFailedId = randomUUID()
  const nodeChecksFailedId = randomUUID()
  const taskChecksFailedId = randomUUID()

  const wfAutoMergeId = randomUUID()
  const nodeAutoMergeId = randomUUID()
  const taskAutoMergeId = randomUUID()

  const wfDoneId = randomUUID()
  const nodeDoneId = randomUUID()
  const taskDoneId = randomUUID()

  await asOwnerTx(async (c) => {
    const current = await c.query<{ name: string }>('SELECT current_database() AS name')
    if (current.rows[0]?.name !== database) {
      fail(`连接到的数据库是 ${current.rows[0]?.name ?? '(unknown)'}，不是 ${database}`)
    }
    const missing = await c.query<{ name: string }>(
      `SELECT t.name FROM unnest($1::text[]) AS t(name)
       WHERE to_regclass('public.' || t.name) IS NULL`,
      [REQUIRED_TABLES],
    )
    if (missing.rows.length > 0) {
      fail(`数据库 ${database} 缺少表：${missing.rows.map((r) => r.name).join(', ')}；请先运行迁移`)
    }

    await c.query(
      `INSERT INTO repo (id, provider, remote_url, default_branch, issue_writeback, created_at)
       VALUES ($1, 'github', $2, $3, 'comment', $4)`,
      [repoId, remoteUrl, repoInfo.branch, at(0)],
    )

    await c.query(
      `INSERT INTO managed_package (digest, body, created_at)
       VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (digest) DO NOTHING`,
      [pkgDigest, JSON.stringify({ name: 'ux-fixture-pkg', version: '1.0.0' }), at(0)],
    )

    await c.query(
      `INSERT INTO managed_delegation_policy (
         id, policy_id, version, project_id, approved_by_owner, approved_at, valid_from, rules, created_at
       ) VALUES ($1, 'default', 1, $2, 'owner', $3, $3, '[{"id":"rule-default"}]'::jsonb, $3)`,
      [policyId, repoId, at(0)],
    )

    // ------------------------------------------------------------------
    // 1. 进行中工作项：含已通过阶段收据、工作区 Diff、token/cost 与实时进度事件
    // ------------------------------------------------------------------
    await c.query(
      `INSERT INTO managed_ticket_task (
         id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
         worktree_path, current_stage, status, completion_target, attempts, max_attempts,
         created_at, updated_at
       ) VALUES ($1,$2,$3,'T-101','导出报表支持按日期区间筛选',$4,'/tmp/keel-wt/t-101',
                 'review','RUNNING','pr_ready',3,30,$5,$6)`,
      [taskRunningId, repoId, pkgDigest, repoInfo.baselineCommit, at(5), at(88)],
    )
    await c.query(
      `INSERT INTO managed_workflow (
         id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
         request, scope_paths, external_issue, completion_target, status, current_graph_version,
         created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,'/tmp/keel-wt','支持导出按日期区间过滤且不传参数时保持全量兼容',
                 '["src/export"]'::jsonb,'acme/keel-demo#101','pr_ready','RUNNING',1,$6,$7)`,
      [wfRunningId, repoId, pkgDigest, configDigest, repoInfo.baselineCommit, at(5), at(88)],
    )
    await c.query(
      `INSERT INTO managed_workflow_graph (workflow_id, version, plan_digest, plan, created_at, committed_at)
       VALUES ($1, 1, $2, '{"summary":"单节点直接开发验证"}'::jsonb, $3, $3)`,
      [wfRunningId, 'e'.repeat(64), at(5)],
    )
    await c.query(
      `INSERT INTO managed_workflow_node (
         id, workflow_id, graph_version, node_key, ticket_id, external_issue, ticket_title,
         ticket_size, depends_on, scope_paths, acceptance, status, ticket_task_id, created_at, updated_at
       ) VALUES ($1,$2,1,'n-101','T-101','acme/keel-demo#101','导出报表支持按日期区间筛选',
                 'S','[]'::jsonb,'["src/export"]'::jsonb,'["支持可选 date_from/date_to","零破坏回归"]'::jsonb,
                 'RUNNING',$3,$4,$5)`,
      [nodeRunningId, wfRunningId, taskRunningId, at(5), at(88)],
    )

    const runningStages = [
      {
        stage: 'execute',
        attempt: 1,
        status: 'SUCCEEDED',
        inCommit: repoInfo.baselineCommit,
        outCommit: 'b111111111111111111111111111111111111111',
        started: at(10),
        ended: at(25),
        tokensIn: 12420,
        tokensOut: 6000,
        cost: 0.042,
        result: {
          claim: '在导出参数归一化层补充 ISO 日期区间转换逻辑，保持无参数全量导出兼容。',
          summary: '在导出参数归一化层补充 ISO 日期区间转换逻辑。',
          patch: SAMPLE_PATCH,
        },
        evidence: {
          patch: SAMPLE_PATCH,
          files_changed: [{ path: 'src/export/date-range.ts', change: 'modified' }],
        },
      },
      {
        stage: 'verify',
        attempt: 1,
        status: 'SUCCEEDED',
        inCommit: 'b111111111111111111111111111111111111111',
        outCommit: 'b111111111111111111111111111111111111111',
        started: at(26),
        ended: at(34),
        tokensIn: 4300,
        tokensOut: 1850,
        cost: 0.015,
        result: {
          claim: '执行导出区间与边界回归检查，全部 14 项测试通过。',
          summary: '日期区间边界与向后兼容测试全部通过（14 passed）。',
        },
        evidence: null,
      },
      {
        stage: 'review',
        attempt: 1,
        status: 'RUNNING',
        inCommit: 'b111111111111111111111111111111111111111',
        outCommit: null,
        started: at(80),
        ended: null,
        tokensIn: 2400,
        tokensOut: 800,
        cost: 0.008,
        result: {
          summary: '正在审查日期边界解析逻辑与异常处理测试覆盖。',
        },
        evidence: null,
      },
    ] as const
    for (const s of runningStages) {
      await c.query(
        `INSERT INTO managed_ticket_stage (
           id, task_id, stage, attempt, status, package_digest, baseline_commit,
           input_commit, output_commit, input_digest, output_digest, evidence_digest,
           result, evidence, usage, started_at, ended_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15::jsonb,$16,$17)`,
        [
          randomUUID(),
          taskRunningId,
          s.stage,
          s.attempt,
          s.status,
          pkgDigest,
          repoInfo.baselineCommit,
          s.inCommit,
          s.outCommit,
          '1'.repeat(64),
          s.outCommit ? '2'.repeat(64) : null,
          s.outCommit ? '3'.repeat(64) : null,
          JSON.stringify(s.result),
          s.evidence ? JSON.stringify(s.evidence) : null,
          JSON.stringify({ tokens_in: s.tokensIn, tokens_out: s.tokensOut, cost_usd: s.cost }),
          s.started,
          s.ended,
        ],
      )
    }
    await insertTicketEvent(
      c,
      taskRunningId,
      'ManagedTicketStageStarted',
      { stage: 'execute', attempt: 1, summary: '开始执行开发实现' },
      at(10),
    )
    await insertTicketEvent(
      c,
      taskRunningId,
      'ManagedTicketStageCompleted',
      { stage: 'execute', attempt: 1, outputCommit: 'b111111111111111111111111111111111111111' },
      at(25),
    )
    await insertTicketEvent(
      c,
      taskRunningId,
      'ManagedTicketStageStarted',
      { stage: 'verify', attempt: 1 },
      at(26),
    )
    await insertTicketEvent(
      c,
      taskRunningId,
      'ManagedTicketStageCompleted',
      { stage: 'verify', attempt: 1 },
      at(34),
    )
    await insertTicketEvent(
      c,
      taskRunningId,
      'ManagedTicketStageStarted',
      { stage: 'review', attempt: 1 },
      at(80),
    )
    await insertTicketEvent(
      c,
      taskRunningId,
      'ManagedTicketProgress',
      { stage: 'review', attempt: 1, message: '运行日期区间边界单测套件', summary: '测试运行中' },
      at(88),
    )

    // ------------------------------------------------------------------
    // 2. 待人工裁决工作项：附带天问建议与清晰选项说明
    // ------------------------------------------------------------------
    await c.query(
      `INSERT INTO managed_ticket_task (
         id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
         worktree_path, current_stage, status, completion_target, attempts, max_attempts,
         created_at, updated_at
       ) VALUES ($1,$2,$3,'T-102','统一 API 错误码兼容旧版客户端',$4,'/tmp/keel-wt/t-102',
                 'execute','WAITING_HUMAN','pr_ready',2,30,$5,$6)`,
      [taskDecisionId, repoId, pkgDigest, repoInfo.baselineCommit, at(15), at(82)],
    )
    await c.query(
      `INSERT INTO managed_workflow (
         id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
         request, scope_paths, external_issue, completion_target, status, current_graph_version,
         created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,'/tmp/keel-wt',
                 '请统一导出接口错误响应结构；\n\n## 目标与验收\n- 新版客户端返回标准 RFC 9457 字段\n- 确认是否需要同时保留旧版 error_code 字段',
                 '["src/api"]'::jsonb,'acme/keel-demo#102','pr_ready','WAITING_HUMAN',1,$6,$7)`,
      [wfDecisionId, repoId, pkgDigest, configDigest, repoInfo.baselineCommit, at(15), at(82)],
    )
    await c.query(
      `INSERT INTO managed_workflow_graph (workflow_id, version, plan_digest, plan, created_at, committed_at)
       VALUES ($1, 1, $2, '{}'::jsonb, $3, $3)`,
      [wfDecisionId, 'e'.repeat(64), at(15)],
    )
    await c.query(
      `INSERT INTO managed_workflow_node (
         id, workflow_id, graph_version, node_key, ticket_id, external_issue, ticket_title,
         ticket_size, depends_on, scope_paths, acceptance, status, ticket_task_id, created_at, updated_at
       ) VALUES ($1,$2,1,'n-102','T-102','acme/keel-demo#102','统一 API 错误码兼容旧版客户端',
                 'S','[]'::jsonb,'["src/api"]'::jsonb,'["向后兼容策略经确认落地"]'::jsonb,
                 'WAITING_HUMAN',$3,$4,$5)`,
      [nodeDecisionId, wfDecisionId, taskDecisionId, at(15), at(82)],
    )

    const decisionOptions = [
      {
        id: 'compat_dual',
        text: '双写兼容字段（同时返回标准 code 与 legacy_code）',
        consequence: '零破坏兼容存量移动端，两个小版本后再下线',
      },
      {
        id: 'strict_rfc',
        text: '仅返回标准错误结构（需通知调用方升级）',
        consequence: '结构最简洁，但旧版本 App 会解析失败',
      },
    ]
    const decisionQuestion = '旧版客户端仍在解析 error_code 字段，本次是否双写保留兼容？'
    const decisionImpact = {
      environment: 'staging',
      reversibility: 'reversible',
      affected_resources: ['src/api/error-mapper.ts'],
    }
    const decisionInputDigest = sha256CanonicalJson({
      decision_key: 'api.error-compat',
      question: decisionQuestion,
      options: decisionOptions,
      impact: decisionImpact,
    })

    await c.query(
      `INSERT INTO managed_decision_request (
         id, revision, idempotency_key, project_id, repo_id, managed_ticket_task_id,
         decision_key, kind, question, options, suggested_option_id, constraints,
         missing_information, impact, action_category, input_digest, status, created_at, updated_at
       ) VALUES ($1,1,$2,$3,$3,$4,'api.error-compat','preference',$5,$6::jsonb,'compat_dual',
                 '["不能破坏线上既有积分商城回调"]'::jsonb,'["历史客户端版本占比统计"]'::jsonb,
                 $7::jsonb,'design.clarify',$8,'WAITING_HUMAN',$9,$9)`,
      [
        decisionReqId,
        `dec:${decisionReqId}`,
        repoId,
        taskDecisionId,
        decisionQuestion,
        JSON.stringify(decisionOptions),
        JSON.stringify(decisionImpact),
        decisionInputDigest,
        at(82),
      ],
    )
    await c.query(
      `UPDATE managed_ticket_task
       SET pending_decision_id = $1, pending_decision_revision = 1
       WHERE id = $2`,
      [decisionReqId, taskDecisionId],
    )
    await c.query(
      `INSERT INTO managed_tianwen_proposal (
         id, request_id, request_revision, input_digest, payload, created_at
       ) VALUES ($1,$2,1,$3,$4::jsonb,$5)`,
      [
        randomUUID(),
        decisionReqId,
        decisionInputDigest,
        JSON.stringify({
          schema_version: '1.0',
          request_id: decisionReqId,
          request_revision: 1,
          input_digest: decisionInputDigest,
          recommendation: 'answer',
          answer_option_id: 'compat_dual',
          rationale:
            '仓库近期客户端兼容策略优先选择平滑双写方案，后续再通过观测流量安全下线旧字段。',
          claimed_evidence_grade: 'E2',
          basis_refs: [],
          observed_fact_refs: ['ticket:T-102', 'scope:src/api'],
          assumptions: ['存量移动端版本仍在调用旧错误字段'],
          alternatives: ['strict_rfc: 仅保留标准结构并推动客户端强制升级'],
          unresolved_conflicts: [],
          missing_authority: [],
        }),
        at(82),
      ],
    )

    // ------------------------------------------------------------------
    // 3. PR 红线待合并裁决工作项：测试 approve / rework（自动聚焦）/ reject 语义按钮
    // ------------------------------------------------------------------
    const redlineSha = '4444444444444444444444444444444444444444'
    await c.query(
      `INSERT INTO managed_ticket_task (
         id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
         worktree_path, current_stage, status, completion_target, attempts, max_attempts,
         handoff, created_at, updated_at
       ) VALUES ($1,$2,$3,'T-103','鉴权中间件支持多租户会话隔离',$4,'/tmp/keel-wt/t-103',
                 'land','WAITING_HUMAN','merged',4,30,$5::jsonb,$6,$7)`,
      [
        taskRedlineId,
        repoId,
        pkgDigest,
        repoInfo.baselineCommit,
        JSON.stringify({
          redline_downgrade: {
            pr_number: 248,
            pr_url: 'https://github.com/acme/keel-demo/pull/248',
            head_sha: redlineSha,
            reasons: ['命中受保护路径 src/auth/**'],
          },
        }),
        at(20),
        at(86),
      ],
    )
    await c.query(
      `INSERT INTO managed_workflow (
         id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
         request, scope_paths, external_issue, completion_target, status, current_graph_version,
         created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,'/tmp/keel-wt',
                 '调整鉴权中间件实现多租户隔离并自动合并',
                 '["src/auth"]'::jsonb,'acme/keel-demo#103','merged','WAITING_HUMAN',1,$6,$7)`,
      [wfRedlineId, repoId, pkgDigest, configDigest, repoInfo.baselineCommit, at(20), at(86)],
    )
    await c.query(
      `INSERT INTO managed_workflow_graph (workflow_id, version, plan_digest, plan, created_at, committed_at)
       VALUES ($1, 1, $2, '{}'::jsonb, $3, $3)`,
      [wfRedlineId, 'e'.repeat(64), at(20)],
    )
    await c.query(
      `INSERT INTO managed_workflow_node (
         id, workflow_id, graph_version, node_key, ticket_id, external_issue, ticket_title,
         ticket_size, depends_on, scope_paths, acceptance, status, ticket_task_id, created_at, updated_at
       ) VALUES ($1,$2,1,'n-103','T-103','acme/keel-demo#103','鉴权中间件支持多租户会话隔离',
                 'M','[]'::jsonb,'["src/auth"]'::jsonb,'["租户会话隔离互不串号"]'::jsonb,
                 'WAITING_HUMAN',$3,$4,$5)`,
      [nodeRedlineId, wfRedlineId, taskRedlineId, at(20), at(86)],
    )
    await seedBoundPrTarget(c, {
      taskId: taskRedlineId,
      repoId,
      policyId,
      remoteUrl,
      baseBranch: repoInfo.branch,
      headBranch: 'ai/t-103',
      headSha: redlineSha,
      diffDigest: '5'.repeat(64),
      prNumber: 248,
      prUrl: 'https://github.com/acme/keel-demo/pull/248',
      targetStatus: 'READY',
      now: at(85),
      deadlineAt: at(180),
    })
    await c.query(
      `INSERT INTO managed_ticket_stage (
         id, task_id, stage, attempt, status, package_digest, baseline_commit,
         input_commit, output_commit, input_digest, output_digest, evidence_digest,
         result, usage, started_at, ended_at
       ) VALUES ($1,$2,'review',1,'SUCCEEDED',$3,$4,$4,$5,$6,$6,$7,$8::jsonb,$9::jsonb,$10,$11)`,
      [
        randomUUID(),
        taskRedlineId,
        pkgDigest,
        repoInfo.baselineCommit,
        redlineSha,
        '1'.repeat(64),
        '3'.repeat(64),
        JSON.stringify({ claim: '多租户会话隔离评审通过，准备提交受控合并。' }),
        JSON.stringify({ tokens_in: 9500, tokens_out: 3100, cost_usd: 0.028 }),
        at(70),
        at(84),
      ],
    )
    const redlineOptions = [
      { id: 'approve', text: '批准合并 PR #248' },
      { id: 'rework', text: '带修改意见退回返工' },
      { id: 'reject', text: '否决并关闭 PR' },
    ]
    const redlineQuestion = 'PR #248 全部 CI 通过，但命中受保护路径 src/auth/**，请确认是否合并。'
    const redlineImpact = {
      environment: 'production',
      reversibility: 'partially_reversible',
      affected_resources: ['src/auth/session.ts'],
    }
    await c.query(
      `INSERT INTO managed_decision_request (
         id, revision, idempotency_key, project_id, repo_id, managed_ticket_task_id,
         decision_key, kind, question, options, suggested_option_id, constraints,
         missing_information, impact, action_category, input_digest, status, created_at, updated_at
       ) VALUES ($1,1,$2,$3,$3,$4,'merge.redline','approval',$5,$6::jsonb,'approve',
                 '[]'::jsonb,'[]'::jsonb,$7::jsonb,'merge_pr.redline',$8,'WAITING_HUMAN',$9,$9)`,
      [
        redlineReqId,
        `dec:${redlineReqId}`,
        repoId,
        taskRedlineId,
        redlineQuestion,
        JSON.stringify(redlineOptions),
        JSON.stringify(redlineImpact),
        sha256CanonicalJson({
          decision_key: 'merge.redline',
          question: redlineQuestion,
          options: redlineOptions,
          impact: redlineImpact,
        }),
        at(86),
      ],
    )
    await c.query(
      `UPDATE managed_ticket_task
       SET pending_decision_id = $1, pending_decision_revision = 1
       WHERE id = $2`,
      [redlineReqId, taskRedlineId],
    )

    // ------------------------------------------------------------------
    // 4. PAUSED（已绑 PR）+ FAILED 节点工作流：测试「同步 PR 状态」与「重试工作流 / 节点」
    // ------------------------------------------------------------------
    await c.query(
      `INSERT INTO managed_ticket_task (
         id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
         worktree_path, current_stage, status, completion_target, attempts, max_attempts,
         last_error, created_at, updated_at
       ) VALUES
       ($1,$2,$3,'T-104','优化控制台构建分包策略',$4,'/tmp/keel-wt/t-104',
        'land','PAUSED','pr_ready',2,30,'推送后网络超时，等待对账确认 PR 状态',$5,$6),
       ($7,$2,$3,'T-104B','补充构建产物回归检查',$4,'/tmp/keel-wt/t-104b',
        'verify','PAUSED','pr_ready',2,30,'临时容器拉取超时（待工作流重试）',$5,$6)`,
      [
        taskPausedPrId,
        repoId,
        pkgDigest,
        repoInfo.baselineCommit,
        at(25),
        at(75),
        taskFailedNodeId,
      ],
    )
    await c.query(
      `INSERT INTO managed_workflow (
         id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
         request, scope_paths, external_issue, completion_target, status, current_graph_version,
         last_error, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,'/tmp/keel-wt','拆包构建优化与依赖清理',
                 '["web/"]'::jsonb,'acme/keel-demo#104','pr_ready','PAUSED',1,
                 '节点 n-104b 执行失败待重试',$6,$7)`,
      [wfPausedId, repoId, pkgDigest, configDigest, repoInfo.baselineCommit, at(25), at(75)],
    )
    await c.query(
      `INSERT INTO managed_workflow_graph (workflow_id, version, plan_digest, plan, created_at, committed_at)
       VALUES ($1, 1, $2, '{}'::jsonb, $3, $3)`,
      [wfPausedId, 'e'.repeat(64), at(25)],
    )
    await c.query(
      `INSERT INTO managed_workflow_node (
         id, workflow_id, graph_version, node_key, ticket_id, external_issue, ticket_title,
         ticket_size, depends_on, scope_paths, acceptance, status, ticket_task_id, last_error, created_at, updated_at
       ) VALUES
       ($1,$2,1,'n-104a','T-104','acme/keel-demo#104','优化控制台构建分包策略',
        'S','[]'::jsonb,'["web/vite.config.ts"]'::jsonb,'["chunk 体积下降"]'::jsonb,
        'WAITING_GATEWAY',$3,NULL,$4,$5),
       ($6,$2,1,'n-104b','T-104B',NULL,'补充构建产物回归检查',
        'XS','["n-104a"]'::jsonb,'["scripts/"]'::jsonb,'["包检查通过"]'::jsonb,
        'FAILED',$7,'临时容器拉取超时',$4,$5)`,
      [nodePausedPrId, wfPausedId, taskPausedPrId, at(25), at(75), nodeFailedId, taskFailedNodeId],
    )
    await c.query(
      `INSERT INTO managed_workflow_evidence (
         id, workflow_id, graph_version, node_id, stage, input_commit, diff_digest, stage_digest,
         branch, target_digest, result_digest, evidence_digest, result, status, created_at
       ) VALUES ($1,$2,1,$3,'execute',$4,$5,$6,'ai/t-104',$7,$8,$9,$10::jsonb,'VALID',$11)`,
      [
        randomUUID(),
        wfPausedId,
        nodePausedPrId,
        repoInfo.baselineCommit,
        '7'.repeat(64),
        '8'.repeat(64),
        '9'.repeat(64),
        'a'.repeat(64),
        'b'.repeat(64),
        JSON.stringify({ claim: '拆分 Vite vendor chunk，首屏主包体积减少 38%。' }),
        at(70),
      ],
    )
    await seedBoundPrTarget(c, {
      taskId: taskPausedPrId,
      repoId,
      policyId,
      remoteUrl,
      baseBranch: repoInfo.branch,
      headBranch: 'ai/t-104',
      headSha: '6666666666666666666666666666666666666666',
      diffDigest: '7'.repeat(64),
      prNumber: 249,
      prUrl: 'https://github.com/acme/keel-demo/pull/249',
      targetStatus: 'CHECKING',
      now: at(74),
      deadlineAt: at(180),
    })

    // ------------------------------------------------------------------
    // 5. PR_CHECKS_FAILED：覆盖一键「重新检查 CI」
    // ------------------------------------------------------------------
    await c.query(
      `INSERT INTO managed_ticket_task (
         id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
         worktree_path, current_stage, status, completion_target, attempts, max_attempts,
         last_error, created_at, updated_at
       ) VALUES ($1,$2,$3,'T-105','修复离线缓存过期清理竞争条件',$4,'/tmp/keel-wt/t-105',
                 'land','PR_CHECKS_FAILED','pr_ready',2,30,'CI 单元测试失败（疑为并发抖动）',$5,$6)`,
      [taskChecksFailedId, repoId, pkgDigest, repoInfo.baselineCommit, at(30), at(78)],
    )
    await c.query(
      `INSERT INTO managed_workflow (
         id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
         request, scope_paths, external_issue, completion_target, status, current_graph_version,
         created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,'/tmp/keel-wt','修复缓存过期竞争条件',
                 '["src/cache"]'::jsonb,'acme/keel-demo#105','pr_ready','RUNNING',1,$6,$7)`,
      [wfChecksFailedId, repoId, pkgDigest, configDigest, repoInfo.baselineCommit, at(30), at(78)],
    )
    await c.query(
      `INSERT INTO managed_workflow_graph (workflow_id, version, plan_digest, plan, created_at, committed_at)
       VALUES ($1, 1, $2, '{}'::jsonb, $3, $3)`,
      [wfChecksFailedId, 'e'.repeat(64), at(30)],
    )
    await c.query(
      `INSERT INTO managed_workflow_node (
         id, workflow_id, graph_version, node_key, ticket_id, external_issue, ticket_title,
         ticket_size, depends_on, scope_paths, acceptance, status, ticket_task_id, created_at, updated_at
       ) VALUES ($1,$2,1,'n-105','T-105','acme/keel-demo#105','修复离线缓存过期清理竞争条件',
                 'XS','[]'::jsonb,'["src/cache"]'::jsonb,'["并发清理不丢键"]'::jsonb,
                 'RUNNING',$3,$4,$5)`,
      [nodeChecksFailedId, wfChecksFailedId, taskChecksFailedId, at(30), at(78)],
    )
    await seedBoundPrTarget(c, {
      taskId: taskChecksFailedId,
      repoId,
      policyId,
      remoteUrl,
      baseBranch: repoInfo.branch,
      headBranch: 'ai/t-105',
      headSha: '8888888888888888888888888888888888888888',
      diffDigest: '9'.repeat(64),
      prNumber: 250,
      prUrl: 'https://github.com/acme/keel-demo/pull/250',
      targetStatus: 'FAILED',
      failureKind: 'CHECK_RED',
      lastError: 'ci/unit: 1 failing test (retryable flake)',
      now: at(77),
      deadlineAt: at(180),
    })

    // ------------------------------------------------------------------
    // 6. PR_READY（merged 目标显示「待自动合并」）与已归档完成工作流
    // ------------------------------------------------------------------
    await c.query(
      `INSERT INTO managed_ticket_task (
         id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
         worktree_path, current_stage, status, completion_target, attempts, max_attempts,
         created_at, updated_at
       ) VALUES ($1,$2,$3,'T-106','补充文档索引导航链接',$4,'/tmp/keel-wt/t-106',
                 'land','PR_READY','merged',1,30,$5,$6)`,
      [taskAutoMergeId, repoId, pkgDigest, repoInfo.baselineCommit, at(35), at(84)],
    )
    await c.query(
      `INSERT INTO managed_workflow (
         id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
         request, scope_paths, external_issue, completion_target, status, current_graph_version,
         created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,'/tmp/keel-wt','更新文档首页索引链接',
                 '["docs/"]'::jsonb,'acme/keel-demo#106','merged','RUNNING',1,$6,$7)`,
      [wfAutoMergeId, repoId, pkgDigest, configDigest, repoInfo.baselineCommit, at(35), at(84)],
    )
    await c.query(
      `INSERT INTO managed_workflow_graph (workflow_id, version, plan_digest, plan, created_at, committed_at)
       VALUES ($1, 1, $2, '{}'::jsonb, $3, $3)`,
      [wfAutoMergeId, 'e'.repeat(64), at(35)],
    )
    await c.query(
      `INSERT INTO managed_workflow_node (
         id, workflow_id, graph_version, node_key, ticket_id, external_issue, ticket_title,
         ticket_size, depends_on, scope_paths, acceptance, status, ticket_task_id, created_at, updated_at
       ) VALUES ($1,$2,1,'n-106','T-106','acme/keel-demo#106','补充文档索引导航链接',
                 'XS','[]'::jsonb,'["docs/"]'::jsonb,'["所有链接有效"]'::jsonb,
                 'PR_READY',$3,$4,$5)`,
      [nodeAutoMergeId, wfAutoMergeId, taskAutoMergeId, at(35), at(84)],
    )

    // 已完成归档工作流（不应出现在总览活跃列表）
    await c.query(
      `INSERT INTO managed_ticket_task (
         id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit,
         worktree_path, current_stage, status, completion_target, attempts, max_attempts,
         created_at, updated_at
       ) VALUES ($1,$2,$3,'T-100','清理过期配置项说明',$4,'/tmp/keel-wt/t-100',
                 'land','MERGED','merged',1,30,$5,$6)`,
      [taskDoneId, repoId, pkgDigest, repoInfo.baselineCommit, at(1), at(40)],
    )
    await c.query(
      `INSERT INTO managed_workflow (
         id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root,
         request, scope_paths, external_issue, completion_target, status, current_graph_version,
         created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,'/tmp/keel-wt','清理历史废弃配置说明',
                 '["docs/"]'::jsonb,'acme/keel-demo#100','merged','DONE',1,$6,$7)`,
      [wfDoneId, repoId, pkgDigest, configDigest, repoInfo.baselineCommit, at(1), at(40)],
    )
    await c.query(
      `INSERT INTO managed_workflow_graph (workflow_id, version, plan_digest, plan, created_at, committed_at)
       VALUES ($1, 1, $2, '{}'::jsonb, $3, $3)`,
      [wfDoneId, 'e'.repeat(64), at(1)],
    )
    await c.query(
      `INSERT INTO managed_workflow_node (
         id, workflow_id, graph_version, node_key, ticket_id, external_issue, ticket_title,
         ticket_size, depends_on, scope_paths, acceptance, status, ticket_task_id, created_at, updated_at
       ) VALUES ($1,$2,1,'n-100','T-100','acme/keel-demo#100','清理过期配置项说明',
                 'XS','[]'::jsonb,'["docs/"]'::jsonb,'["历史文档移除"]'::jsonb,
                 'ARCHIVED',$3,$4,$5)`,
      [nodeDoneId, wfDoneId, taskDoneId, at(1), at(40)],
    )

    // ------------------------------------------------------------------
    // 7. 仓库待接单队列（repo_issue_intake_status）
    // ------------------------------------------------------------------
    await c.query(
      `INSERT INTO repo_issue_intake_status (
         repo_id, issue_number, issue_title, status, reason, blocker_numbers,
         active_count, concurrency_limit, first_seen_at, updated_at
       ) VALUES
       ($1, 260, '支持批量导出任务取消与通知', 'queued_capacity',
        '当前仓库活跃任务已达并发上限，系统将在前序任务释放后自动接单', '[]'::jsonb, 4, 4, $2, $3),
       ($1, 261, '接入自定义 Webhook 签名校验', 'blocked_dependency',
        '依赖前置 Issue 完成合并后自动解禁', '[248]'::jsonb, NULL, NULL, $2, $3)`,
      [repoId, at(50), at(87)],
    )
  })

  console.log(
    JSON.stringify(
      {
        database,
        repoId,
        workflows: {
          running: wfRunningId,
          waitingDecision: wfDecisionId,
          waitingRedlinePr: wfRedlineId,
          pausedAndFailed: wfPausedId,
          checksFailed: wfChecksFailedId,
          autoMergeReady: wfAutoMergeId,
          doneArchived: wfDoneId,
        },
        tickets: {
          running: taskRunningId,
          waitingDecision: taskDecisionId,
          waitingRedlinePr: taskRedlineId,
          pausedPr: taskPausedPrId,
          checksFailed: taskChecksFailedId,
          autoMergeReady: taskAutoMergeId,
          doneMerged: taskDoneId,
        },
      },
      null,
      2,
    ),
  )
}

async function main(): Promise<void> {
  const database = databaseTarget()
  const repoInfo = repositoryTarget()
  try {
    await seed(database, repoInfo)
  } finally {
    await closePool()
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
