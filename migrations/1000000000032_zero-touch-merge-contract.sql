-- T1（#230 / ADR-0018）：Zero-Touch Merge 数据契约、多轮动作约束与仓库红线策略。
-- 仅做 expand-only 扩展，不新增 keel_execution 权限，支持完整 up → down 1 → up 回退。

-- Up Migration

ALTER TABLE managed_ticket_task DROP CONSTRAINT managed_ticket_task_completion_target_check;
ALTER TABLE managed_ticket_task ADD CONSTRAINT managed_ticket_task_completion_target_check
  CHECK (completion_target IN ('branch_ready', 'pr_ready', 'merged'));

ALTER TABLE managed_ticket_task DROP CONSTRAINT managed_ticket_task_status_check;
ALTER TABLE managed_ticket_task ADD CONSTRAINT managed_ticket_task_status_check
  CHECK (status IN (
    'READY', 'RUNNING', 'WAITING_HUMAN', 'WAITING_GATEWAY', 'PAUSED',
    'PR_OPENED', 'CHECKING', 'PR_READY', 'PR_CHECKS_FAILED',
    'MERGING', 'MERGED', 'DONE', 'FAILED', 'CANCELLED'
  ));

ALTER TABLE managed_workflow DROP CONSTRAINT managed_workflow_completion_target_check;
ALTER TABLE managed_workflow ADD CONSTRAINT managed_workflow_completion_target_check
  CHECK (completion_target IN ('branch_ready', 'pr_ready', 'merged'));

ALTER TABLE managed_action_intent DROP CONSTRAINT managed_action_intent_action_check;
ALTER TABLE managed_action_intent ADD CONSTRAINT managed_action_intent_action_check
  CHECK (action IN ('push_and_pr', 'merge_pr'));

ALTER TABLE managed_action_intent DROP CONSTRAINT managed_action_intent_task_id_action_key;
ALTER TABLE managed_action_intent ADD CONSTRAINT managed_action_intent_task_action_head_key
  UNIQUE (task_id, action, head_sha);

ALTER TABLE managed_action_intent
  ADD COLUMN pr_number integer
    CHECK (pr_number IS NULL OR pr_number > 0),
  ADD COLUMN merge_method text
    CHECK (merge_method IS NULL OR merge_method IN ('squash', 'merge', 'rebase')),
  ADD COLUMN delete_branch boolean,
  ADD COLUMN review_evidence_digest text
    CHECK (review_evidence_digest IS NULL OR review_evidence_digest ~ '^[a-f0-9]{64}$'),
  ADD COLUMN check_evidence_digest text
    CHECK (check_evidence_digest IS NULL OR check_evidence_digest ~ '^[a-f0-9]{64}$');

ALTER TABLE managed_execution_permit DROP CONSTRAINT managed_execution_permit_action_check;
ALTER TABLE managed_execution_permit ADD CONSTRAINT managed_execution_permit_action_check
  CHECK (action IN ('push_and_pr', 'merge_pr'));

ALTER TABLE repo
  ADD COLUMN merge_method text NOT NULL DEFAULT 'squash'
    CHECK (merge_method IN ('squash', 'merge', 'rebase')),
  ADD COLUMN delete_branch_on_merge boolean NOT NULL DEFAULT true,
  ADD COLUMN protected_paths jsonb
    CHECK (
      protected_paths IS NULL
      OR (jsonb_typeof(protected_paths) = 'array' AND jsonb_array_length(protected_paths) <= 64)
    ),
  ADD COLUMN max_auto_merge_files integer NOT NULL DEFAULT 30
    CHECK (max_auto_merge_files >= 0 AND max_auto_merge_files <= 1000);

-- Down Migration

ALTER TABLE repo
  DROP COLUMN max_auto_merge_files,
  DROP COLUMN protected_paths,
  DROP COLUMN delete_branch_on_merge,
  DROP COLUMN merge_method;

ALTER TABLE managed_execution_permit DROP CONSTRAINT managed_execution_permit_action_check;
ALTER TABLE managed_execution_permit ADD CONSTRAINT managed_execution_permit_action_check
  CHECK (action = 'push_and_pr');

ALTER TABLE managed_action_intent
  DROP COLUMN check_evidence_digest,
  DROP COLUMN review_evidence_digest,
  DROP COLUMN delete_branch,
  DROP COLUMN merge_method,
  DROP COLUMN pr_number;

ALTER TABLE managed_action_intent DROP CONSTRAINT managed_action_intent_task_action_head_key;
ALTER TABLE managed_action_intent ADD CONSTRAINT managed_action_intent_task_id_action_key
  UNIQUE (task_id, action);

ALTER TABLE managed_action_intent DROP CONSTRAINT managed_action_intent_action_check;
ALTER TABLE managed_action_intent ADD CONSTRAINT managed_action_intent_action_check
  CHECK (action = 'push_and_pr');

ALTER TABLE managed_workflow DROP CONSTRAINT managed_workflow_completion_target_check;
ALTER TABLE managed_workflow ADD CONSTRAINT managed_workflow_completion_target_check
  CHECK (completion_target IN ('branch_ready', 'pr_ready'));

ALTER TABLE managed_ticket_task DROP CONSTRAINT managed_ticket_task_status_check;
ALTER TABLE managed_ticket_task ADD CONSTRAINT managed_ticket_task_status_check
  CHECK (status IN (
    'READY', 'RUNNING', 'WAITING_HUMAN', 'WAITING_GATEWAY', 'PAUSED',
    'PR_OPENED', 'CHECKING', 'PR_READY', 'PR_CHECKS_FAILED',
    'DONE', 'FAILED', 'CANCELLED'
  ));

ALTER TABLE managed_ticket_task DROP CONSTRAINT managed_ticket_task_completion_target_check;
ALTER TABLE managed_ticket_task ADD CONSTRAINT managed_ticket_task_completion_target_check
  CHECK (completion_target IN ('branch_ready', 'pr_ready'));
