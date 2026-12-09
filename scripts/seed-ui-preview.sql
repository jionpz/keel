-- 本地 UI 预览种子数据：只允许写入 keel_ui_preview 库。
-- 用法：psql -d keel_ui_preview -f scripts/seed-ui-preview.sql
\set ON_ERROR_STOP on

DO $$
BEGIN
  IF current_database() <> 'keel_ui_preview' THEN
    RAISE EXCEPTION '拒绝执行：当前库为 %，只允许 keel_ui_preview', current_database();
  END IF;
END $$;

BEGIN;

-- 清空预览库（级联清除全部 managed_* 引用数据）
TRUNCATE repo, managed_package RESTART IDENTITY CASCADE;

INSERT INTO managed_package (digest, body)
VALUES (encode(sha256('keel-ui-preview-pkg'::bytea), 'hex'), '{"name":"ui-preview","version":"0.0.0"}');

INSERT INTO repo (id, provider, remote_url, default_branch, local_path) VALUES
  (md5('repo-alpha')::uuid, 'local', '/tmp/keel-preview/alpha', 'main', '/tmp/keel-preview/alpha'),
  (md5('repo-beta')::uuid,  'local', '/tmp/keel-preview/beta',  'main', '/tmp/keel-preview/beta'),
  (md5('repo-gamma')::uuid, 'local', '/tmp/keel-preview/gamma', 'main', '/tmp/keel-preview/gamma');

-- 任务：覆盖主要状态
INSERT INTO managed_ticket_task (
  id, repo_id, package_digest, ticket_id, ticket_title, baseline_commit, worktree_path,
  current_stage, status, completion_target, attempts, last_error, created_at, updated_at)
SELECT md5('task-' || v.i)::uuid,
       md5('repo-' || v.r)::uuid,
       encode(sha256('keel-ui-preview-pkg'::bytea), 'hex'),
       'T-' || lpad(v.i::text, 3, '0'),
       v.title,
       substr(md5('base-' || v.i), 1, 40),
       '/tmp/keel-preview/wt/T-' || v.i,
       v.stage, v.status, v.target,
       CASE WHEN v.status = 'FAILED' THEN 3 ELSE 1 END,
       CASE WHEN v.status = 'FAILED' THEN '验证阶段 pnpm run check 失败：2 个测试未通过' END,
       now() - v.i * interval '3 hour',
       now() - v.i * interval '25 minute'
FROM (VALUES
  (1,  'alpha', 'RUNNING',          'execute', 'branch_ready', '重构登录页表单校验'),
  (2,  'alpha', 'RUNNING',          'verify',  'pr_ready',     '补齐工单列表分页'),
  (3,  'alpha', 'WAITING_HUMAN',    'review',  'pr_ready',     '调整决策卡片交互'),
  (4,  'alpha', 'PR_READY',         'land',    'pr_ready',     '统一字体栈变量'),
  (5,  'beta',  'FAILED',           'verify',  'merged',       '迁移 intake 状态表索引'),
  (6,  'beta',  'MERGED',           'land',    'merged',       '修复租约过期重入'),
  (7,  'beta',  'DONE',             'land',    'branch_ready', '清理废弃配置项'),
  (8,  'beta',  'READY',            'execute', 'branch_ready', '新增仓库级并发上限'),
  (9,  'gamma', 'WAITING_HUMAN',    'execute', 'merged',       '确认预算超限处理策略'),
  (10, 'gamma', 'CHECKING',         'land',    'merged',       '升级 postgres 驱动'),
  (11, 'gamma', 'PR_CHECKS_FAILED', 'land',    'merged',       '补充系统性故障归因'),
  (12, 'gamma', 'PAUSED',           'review',  'pr_ready',     '优化驾驶舱漏斗统计')
) AS v(i, r, status, stage, target, title);

-- 阶段记录：当前阶段之前均为 SUCCEEDED，当前阶段按任务状态推导
INSERT INTO managed_ticket_stage (
  id, task_id, stage, attempt, status, package_digest, baseline_commit, input_commit,
  output_commit, input_digest, usage, error, started_at, ended_at)
SELECT md5('stage-' || t.id || '-' || u.stage)::uuid,
       t.id, u.stage, 1,
       CASE WHEN u.ord < p.cur THEN 'SUCCEEDED'
            WHEN t.status = 'RUNNING' THEN 'RUNNING'
            WHEN t.status = 'FAILED' THEN 'FAILED'
            ELSE 'SUCCEEDED' END,
       t.package_digest, t.baseline_commit, t.baseline_commit,
       CASE WHEN t.status = 'RUNNING' AND u.ord = p.cur THEN NULL
            ELSE substr(md5('out-' || t.id || u.stage), 1, 40) END,
       encode(sha256(convert_to('in-' || t.id || u.stage, 'UTF8')), 'hex'),
       jsonb_build_object('cost_usd', round((0.05 + (u.ord * 0.13) + (abs(hashtext(t.id::text)) % 50) / 100.0)::numeric, 4),
                          'input_tokens', 12000 + u.ord * 3500,
                          'output_tokens', 2400 + u.ord * 800),
       CASE WHEN t.status = 'FAILED' AND u.ord = p.cur THEN t.last_error END,
       t.created_at + u.ord * interval '20 minute',
       CASE WHEN t.status = 'RUNNING' AND u.ord = p.cur THEN NULL
            ELSE t.created_at + u.ord * interval '20 minute' + interval '12 minute' END
FROM managed_ticket_task t
CROSS JOIN LATERAL (SELECT array_position(ARRAY['execute','verify','review','land'], t.current_stage) AS cur) p
CROSS JOIN LATERAL unnest(ARRAY['execute','verify','review','land']) WITH ORDINALITY AS u(stage, ord)
WHERE u.ord <= p.cur;

-- 待人工决策：对应 WAITING_HUMAN 任务
INSERT INTO managed_decision_request (
  id, revision, idempotency_key, project_id, repo_id, decision_key, kind, question,
  options, suggested_option_id, impact, action_category, input_digest, status,
  managed_ticket_task_id, created_at, updated_at)
SELECT md5('decision-' || t.id)::uuid, 1, 'preview-decision-' || t.ticket_id,
       t.repo_id, t.repo_id, 'preview.' || lower(t.ticket_id), d.kind, d.question,
       d.options, 'a', d.impact, d.category,
       encode(sha256(convert_to('decision-' || t.id, 'UTF8')), 'hex'),
       'WAITING_HUMAN', t.id, now() - interval '40 minute', now() - interval '40 minute'
FROM managed_ticket_task t
JOIN (VALUES
  ('T-003', 'design', '决策卡片是否保留二次确认弹窗？',
   '[{"id":"a","label":"保留确认"},{"id":"b","label":"去掉确认，支持撤销"}]'::jsonb,
   '{"scope":"web/src/decision","risk":"low"}'::jsonb, 'ui'),
  ('T-009', 'budget', '本任务预计费用超出单票预算 40%，是否继续？',
   '[{"id":"a","label":"继续执行"},{"id":"b","label":"拆小后重试"},{"id":"c","label":"取消"}]'::jsonb,
   '{"estimated_cost_usd":4.2,"budget_usd":3.0}'::jsonb, 'budget')
) AS d(ticket, kind, question, options, impact, category) ON d.ticket = t.ticket_id;

UPDATE managed_ticket_task t
SET pending_decision_id = d.id, pending_decision_revision = d.revision
FROM managed_decision_request d
WHERE d.managed_ticket_task_id = t.id;

-- 工作流：每个 repo 一条，graph v1，节点一一绑定任务
INSERT INTO managed_workflow (
  id, repo_id, package_digest, repo_config_digest, baseline_commit, worktree_root, request,
  scope_paths, external_issue, completion_target, status, current_graph_version, attempts,
  created_at, updated_at)
SELECT md5('wf-' || v.r)::uuid, md5('repo-' || v.r)::uuid,
       encode(sha256('keel-ui-preview-pkg'::bytea), 'hex'),
       encode(sha256(convert_to('cfg-' || v.r, 'UTF8')), 'hex'),
       substr(md5('wf-base-' || v.r), 1, 40),
       '/tmp/keel-preview/wf/' || v.r, v.request, '["src","web"]'::jsonb,
       v.issue, v.target, v.status, 1, 1,
       now() - interval '2 day', now() - interval '15 minute'
FROM (VALUES
  ('alpha', '控制台交互打磨：表单校验、分页、决策卡片、字体栈', '#88', 'pr_ready', 'RUNNING'),
  ('beta',  '运行时稳定性：intake 索引、租约重入、并发上限',     '#91', 'merged',   'RUNNING'),
  ('gamma', '治理与观测：预算策略、驱动升级、故障归因、漏斗',   '#95', 'merged',   'WAITING_HUMAN')
) AS v(r, request, issue, target, status);

INSERT INTO managed_workflow_graph (workflow_id, version, plan_digest, plan)
SELECT id, 1, encode(sha256(convert_to('plan-' || id, 'UTF8')), 'hex'),
       jsonb_build_object('preview', true)
FROM managed_workflow;

INSERT INTO managed_workflow_node (
  id, workflow_id, graph_version, node_key, ticket_id, external_issue, ticket_title, ticket_size,
  depends_on, scope_paths, acceptance, status, ticket_task_id, base_commit, worktree_path,
  last_error, created_at, updated_at)
SELECT md5('node-' || t.id)::uuid, w.id, 1, lower(t.ticket_id), t.ticket_id,
       '#' || (500 + substr(t.ticket_id, 3)::int),
       t.ticket_title, 'S', '[]'::jsonb, '["src"]'::jsonb, '["pnpm run check 通过"]'::jsonb,
       CASE t.status
         WHEN 'MERGED' THEN 'ARCHIVED' WHEN 'DONE' THEN 'ARCHIVED'
         WHEN 'CHECKING' THEN 'RUNNING' WHEN 'PR_CHECKS_FAILED' THEN 'FAILED'
         WHEN 'PAUSED' THEN 'READY' ELSE t.status END,
       t.id, t.baseline_commit, t.worktree_path, t.last_error, t.created_at, t.updated_at
FROM managed_ticket_task t
JOIN managed_workflow w ON w.repo_id = t.repo_id;

-- intake 排队 / 阻塞 / 过滤
INSERT INTO repo_issue_intake_status (
  repo_id, issue_number, issue_title, status, reason, blocker_numbers,
  active_count, concurrency_limit, first_seen_at, updated_at) VALUES
  (md5('repo-alpha')::uuid, 101, '支持暗色主题切换',     'queued_capacity',    '并发已满，等待空位', '[]',        10, 10, now() - interval '2 hour', now() - interval '5 minute'),
  (md5('repo-alpha')::uuid, 102, '导出任务报表为 CSV',   'queued_capacity',    '并发已满，等待空位', '[]',        10, 10, now() - interval '90 minute', now() - interval '5 minute'),
  (md5('repo-beta')::uuid,  205, '拆分 runtime 升级流程', 'blocked_dependency', '依赖 issue 未关闭',  '[201,203]', NULL, NULL, now() - interval '1 day', now() - interval '30 minute'),
  (md5('repo-gamma')::uuid, 310, '讨论：长期路线图',      'filtered_out',       '缺少 keel 标签',     '[]',        NULL, NULL, now() - interval '3 day', now() - interval '3 day');

-- 系统性故障
INSERT INTO managed_systemic_incident (
  id, idempotency_key, fingerprint, attribution, root_cause_code, origin_repo_id, status,
  issue_number, issue_title, issue_marker, affected_task_ids, last_error, created_at, updated_at)
VALUES (md5('incident-1')::uuid, 'preview-incident-1', 'fp-preview-check-timeout', 'external_dependency',
        'CHECK_TIMEOUT', md5('repo-gamma')::uuid, 'EXTERNAL_WAIT', 42, 'CI 检查持续超时',
        'keel-incident:preview-1', jsonb_build_array(md5('task-10')::uuid, md5('task-11')::uuid),
        'required check 30 分钟未上报', now() - interval '3 hour', now() - interval '10 minute');

-- worker 健康
INSERT INTO worker_health (name, last_seen_at, status, started_at, last_success_at) VALUES
  ('managed-runner', now() - interval '10 second', 'RUNNING', now() - interval '6 hour', now() - interval '10 second'),
  ('check-observer', now() - interval '2 minute', 'DEGRADED', now() - interval '6 hour', now() - interval '20 minute')
ON CONFLICT (name) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at, status = EXCLUDED.status;

COMMIT;

-- 心跳会随时间过期；预览期间想让 worker 显示正常，可重复执行：
--   psql -d keel_ui_preview -c "UPDATE worker_health SET last_seen_at = now(), last_success_at = now() WHERE name = 'managed-runner'"
-- check-observer 有意保留 DEGRADED，用来同时预览异常样式。

SELECT 'repo' AS t, count(*) FROM repo
UNION ALL SELECT 'task', count(*) FROM managed_ticket_task
UNION ALL SELECT 'stage', count(*) FROM managed_ticket_stage
UNION ALL SELECT 'decision', count(*) FROM managed_decision_request
UNION ALL SELECT 'intake', count(*) FROM repo_issue_intake_status
UNION ALL SELECT 'incident', count(*) FROM managed_systemic_incident
UNION ALL SELECT 'workflow', count(*) FROM managed_workflow
UNION ALL SELECT 'node', count(*) FROM managed_workflow_node;
