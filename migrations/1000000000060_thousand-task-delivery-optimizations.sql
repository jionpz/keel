-- Up Migration
-- 千单交付优化（P0.2 / P1.1 / P1.2 / P2）：
--   1. managed_workflow 增加 spec_sync_status / spec_sync_next_at / spec_sync_state，
--      持久化逐单需求同步完整性（pending / complete / incomplete / closed / failed）、
--      上次完整同步快照与增量调度到期时间，支撑未读全阻断自动合并/最终结案与增量轮询；
--   2. 新增千单规模高频查询索引（按仓原单查重、需求同步到期调度、按仓任务公平调度）；
--   3. 保持既有 28 张核心表与 keel_control / keel_execution 权限边界不变。

ALTER TABLE managed_workflow
  ADD COLUMN spec_sync_status text NOT NULL DEFAULT 'pending'
    CHECK (spec_sync_status IN ('pending', 'complete', 'incomplete', 'closed', 'failed')),
  ADD COLUMN spec_sync_next_at timestamptz,
  ADD COLUMN spec_sync_state jsonb
    CHECK (spec_sync_state IS NULL OR jsonb_typeof(spec_sync_state) = 'object');

CREATE INDEX managed_workflow_repo_external_issue_idx
  ON managed_workflow (repo_id, external_issue, created_at DESC, id DESC)
  WHERE external_issue IS NOT NULL;

CREATE INDEX managed_workflow_spec_sync_due_idx
  ON managed_workflow (spec_sync_next_at NULLS FIRST, updated_at ASC, id ASC)
  WHERE external_issue IS NOT NULL AND status NOT IN ('DONE', 'FAILED', 'CANCELLED');

CREATE INDEX managed_ticket_task_repo_status_idx
  ON managed_ticket_task (repo_id, status, updated_at ASC, id ASC);

-- Down Migration

DROP INDEX IF EXISTS managed_ticket_task_repo_status_idx;
DROP INDEX IF EXISTS managed_workflow_spec_sync_due_idx;
DROP INDEX IF EXISTS managed_workflow_repo_external_issue_idx;

ALTER TABLE managed_workflow
  DROP COLUMN IF EXISTS spec_sync_state,
  DROP COLUMN IF EXISTS spec_sync_next_at,
  DROP COLUMN IF EXISTS spec_sync_status;
